#!/usr/bin/env npx tsx
/**
 * s05_skill_loading.ts - Skills
 *
 * Two-layer skill injection that avoids bloating the system prompt:
 *   Layer 1 (cheap): skill names in system prompt (~100 tokens/skill)
 *   Layer 2 (on demand): full skill body in tool_result
 *
 * Key insight: "Don't put everything in the system prompt. Load on demand."
 */

import * as child_process from "child_process";
import * as path from "path";
import * as fs from "fs";
import Anthropic from "@anthropic-ai/sdk";
import dotenv from "dotenv";

dotenv.config({ override: true });

if (process.env.ANTHROPIC_BASE_URL) {
  delete process.env.ANTHROPIC_AUTH_TOKEN;
}

const WORKDIR = process.cwd();
const client = new Anthropic({
  baseURL: process.env.ANTHROPIC_BASE_URL || undefined,
  apiKey: process.env.ANTHROPIC_API_KEY,
});
const MODEL = process.env.MODEL_ID;
if (!MODEL) {
  console.error("Error: MODEL_ID not set. Copy .env.example to .env and configure it.");
  process.exit(1);
}
const MODEL_ID: string = MODEL;
const SKILLS_DIR = path.join(WORKDIR, "skills");

interface SkillData {
  meta: Record<string, string>;
  body: string;
}

class SkillLoader {
  skills: Record<string, SkillData> = {};

  constructor(skillsDir: string) {
    this._loadAll(skillsDir);
  }

  _loadAll(skillsDir: string) {
    if (!fs.existsSync(skillsDir)) return;
    this._walkDir(skillsDir);
  }

  _walkDir(dir: string) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        this._walkDir(fullPath);
      } else if (entry.name === "SKILL.md") {
        const text = fs.readFileSync(fullPath, "utf-8");
        const { meta, body } = this._parseFrontmatter(text);
        const name = meta.name || path.basename(path.dirname(fullPath));
        this.skills[name] = { meta, body };
      }
    }
  }

  _parseFrontmatter(text: string): { meta: Record<string, string>; body: string } {
    const match = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)/);
    if (!match) return { meta: {}, body: text };
    const meta: Record<string, string> = {};
    for (const line of match[1].trim().split("\n")) {
      const idx = line.indexOf(":");
      if (idx !== -1) {
        meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
      }
    }
    return { meta, body: match[2].trim() };
  }

  getDescriptions(): string {
    if (!Object.keys(this.skills).length) return "(no skills available)";
    const lines: string[] = [];
    for (const [name, skill] of Object.entries(this.skills)) {
      const desc = skill.meta.description || "No description";
      const tags = skill.meta.tags || "";
      let line = `  - ${name}: ${desc}`;
      if (tags) line += ` [${tags}]`;
      lines.push(line);
    }
    return lines.join("\n");
  }

  getContent(name: string): string {
    const skill = this.skills[name];
    if (!skill) return `Error: Unknown skill '${name}'. Available: ${Object.keys(this.skills).join(", ")}`;
    return `<skill name="${name}">\n${skill.body}\n</skill>`;
  }
}

const SKILL_LOADER = new SkillLoader(SKILLS_DIR);

const SYSTEM = `You are a coding agent at ${WORKDIR}.
Use load_skill to access specialized knowledge before tackling unfamiliar topics.

Skills available:
${SKILL_LOADER.getDescriptions()}`;

function safePath(p: string): string {
  const resolved = path.resolve(WORKDIR, p);
  if (!resolved.startsWith(WORKDIR)) throw new Error(`Path escapes workspace: ${p}`);
  try {
    const real = fs.realpathSync(resolved);
    const realWorkdir = fs.realpathSync(WORKDIR);
    if (!real.startsWith(realWorkdir)) throw new Error(`Path escapes workspace: ${p}`);
  } catch (e: any) {
    if (e.message.includes("escapes workspace")) throw e;
  }
  return resolved;
}
function runBash(command: string): string {
  const dangerous = ["rm -rf /", "sudo", "shutdown", "reboot", "> /dev/"];
  if (dangerous.some((d) => command.includes(d))) return "Error: Dangerous command blocked";
  try {
    const r = child_process.execSync(command, { cwd: WORKDIR, encoding: "utf-8", timeout: 120_000, stdio: ["pipe", "pipe", "pipe"] });
    return r.trim().slice(0, 50000) || "(no output)";
  } catch (e: any) {
    const out = ((e.stdout || "") + (e.stderr || "")).trim();
    if (e.killed) return "Error: Timeout (120s)";
    return out.slice(0, 50000) || `Error: ${e.message}`;
  }
}

