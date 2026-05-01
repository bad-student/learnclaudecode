#!/usr/bin/env npx tsx
/**
 * s11_autonomous_agents.ts - Autonomous Agents
 *
 * Idle cycle with task board polling, auto-claiming unclaimed tasks, and
 * identity re-injection after context compression.
 *
 * Key insight: "The agent finds work itself."
 */

import * as child_process from "child_process";
import * as path from "path";
import * as fs from "fs";
import { randomUUID } from "crypto";
import { setTimeout as sleep } from "timers/promises";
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
const TEAM_DIR = path.join(WORKDIR, ".team");
const INBOX_DIR = path.join(TEAM_DIR, "inbox");
const TASKS_DIR = path.join(WORKDIR, ".tasks");

const POLL_INTERVAL = 5;
const IDLE_TIMEOUT = 60;

const SYSTEM = `You are a team lead at ${WORKDIR}. Teammates are autonomous -- they find work themselves.`;

const VALID_MSG_TYPES = new Set(["message", "broadcast", "shutdown_request", "shutdown_response", "plan_approval_response"]);

const shutdownRequests: Record<string, { target: string; status: string }> = {};
const planRequests: Record<string, { from: string; plan: string; status: string }> = {};

class MessageBus {
  dir: string;
  constructor(inboxDir: string) { this.dir = inboxDir; fs.mkdirSync(inboxDir, { recursive: true }); }
  send(sender: string, to: string, content: string, msgType = "message", extra?: Record<string, any>): string {
    if (!VALID_MSG_TYPES.has(msgType)) return `Error: Invalid type '${msgType}'.`;
    const msg: Record<string, any> = { type: msgType, from: sender, content, timestamp: Date.now() / 1000 };
    if (extra) Object.assign(msg, extra);
    fs.appendFileSync(path.join(this.dir, `${to}.jsonl`), JSON.stringify(msg) + "\n");
    return `Sent ${msgType} to ${to}`;
  }
  readInbox(name: string): Record<string, any>[] {
    const p = path.join(this.dir, `${name}.jsonl`);
    if (!fs.existsSync(p)) return [];
    const text = fs.readFileSync(p, "utf-8").trim();
    fs.writeFileSync(p, "");
    if (!text) return [];
    return text.split("\n").filter((l) => l).map((l) => JSON.parse(l));
  }
  broadcast(sender: string, content: string, teammates: string[]): string {
    let count = 0;
    for (const n of teammates) { if (n !== sender) { this.send(sender, n, content, "broadcast"); count++; } }
    return `Broadcast to ${count} teammates`;
  }
}

const BUS = new MessageBus(INBOX_DIR);

function scanUnclaimedTasks(): Record<string, any>[] {
  fs.mkdirSync(TASKS_DIR, { recursive: true });
  const unclaimed: Record<string, any>[] = [];
  const files = fs.readdirSync(TASKS_DIR).filter((f) => f.match(/^task_\d+\.json$/)).sort();
  for (const f of files) {
    const task = JSON.parse(fs.readFileSync(path.join(TASKS_DIR, f), "utf-8"));
    if (task.status === "pending" && !task.owner && (!task.blockedBy || !task.blockedBy.length)) {
      unclaimed.push(task);
    }
  }
  return unclaimed;
}

function claimTask(taskId: number, owner: string): string {
  const p = path.join(TASKS_DIR, `task_${taskId}.json`);
  if (!fs.existsSync(p)) return `Error: Task ${taskId} not found`;
  try {
    const lockPath = p + ".lock";
    const start = Date.now();
    while (fs.existsSync(lockPath)) {
      if (Date.now() - start > 5000) return `Error: Task ${taskId} lock timeout`;
      const stat = fs.statSync(lockPath);
      if (Date.now() - stat.mtimeMs > 10000) { try { fs.unlinkSync(lockPath); } catch { /* ignore */ } break; }
      child_process.execSync("sleep 0.1", { timeout: 200 });
    }
    fs.writeFileSync(lockPath, String(process.pid));
    try {
      const task = JSON.parse(fs.readFileSync(p, "utf-8"));
      if (task.owner) return `Error: Task ${taskId} has already been claimed by ${task.owner}`;
      if (task.status !== "pending") return `Error: Task ${taskId} cannot be claimed because its status is '${task.status}'`;
      if (task.blockedBy && task.blockedBy.length) return `Error: Task ${taskId} is blocked by other task(s)`;
      task.owner = owner;
      task.status = "in_progress";
      fs.writeFileSync(p, JSON.stringify(task, null, 2));
      return `Claimed task #${taskId} for ${owner}`;
    } finally {
      try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
    }
  } catch (e: any) {
    return `Error: ${e.message}`;
  }
}

