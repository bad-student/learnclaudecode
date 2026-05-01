#!/usr/bin/env npx tsx
/**
 * s06_context_compact.ts - Compact
 *
 * Three-layer compression pipeline so the agent can work forever:
 *   Layer 1: micro_compact (silent, every turn)
 *   Layer 2: auto_compact (when tokens > threshold)
 *   Layer 3: compact tool (manual trigger)
 *
 * Key insight: "The agent can forget strategically and keep working forever."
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

const SYSTEM = `You are a coding agent at ${WORKDIR}. Use tools to solve tasks.`;

const THRESHOLD = 50000;
const TRANSCRIPT_DIR = path.join(WORKDIR, ".transcripts");
const KEEP_RECENT = 3;
const PRESERVE_RESULT_TOOLS = new Set(["read_file"]);

function estimateTokens(messages: any[]): number {
  return JSON.stringify(messages).length / 4;
}

function microCompact(messages: any[]): void {
  const toolResults: { msgIdx: number; partIdx: number; part: any }[] = [];
  for (let msgIdx = 0; msgIdx < messages.length; msgIdx++) {
    const msg = messages[msgIdx];
    if (msg.role === "user" && Array.isArray(msg.content)) {
      for (let partIdx = 0; partIdx < msg.content.length; partIdx++) {
        const part = msg.content[partIdx];
        if (part && typeof part === "object" && part.type === "tool_result") {
          toolResults.push({ msgIdx, partIdx, part });
        }
      }
    }
  }
  if (toolResults.length <= KEEP_RECENT) return;

  const toolNameMap: Record<string, string> = {};
  for (const msg of messages) {
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block.type === "tool_use") {
          toolNameMap[block.id] = block.name;
        }
      }
    }
  }

  const toClear = toolResults.slice(0, -KEEP_RECENT);
  for (const { part } of toClear) {
    if (typeof part.content !== "string" || part.content.length <= 100) continue;
    const toolName = toolNameMap[part.tool_use_id || ""] || "unknown";
    if (PRESERVE_RESULT_TOOLS.has(toolName)) continue;
    part.content = `[Previous: used ${toolName}]`;
  }
}

async function autoCompact(messages: any[]): Promise<any[]> {
  fs.mkdirSync(TRANSCRIPT_DIR, { recursive: true });
  const transcriptPath = path.join(TRANSCRIPT_DIR, `transcript_${Math.floor(Date.now() / 1000)}.jsonl`);
  const lines = messages.map((msg) => JSON.stringify(msg)).join("\n") + "\n";
  fs.writeFileSync(transcriptPath, lines);
  console.log(`[transcript saved: ${transcriptPath}]`);

  const conversationText = JSON.stringify(messages).slice(-80000);
  const response = await client.messages.create({
    model: MODEL_ID,
    messages: [{ role: "user", content: "Summarize this conversation for continuity. Include: 1) What was accomplished, 2) Current state, 3) Key decisions made. Be concise but preserve critical details.\n\n" + conversationText }],
    max_tokens: 2000,
  });
  const summary = response.content.find((b): b is Anthropic.Messages.TextBlock => b.type === "text")?.text || "No summary generated.";
  return [
    { role: "user", content: `[Conversation compressed. Transcript: ${transcriptPath}]\n\n${summary}` },
  ];
}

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
  compact: () => "Manual compression requested.",
};

const TOOLS: Anthropic.Messages.Tool[] = [
  { name: "bash", description: "Run a shell command.", input_schema: { type: "object" as const, properties: { command: { type: "string" } }, required: ["command"] } },
  { name: "read_file", description: "Read file contents.", input_schema: { type: "object" as const, properties: { path: { type: "string" }, limit: { type: "integer" } }, required: ["path"] } },
  { name: "write_file", description: "Write content to file.", input_schema: { type: "object" as const, properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } },
  { name: "edit_file", description: "Replace exact text in file.", input_schema: { type: "object" as const, properties: { path: { type: "string" }, old_text: { type: "string" }, new_text: { type: "string" } }, required: ["path", "old_text", "new_text"] } },
  { name: "compact", description: "Trigger manual conversation compression.", input_schema: { type: "object" as const, properties: { focus: { type: "string", description: "What to preserve in the summary" } } } },
];

type MessageParam = Anthropic.Messages.MessageParam;

async function agentLoop(messages: MessageParam[], maxTurns = 50): Promise<void> {
  for (let turn = 0; turn < maxTurns; turn++) {
    microCompact(messages);
    if (estimateTokens(messages) > THRESHOLD) {
      console.log("[auto_compact triggered]");
      const compacted = await autoCompact(messages);
      messages.length = 0;
      messages.push(...compacted);
    }
    const response = await client.messages.create({
      model: MODEL_ID, system: SYSTEM, messages, tools: TOOLS, max_tokens: 8000,
    });
    messages.push({ role: "assistant", content: response.content });
    if (response.stop_reason !== "tool_use") return;

    const results: Anthropic.Messages.ToolResultBlockParam[] = [];
    let manualCompact = false;
    for (const block of response.content) {
      if (block.type === "tool_use") {
        if (block.name === "compact") {
          manualCompact = true;
        }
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
    if (manualCompact) {
      console.log("[manual compact]");
      const compacted = await autoCompact(messages);
      messages.length = 0;
      messages.push(...compacted);
      return;
    }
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
    const query = await prompt("\x1b[36ms06 >> \x1b[0m");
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
