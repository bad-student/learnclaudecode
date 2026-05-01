#!/usr/bin/env npx tsx
/**
 * s03_todo_write.ts - TodoWrite
 *
 * The model tracks its own progress via a TodoManager. A nag reminder
 * forces it to keep updating when it forgets.
 *
 * Key insight: "The agent can track its own progress -- and I can see it."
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

const SYSTEM = `You are a coding agent at ${WORKDIR}.
Use the todo tool to plan multi-step tasks. Mark in_progress before starting, completed when done.
Prefer tools over prose.`;

interface TodoItem {
  content: string;
  status: "pending" | "in_progress" | "completed";
  activeForm: string;
}

class TodoManager {
  items: TodoItem[] = [];

  update(items: { content?: string; status?: string; activeForm?: string }[]): string {
    if (items.length > 20) throw new Error("Max 20 todos allowed");
    const validated: TodoItem[] = [];
    let inProgressCount = 0;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const content = String(item.content || "").trim();
      const status = String(item.status || "pending").toLowerCase() as TodoItem["status"];
      const activeForm = String(item.activeForm || "").trim();
      if (!content) throw new Error(`Item ${i}: content required`);
      if (!["pending", "in_progress", "completed"].includes(status)) {
        throw new Error(`Item ${i}: invalid status '${status}'`);
      }
      if (!activeForm) throw new Error(`Item ${i}: activeForm required`);
      if (status === "in_progress") inProgressCount++;
      validated.push({ content, status, activeForm });
    }
    if (inProgressCount > 1) throw new Error("Only one task can be in_progress at a time");
    this.items = validated;
    return this.render();
  }

  render(): string {
    if (!this.items.length) return "No todos.";
    const lines: string[] = [];
    for (const item of this.items) {
      const marker: Record<string, string> = { pending: "[ ]", in_progress: "[>]", completed: "[x]" };
      const suffix = item.status === "in_progress" ? ` <- ${item.activeForm}` : "";
      lines.push(`${marker[item.status] || "[?]"} ${item.content}${suffix}`);
    }
    const done = this.items.filter((t) => t.status === "completed").length;
    lines.push(`\n(${done}/${this.items.length} completed)`);
    return lines.join("\n");
  }
}

const TODO = new TodoManager();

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
  todo: (kw) => TODO.update(kw.items),
};

const TOOLS: Anthropic.Messages.Tool[] = [
  { name: "bash", description: "Run a shell command.", input_schema: { type: "object" as const, properties: { command: { type: "string" } }, required: ["command"] } },
  { name: "read_file", description: "Read file contents.", input_schema: { type: "object" as const, properties: { path: { type: "string" }, limit: { type: "integer" } }, required: ["path"] } },
  { name: "write_file", description: "Write content to file.", input_schema: { type: "object" as const, properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } },
  { name: "edit_file", description: "Replace exact text in file.", input_schema: { type: "object" as const, properties: { path: { type: "string" }, old_text: { type: "string" }, new_text: { type: "string" } }, required: ["path", "old_text", "new_text"] } },
  { name: "todo", description: "Update task list. Track progress on multi-step tasks.", input_schema: { type: "object" as const, properties: { items: { type: "array", items: { type: "object", properties: { content: { type: "string" }, status: { type: "string", enum: ["pending", "in_progress", "completed"] }, activeForm: { type: "string", description: "Short description of what is currently being done (required when status is in_progress)" } }, required: ["content", "status", "activeForm"] } } }, required: ["items"] } },
];

type MessageParam = Anthropic.Messages.MessageParam;

async function agentLoop(messages: MessageParam[], maxTurns = 50): Promise<void> {
  let roundsSinceTodo = 0;
  for (let turn = 0; turn < maxTurns; turn++) {
    const response = await client.messages.create({
      model: MODEL_ID, system: SYSTEM, messages, tools: TOOLS, max_tokens: 8000,
    });
    messages.push({ role: "assistant", content: response.content });
    if (response.stop_reason !== "tool_use") return;

    const results: Anthropic.Messages.ToolResultBlockParam[] = [];
    let usedTodo = false;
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
        if (block.name === "todo") usedTodo = true;
      }
    }
    roundsSinceTodo = usedTodo ? 0 : roundsSinceTodo + 1;
    messages.push({ role: "user", content: results });
    if (roundsSinceTodo >= 3) {
      messages.push({ role: "user", content: "<reminder>Update your todos.</reminder>" });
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
    const query = await prompt("\x1b[36ms03 >> \x1b[0m");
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