function makeIdentityBlock(name: string, role: string, teamName: string): Anthropic.Messages.MessageParam {
  return { role: "user", content: `<identity>You are '${name}', role: ${role}, team: ${teamName}. Continue your work.</identity>` };
}

interface Member { name: string; role: string; status: string; }
interface TeamConfig { team_name: string; members: Member[]; }

class TeammateManager {
  dir: string;
  configPath: string;
  config: TeamConfig;

  constructor(teamDir: string) {
    this.dir = teamDir; fs.mkdirSync(teamDir, { recursive: true });
    this.configPath = path.join(teamDir, "config.json");
    this.config = this._loadConfig();
  }
  private _loadConfig(): TeamConfig {
    if (fs.existsSync(this.configPath)) return JSON.parse(fs.readFileSync(this.configPath, "utf-8"));
    return { team_name: "default", members: [] };
  }
  private _saveConfig() { fs.writeFileSync(this.configPath, JSON.stringify(this.config, null, 2)); }
  private _findMember(name: string): Member | undefined { return this.config.members.find((m) => m.name === name); }
  private _setStatus(name: string, status: string) { const m = this._findMember(name); if (m) { m.status = status; this._saveConfig(); } }

  spawn(name: string, role: string, prompt: string): string {
    const member = this._findMember(name);
    if (member) {
      if (!["idle", "shutdown"].includes(member.status)) return `Error: '${name}' is currently ${member.status}`;
      member.status = "working"; member.role = role;
    } else {
      this.config.members.push({ name, role, status: "working" });
    }
    this._saveConfig();
    this._loop(name, role, prompt).catch(() => {});
    return `Spawned '${name}' (role: ${role})`;
  }

