#!/usr/bin/env npx tsx
/**
 * s08_background_tasks.ts - Background Tasks
 *
 * Run commands in background threads. A notification queue is drained
 * before each LLM call to deliver results.
 *
 * Key insight: "Fire and forget -- the agent doesn't block while the command runs."
 */

import * as child_process from "child_process";
import * as path from "path";
import * as fs from "fs";
import { randomUUID } from "crypto";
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

const SYSTEM = `You are a coding agent at ${WORKDIR}. Use background_run for long-running commands.`;

interface BgTask {
  status: string;
  result: string | null;
  command: string;
}

interface Notification {
  task_id: string;
  status: string;
  command: string;
  result: string;
}

class BackgroundManager {
  tasks: Record<string, BgTask> = {};
  private notificationQueue: Notification[] = [];

  run(command: string): string {
    const taskId = randomUUID().slice(0, 8);
    this.tasks[taskId] = { status: "running", result: null, command };

    const self = this;
    child_process.exec(command, { cwd: WORKDIR, timeout: 300_000 }, (err, stdout, stderr) => {
      if (err?.killed) {
        self.tasks[taskId].status = "error";
        self.tasks[taskId].result = "Error: Timeout (300s)";
      } else if (err) {
        const output = ((stdout || "") + (stderr || "")).trim().slice(0, 50000) || `Error: ${err.message}`;
        self.tasks[taskId].status = "error";
        self.tasks[taskId].result = output;
      } else {
        const output = (stdout || "").trim().slice(0, 50000) || "(no output)";
        self.tasks[taskId].status = "completed";
        self.tasks[taskId].result = output;
      }
      self.notificationQueue.push({
        task_id: taskId, status: self.tasks[taskId].status!,
        command: command.slice(0, 80), result: (self.tasks[taskId].result || "").slice(0, 500),
      });
    });

    return `Background task ${taskId} started: ${command.slice(0, 80)}`;
  }

  check(taskId?: string): string {
    if (taskId) {
      const t = this.tasks[taskId];
      if (!t) return `Error: Unknown task ${taskId}`;
      return `[${t.status}] ${t.command.slice(0, 60)}\n${t.result || "(running)"}`;
    }
    const lines = Object.entries(this.tasks).map(
      ([tid, t]) => `${tid}: [${t.status}] ${t.command.slice(0, 60)}`
    );
    return lines.join("\n") || "No background tasks.";
  }

  drainNotifications(): Notification[] {
    const notifs = [...this.notificationQueue];
    this.notificationQueue = [];
    return notifs;
  }
}

const BG = new BackgroundManager();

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
  background_run: (kw) => BG.run(kw.command),
  check_background: (kw) => BG.check(kw.task_id),
};

const TOOLS: Anthropic.Messages.Tool[] = [
  { name: "bash", description: "Run a shell command (blocking).", input_schema: { type: "object" as const, properties: { command: { type: "string" } }, required: ["command"] } },
  { name: "read_file", description: "Read file contents.", input_schema: { type: "object" as const, properties: { path: { type: "string" }, limit: { type: "integer" } }, required: ["path"] } },
  { name: "write_file", description: "Write content to file.", input_schema: { type: "object" as const, properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } },
  { name: "edit_file", description: "Replace exact text in file.", input_schema: { type: "object" as const, properties: { path: { type: "string" }, old_text: { type: "string" }, new_text: { type: "string" } }, required: ["path", "old_text", "new_text"] } },
  { name: "background_run", description: "Run command in background thread. Returns task_id immediately.", input_schema: { type: "object" as const, properties: { command: { type: "string" } }, required: ["command"] } },
  { name: "check_background", description: "Check background task status. Omit task_id to list all.", input_schema: { type: "object" as const, properties: { task_id: { type: "string" } } } },
];

type MessageParam = Anthropic.Messages.MessageParam;

async function agentLoop(messages: MessageParam[], maxTurns = 50): Promise<void> {
  for (let turn = 0; turn < maxTurns; turn++) {
    const notifs = BG.drainNotifications();
    if (notifs.length && messages.length) {
      const notifText = notifs.map((n) => `[bg:${n.task_id}] ${n.status}: ${n.result}`).join("\n");
      messages.push({ role: "user", content: `<background-results>\n${notifText}\n</background-results>` });
    }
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
    const query = await prompt("\x1b[36ms08 >> \x1b[0m");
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