function runRead(filePath: string, limit?: number): string {
  try {
    const text = fs.readFileSync(safePath(filePath), "utf-8");
    let lines = text.split("\n");
    if (limit && limit < lines.length) lines = lines.slice(0, limit).concat([`... (${lines.length - limit} more)`]);
    return lines.join("\n").slice(0, 50000);
  } catch (e: any) { return `Error: ${e.message}`; }
}

function runWrite(filePath: string, content: string): string {
  try {
    const fp = safePath(filePath);
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, content);
    return `Wrote ${content.length} bytes`;
  } catch (e: any) { return `Error: ${e.message}`; }
}

function runEdit(filePath: string, oldText: string, newText: string): string {
  try {
    const fp = safePath(filePath);
    const content = fs.readFileSync(fp, "utf-8");
    if (!content.includes(oldText)) return `Error: Text not found in ${filePath}`;
    fs.writeFileSync(fp, content.replace(oldText, newText));
    return `Edited ${filePath}`;
  } catch (e: any) { return `Error: ${e.message}`; }
}

type ToolHandler = (input: Record<string, any>) => string;

const TOOL_HANDLERS: Record<string, ToolHandler> = {
  bash: (kw) => runBash(kw.command),
  read_file: (kw) => runRead(kw.path, kw.limit),
  write_file: (kw) => runWrite(kw.path, kw.content),
  edit_file: (kw) => runEdit(kw.path, kw.old_text, kw.new_text),
  load_skill: (kw) => SKILL_LOADER.getContent(kw.name),
};

const TOOLS: Anthropic.Messages.Tool[] = [
  { name: "bash", description: "Run a shell command.", input_schema: { type: "object" as const, properties: { command: { type: "string" } }, required: ["command"] } },
  { name: "read_file", description: "Read file contents.", input_schema: { type: "object" as const, properties: { path: { type: "string" }, limit: { type: "integer" } }, required: ["path"] } },
  { name: "write_file", description: "Write content to file.", input_schema: { type: "object" as const, properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } },
  { name: "edit_file", description: "Replace exact text in file.", input_schema: { type: "object" as const, properties: { path: { type: "string" }, old_text: { type: "string" }, new_text: { type: "string" } }, required: ["path", "old_text", "new_text"] } },
  { name: "load_skill", description: "Load specialized knowledge by name.", input_schema: { type: "object" as const, properties: { name: { type: "string", description: "Skill name to load" } }, required: ["name"] } },
];

type MessageParam = Anthropic.Messages.MessageParam;

async function agentLoop(messages: MessageParam[], maxTurns = 50): Promise<void> {
  for (let turn = 0; turn < maxTurns; turn++) {
    const response = await client.messages.create({
      model: MODEL_ID, system: SYSTEM, messages, tools: TOOLS, max_tokens: 8000,
    });
    messages.push({ role: "assistant", content: response.content });
    if (response.stop_reason !== "tool_use") return;

    const results: Anthropic.Messages.ToolResultBlockParam[] = [];
    for (const block of response.content) {
      if (block.type === "tool_use") {
        const handler = TOOL_HANDLERS[block.name];
        let output: string;
        try {
          output = handler ? handler(block.input as Record<string, any>) : `Unknown tool: ${block.name}`;
        } catch (e: any) {
          output = `Error: ${e.message}`;
        }
        console.log(`> ${block.name}:`);
        console.log(output.slice(0, 200));
        results.push({ type: "tool_result", tool_use_id: block.id, content: output });
      }
    }
    messages.push({ role: "user", content: results });
  }
}

async function main() {
  const history: MessageParam[] = [];
  const readline = await import("readline");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  let closed = false;
  rl.on("close", () => { closed = true; });
  const prompt = (q: string): Promise<string> =>
    new Promise((res) => {
      if (closed) { res(""); return; }
      rl.question(q, (a: string) => res(a));
    });

  while (true) {
    const query = await prompt("\x1b[36ms05 >> \x1b[0m");
    if (["q", "exit", ""].includes(query.trim().toLowerCase())) break;
    history.push({ role: "user", content: query });
    await agentLoop(history);
    const last = history[history.length - 1];
    if (Array.isArray(last.content)) {
      for (const block of last.content as any[]) {
        if (block.type === "text") console.log(block.text);
      }
    }
    console.log();
  }
  rl.close();
}

main();