  private async _loop(name: string, role: string, prompt: string): Promise<void> {
    const teamName = this.config.team_name;
    const sysPrompt = `You are '${name}', role: ${role}, team: ${teamName}, at ${WORKDIR}. Use idle tool when you have no more work. You will auto-claim new tasks.`;
    const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: prompt }];
    const tools = this._teammateTools();

    while (true) {
      for (let i = 0; i < 50; i++) {
        const inbox = BUS.readInbox(name);
        for (const msg of inbox) {
          if (msg.type === "shutdown_request") { this._setStatus(name, "shutdown"); return; }
          messages.push({ role: "user", content: JSON.stringify(msg) });
        }
        let response: Anthropic.Messages.Message;
        try { response = await client.messages.create({ model: MODEL_ID, system: sysPrompt, messages, tools, max_tokens: 8000 }); }
        catch { this._setStatus(name, "idle"); return; }
        messages.push({ role: "assistant", content: response.content });
        if (response.stop_reason !== "tool_use") break;

        const results: Anthropic.Messages.ToolResultBlockParam[] = [];
        let idleRequested = false;
        for (const block of response.content) {
          if (block.type === "tool_use") {
            let output: string;
            if (block.name === "idle") { idleRequested = true; output = "Entering idle phase. Will poll for new tasks."; }
            else { output = this._exec(name, block.name, block.input as Record<string, any>); }
            console.log(`  [${name}] ${block.name}: ${output.slice(0, 120)}`);
            results.push({ type: "tool_result", tool_use_id: block.id, content: output });
          }
        }
        messages.push({ role: "user", content: results });
        if (idleRequested) break;
      }

      this._setStatus(name, "idle");
      let resume = false;
      const polls = Math.floor(IDLE_TIMEOUT / Math.max(POLL_INTERVAL, 1));
      for (let p = 0; p < polls; p++) {
        await sleep(POLL_INTERVAL * 1000);
        const inbox = BUS.readInbox(name);
        if (inbox.length) {
          for (const msg of inbox) {
            if (msg.type === "shutdown_request") { this._setStatus(name, "shutdown"); return; }
            messages.push({ role: "user", content: JSON.stringify(msg) });
          }
          resume = true; break;
        }
        const unclaimed = scanUnclaimedTasks();
        if (unclaimed.length) {
          const task = unclaimed[0];
          const result = claimTask(task.id, name);
          if (result.startsWith("Error:")) continue;
          const taskPrompt = `<auto-claimed>Task #${task.id}: ${task.subject}\n${task.description || ""}</auto-claimed>`;
          if (messages.length <= 3) {
            messages.unshift(makeIdentityBlock(name, role, teamName));
            messages.splice(1, 0, { role: "assistant", content: `I am ${name}. Continuing.` });
          }
          messages.push({ role: "user", content: taskPrompt });
          messages.push({ role: "assistant", content: `Claimed task #${task.id}. Working on it.` });
          resume = true; break;
        }
      }
      if (!resume) { this._setStatus(name, "shutdown"); return; }
      this._setStatus(name, "working");
    }
  }

  private _exec(sender: string, toolName: string, args: Record<string, any>): string {
    if (toolName === "bash") return _runBash(args.command);
    if (toolName === "read_file") return _runRead(args.path, args.limit);
    if (toolName === "write_file") return _runWrite(args.path, args.content);
    if (toolName === "edit_file") return _runEdit(args.path, args.old_text, args.new_text);
    if (toolName === "send_message") return BUS.send(sender, args.to, args.content, args.msg_type || "message");
    if (toolName === "read_inbox") return JSON.stringify(BUS.readInbox(sender), null, 2);
    if (toolName === "shutdown_response") {
      const reqId = args.request_id;
      if (shutdownRequests[reqId]) shutdownRequests[reqId].status = args.approve ? "approved" : "rejected";
      BUS.send(sender, "lead", args.reason || "", "shutdown_response", { request_id: reqId, approve: args.approve });
      return `Shutdown ${args.approve ? "approved" : "rejected"}`;
    }
    if (toolName === "plan_approval") {
      const reqId = randomUUID().slice(0, 8);
      planRequests[reqId] = { from: sender, plan: args.plan || "", status: "pending" };
      BUS.send(sender, "lead", args.plan || "", "plan_approval_response", { request_id: reqId, plan: args.plan });
      return `Plan submitted (request_id=${reqId}). Waiting for approval.`;
    }
    if (toolName === "claim_task") return claimTask(args.task_id, sender);
    return `Unknown tool: ${toolName}`;
  }

  private _teammateTools(): Anthropic.Messages.Tool[] {
    return [
      { name: "bash", description: "Run a shell command.", input_schema: { type: "object" as const, properties: { command: { type: "string" } }, required: ["command"] } },
      { name: "read_file", description: "Read file contents.", input_schema: { type: "object" as const, properties: { path: { type: "string" } }, required: ["path"] } },
      { name: "write_file", description: "Write content to file.", input_schema: { type: "object" as const, properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } },
      { name: "edit_file", description: "Replace exact text in file.", input_schema: { type: "object" as const, properties: { path: { type: "string" }, old_text: { type: "string" }, new_text: { type: "string" } }, required: ["path", "old_text", "new_text"] } },
      { name: "send_message", description: "Send message to a teammate.", input_schema: { type: "object" as const, properties: { to: { type: "string" }, content: { type: "string" }, msg_type: { type: "string", enum: [...VALID_MSG_TYPES] } }, required: ["to", "content"] } },
      { name: "read_inbox", description: "Read and drain your inbox.", input_schema: { type: "object" as const, properties: {} } },
      { name: "shutdown_response", description: "Respond to a shutdown request.", input_schema: { type: "object" as const, properties: { request_id: { type: "string" }, approve: { type: "boolean" }, reason: { type: "string" } }, required: ["request_id", "approve"] } },
      { name: "plan_approval", description: "Submit a plan for lead approval.", input_schema: { type: "object" as const, properties: { plan: { type: "string" } }, required: ["plan"] } },
      { name: "idle", description: "Signal that you have no more work. Enters idle polling phase.", input_schema: { type: "object" as const, properties: {} } },
      { name: "claim_task", description: "Claim a task from the task board by ID.", input_schema: { type: "object" as const, properties: { task_id: { type: "integer" } }, required: ["task_id"] } },
    ];
  }

  listAll(): string {
    if (!this.config.members.length) return "No teammates.";
    const lines = [`Team: ${this.config.team_name}`];
    for (const m of this.config.members) lines.push(`  ${m.name} (${m.role}): ${m.status}`);
    return lines.join("\n");
  }
  memberNames(): string[] { return this.config.members.map((m) => m.name); }
}

const TEAM = new TeammateManager(TEAM_DIR);

function _safePath(p: string): string {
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
function _runBash(command: string): string {
  const dangerous = ["rm -rf /", "sudo", "shutdown", "reboot", "> /dev/"];
  if (dangerous.some((d) => command.includes(d))) return "Error: Dangerous command blocked";
  try { const r = child_process.execSync(command, { cwd: WORKDIR, encoding: "utf-8", timeout: 120_000, stdio: ["pipe", "pipe", "pipe"] }); return r.trim().slice(0, 50000) || "(no output)"; }
  catch (e: any) { const out = ((e.stdout || "") + (e.stderr || "")).trim(); if (e.killed) return "Error: Timeout (120s)"; return out.slice(0, 50000) || `Error: ${e.message}`; }
}
function _runRead(filePath: string, limit?: number): string {
  try { const text = fs.readFileSync(_safePath(filePath), "utf-8"); let lines = text.split("\n"); if (limit && limit < lines.length) lines = lines.slice(0, limit).concat([`... (${lines.length - limit} more)`]); return lines.join("\n").slice(0, 50000); }
  catch (e: any) { return `Error: ${e.message}`; }
}
function _runWrite(filePath: string, content: string): string {
  try { const fp = _safePath(filePath); fs.mkdirSync(path.dirname(fp), { recursive: true }); fs.writeFileSync(fp, content); return `Wrote ${content.length} bytes`; }
  catch (e: any) { return `Error: ${e.message}`; }
}
function _runEdit(filePath: string, oldText: string, newText: string): string {
  try { const fp = _safePath(filePath); const c = fs.readFileSync(fp, "utf-8"); if (!c.includes(oldText)) return `Error: Text not found in ${filePath}`; fs.writeFileSync(fp, c.replace(oldText, newText)); return `Edited ${filePath}`; }
  catch (e: any) { return `Error: ${e.message}`; }
}

function handleShutdownRequest(teammate: string): string {
  const reqId = randomUUID().slice(0, 8);
  shutdownRequests[reqId] = { target: teammate, status: "pending" };
  BUS.send("lead", teammate, "Please shut down gracefully.", "shutdown_request", { request_id: reqId });
  return `Shutdown request ${reqId} sent to '${teammate}'`;
}
function handlePlanReview(requestId: string, approve: boolean, feedback = ""): string {
  const req = planRequests[requestId];
  if (!req) return `Error: Unknown plan request_id '${requestId}'`;
  req.status = approve ? "approved" : "rejected";
  BUS.send("lead", req.from, feedback, "plan_approval_response", { request_id: requestId, approve, feedback });
  return `Plan ${req.status} for '${req.from}'`;
}
function checkShutdownStatus(requestId: string): string {
  return JSON.stringify(shutdownRequests[requestId] || { error: "not found" });
}

type ToolHandler = (input: Record<string, any>) => string;

const TOOL_HANDLERS: Record<string, ToolHandler> = {
  bash: (kw) => _runBash(kw.command),
  read_file: (kw) => _runRead(kw.path, kw.limit),
  write_file: (kw) => _runWrite(kw.path, kw.content),
  edit_file: (kw) => _runEdit(kw.path, kw.old_text, kw.new_text),
  spawn_teammate: (kw) => TEAM.spawn(kw.name, kw.role, kw.prompt),
  list_teammates: () => TEAM.listAll(),
  send_message: (kw) => BUS.send("lead", kw.to, kw.content, kw.msg_type || "message"),
  read_inbox: () => JSON.stringify(BUS.readInbox("lead"), null, 2),
  broadcast: (kw) => BUS.broadcast("lead", kw.content, TEAM.memberNames()),
  shutdown_request: (kw) => handleShutdownRequest(kw.teammate),
  shutdown_status: (kw) => checkShutdownStatus(kw.request_id || ""),
  plan_approval: (kw) => handlePlanReview(kw.request_id, kw.approve, kw.feedback || ""),
  idle: () => "Lead does not idle.",
  claim_task: (kw) => claimTask(kw.task_id, "lead"),
};

const TOOLS: Anthropic.Messages.Tool[] = [
  { name: "bash", description: "Run a shell command.", input_schema: { type: "object" as const, properties: { command: { type: "string" } }, required: ["command"] } },
  { name: "read_file", description: "Read file contents.", input_schema: { type: "object" as const, properties: { path: { type: "string" }, limit: { type: "integer" } }, required: ["path"] } },
  { name: "write_file", description: "Write content to file.", input_schema: { type: "object" as const, properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } },
  { name: "edit_file", description: "Replace exact text in file.", input_schema: { type: "object" as const, properties: { path: { type: "string" }, old_text: { type: "string" }, new_text: { type: "string" } }, required: ["path", "old_text", "new_text"] } },
  { name: "spawn_teammate", description: "Spawn an autonomous teammate.", input_schema: { type: "object" as const, properties: { name: { type: "string" }, role: { type: "string" }, prompt: { type: "string" } }, required: ["name", "role", "prompt"] } },
  { name: "list_teammates", description: "List all teammates.", input_schema: { type: "object" as const, properties: {} } },
  { name: "send_message", description: "Send a message to a teammate.", input_schema: { type: "object" as const, properties: { to: { type: "string" }, content: { type: "string" }, msg_type: { type: "string", enum: [...VALID_MSG_TYPES] } }, required: ["to", "content"] } },
  { name: "read_inbox", description: "Read and drain the lead's inbox.", input_schema: { type: "object" as const, properties: {} } },
  { name: "broadcast", description: "Send a message to all teammates.", input_schema: { type: "object" as const, properties: { content: { type: "string" } }, required: ["content"] } },
  { name: "shutdown_request", description: "Request a teammate to shut down.", input_schema: { type: "object" as const, properties: { teammate: { type: "string" } }, required: ["teammate"] } },
  { name: "shutdown_status", description: "Check shutdown request status.", input_schema: { type: "object" as const, properties: { request_id: { type: "string" } }, required: ["request_id"] } },
  { name: "plan_approval", description: "Approve or reject a teammate's plan.", input_schema: { type: "object" as const, properties: { request_id: { type: "string" }, approve: { type: "boolean" }, feedback: { type: "string" } }, required: ["request_id", "approve"] } },
  { name: "idle", description: "Enter idle state (for lead -- rarely used).", input_schema: { type: "object" as const, properties: {} } },
  { name: "claim_task", description: "Claim a task from the board by ID.", input_schema: { type: "object" as const, properties: { task_id: { type: "integer" } }, required: ["task_id"] } },
];

type MessageParam = Anthropic.Messages.MessageParam;

async function agentLoop(messages: MessageParam[], maxTurns = 50): Promise<void> {
  for (let turn = 0; turn < maxTurns; turn++) {
    const inbox = BUS.readInbox("lead");
    if (inbox.length) messages.push({ role: "user", content: `<inbox>${JSON.stringify(inbox, null, 2)}</inbox>` });
    const response = await client.messages.create({ model: MODEL_ID, system: SYSTEM, messages, tools: TOOLS, max_tokens: 8000 });
    messages.push({ role: "assistant", content: response.content });
    if (response.stop_reason !== "tool_use") return;
    const results: Anthropic.Messages.ToolResultBlockParam[] = [];
    for (const block of response.content) {
      if (block.type === "tool_use") {
        const handler = TOOL_HANDLERS[block.name];
        let output: string;
        try { output = handler ? handler(block.input as Record<string, any>) : `Unknown tool: ${block.name}`; }
        catch (e: any) { output = `Error: ${e.message}`; }
        console.log(`> ${block.name}:`); console.log(output.slice(0, 200));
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
    const query = await prompt("\x1b[36ms11 >> \x1b[0m");
    if (["q", "exit", ""].includes(query.trim().toLowerCase())) break;
    if (query.trim() === "/team") { console.log(TEAM.listAll()); continue; }
    if (query.trim() === "/inbox") { console.log(JSON.stringify(BUS.readInbox("lead"), null, 2)); continue; }
    if (query.trim() === "/tasks") {
      fs.mkdirSync(TASKS_DIR, { recursive: true });
      for (const f of fs.readdirSync(TASKS_DIR).filter((f) => f.match(/^task_\d+\.json$/)).sort()) {
        const t = JSON.parse(fs.readFileSync(path.join(TASKS_DIR, f), "utf-8"));
        const marker: Record<string, string> = { pending: "[ ]", in_progress: "[>]", completed: "[x]" };
        const owner = t.owner ? ` @${t.owner}` : "";
        console.log(`  ${marker[t.status] || "[?]"} #${t.id}: ${t.subject}${owner}`);
      }
      continue;
    }
    history.push({ role: "user", content: query });
    await agentLoop(history);
    const last = history[history.length - 1];
    if (Array.isArray(last.content)) {
      for (const block of last.content as any[]) { if (block.type === "text") console.log(block.text); }
    }
    console.log();
  }
  rl.close();
}

main();
