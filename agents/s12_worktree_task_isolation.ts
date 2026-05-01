#!/usr/bin/env npx tsx
/**
 * s12_worktree_task_isolation.ts - Worktree + Task Isolation
 *
 * Directory-level isolation for parallel task execution.
 * Tasks are the control plane and worktrees are the execution plane.
 *
 * Key insight: "Isolate by directory, coordinate by task ID."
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

function detectRepoRoot(cwd: string): string | null {
  try {
    const r = child_process.execSync("git rev-parse --show-toplevel", {
      cwd, encoding: "utf-8", timeout: 10_000, stdio: ["pipe", "pipe", "pipe"],
    });
    const root = r.trim();
    return fs.existsSync(root) ? root : null;
  } catch { return null; }
}

const REPO_ROOT = detectRepoRoot(WORKDIR) || WORKDIR;

const SYSTEM = `You are a coding agent at ${WORKDIR}. Use task + worktree tools for multi-task work. For parallel or risky changes: create tasks, allocate worktree lanes, run commands in those lanes, then choose keep/remove for closeout. Use worktree_events when you need lifecycle visibility.`;

type WorktreeEventType =
  | "worktree.create.before"
  | "worktree.create.after"
  | "worktree.create.failed"
  | "worktree.remove.before"
  | "worktree.remove.after"
  | "worktree.remove.failed"
  | "worktree.keep"
  | "task.completed";

class EventBus {
  path: string;
  constructor(eventLogPath: string) {
    this.path = eventLogPath;
    fs.mkdirSync(path.dirname(eventLogPath), { recursive: true });
    if (!fs.existsSync(eventLogPath)) fs.writeFileSync(eventLogPath, "");
  }
  emit(event: WorktreeEventType, task?: Record<string, any>, worktree?: Record<string, any>, error?: string): void {
    const payload: Record<string, any> = { event, ts: Date.now() / 1000, task: task || {}, worktree: worktree || {} };
    if (error) payload.error = error;
    fs.appendFileSync(this.path, JSON.stringify(payload) + "\n");
  }
  listRecent(limit = 20): string {
    const n = Math.max(1, Math.min(limit, 200));
    const lines = fs.readFileSync(this.path, "utf-8").split("\n").filter((l) => l);
    const recent = lines.slice(-n);
    const items = recent.map((line) => { try { return JSON.parse(line); } catch { return { event: "parse_error", raw: line }; } });
    return JSON.stringify(items, null, 2);
  }
}

interface TaskData {
  id: number;
  subject: string;
  description: string;
  status: string;
  owner: string;
  worktree: string;
  blockedBy: number[];
  created_at: number;
  updated_at: number;
}

class TaskManager {
  dir: string;
  private nextId: number;
  constructor(tasksDir: string) {
    this.dir = tasksDir;
    fs.mkdirSync(tasksDir, { recursive: true });
    this.nextId = this._maxId() + 1;
  }
  private _maxId(): number {
    const ids: number[] = [];
    for (const f of fs.readdirSync(this.dir)) {
      const m = f.match(/^task_(\d+)\.json$/);
      if (m) ids.push(parseInt(m[1]));
    }
    return ids.length ? Math.max(...ids) : 0;
  }
  private _path(taskId: number): string { return path.join(this.dir, `task_${taskId}.json`); }
  private _load(taskId: number): TaskData {
    const p = this._path(taskId);
    if (!fs.existsSync(p)) throw new Error(`Task ${taskId} not found`);
    return JSON.parse(fs.readFileSync(p, "utf-8"));
  }
  private _save(task: TaskData): void { fs.writeFileSync(this._path(task.id), JSON.stringify(task, null, 2)); }

  create(subject: string, description = ""): string {
    const task: TaskData = {
      id: this.nextId, subject, description, status: "pending", owner: "",
      worktree: "", blockedBy: [], created_at: Date.now() / 1000, updated_at: Date.now() / 1000,
    };
    this._save(task); this.nextId++;
    return JSON.stringify(task, null, 2);
  }
  get(taskId: number): string { return JSON.stringify(this._load(taskId), null, 2); }
  exists(taskId: number): boolean { return fs.existsSync(this._path(taskId)); }

  update(taskId: number, status?: string, owner?: string): string {
    const task = this._load(taskId);
    if (status) {
      if (!["pending", "in_progress", "completed"].includes(status)) throw new Error(`Invalid status: ${status}`);
      task.status = status;
    }
    if (owner !== undefined) task.owner = owner;
    task.updated_at = Date.now() / 1000;
    this._save(task);
    return JSON.stringify(task, null, 2);
  }

  bindWorktree(taskId: number, worktree: string, owner = ""): string {
    const task = this._load(taskId);
    task.worktree = worktree;
    if (owner) task.owner = owner;
    if (task.status === "pending") task.status = "in_progress";
    task.updated_at = Date.now() / 1000;
    this._save(task);
    return JSON.stringify(task, null, 2);
  }

  unbindWorktree(taskId: number): string {
    const task = this._load(taskId);
    task.worktree = "";
    task.updated_at = Date.now() / 1000;
    this._save(task);
    return JSON.stringify(task, null, 2);
  }

  listAll(): string {
    const tasks: TaskData[] = [];
    for (const f of fs.readdirSync(this.dir).filter((f) => f.match(/^task_\d+\.json$/)).sort()) {
      tasks.push(JSON.parse(fs.readFileSync(path.join(this.dir, f), "utf-8")));
    }
    if (!tasks.length) return "No tasks.";
    const lines: string[] = [];
    for (const t of tasks) {
      const marker: Record<string, string> = { pending: "[ ]", in_progress: "[>]", completed: "[x]" };
      const owner = t.owner ? ` owner=${t.owner}` : "";
      const wt = t.worktree ? ` wt=${t.worktree}` : "";
      lines.push(`${marker[t.status] || "[?]"} #${t.id}: ${t.subject}${owner}${wt}`);
    }
    return lines.join("\n");
  }
}

const TASKS = new TaskManager(path.join(REPO_ROOT, ".tasks"));
const EVENTS = new EventBus(path.join(REPO_ROOT, ".worktrees", "events.jsonl"));

interface WorktreeEntry {
  name: string;
  path: string;
  branch: string;
  task_id: number | null;
  status: string;
  created_at: number;
  removed_at?: number;
  kept_at?: number;
}

class WorktreeManager {
  repoRoot: string;
  tasks: TaskManager;
  events: EventBus;
  dir: string;
  indexPath: string;
  gitAvailable: boolean;

  constructor(repoRoot: string, tasks: TaskManager, events: EventBus) {
    this.repoRoot = repoRoot;
    this.tasks = tasks;
    this.events = events;
    this.dir = path.join(repoRoot, ".worktrees");
    fs.mkdirSync(this.dir, { recursive: true });
    this.indexPath = path.join(this.dir, "index.json");
    if (!fs.existsSync(this.indexPath)) fs.writeFileSync(this.indexPath, JSON.stringify({ worktrees: [] }, null, 2));
    this.gitAvailable = this._isGitRepo();
  }

  private _isGitRepo(): boolean {
    try {
      const r = child_process.execSync("git rev-parse --is-inside-work-tree", {
        cwd: this.repoRoot, encoding: "utf-8", timeout: 10_000, stdio: ["pipe", "pipe", "pipe"],
      });
      return r.trim() === "true";
    } catch { return false; }
  }

  private _runGit(args: string[]): string {
    if (!this.gitAvailable) throw new Error("Not in a git repository. worktree tools require git.");
    try {
      const r = child_process.execFileSync("git", args, {
        cwd: this.repoRoot, encoding: "utf-8", timeout: 120_000, stdio: ["pipe", "pipe", "pipe"],
      });
      return (r || "").trim() || "(no output)";
    } catch (e: any) {
      const msg = ((e.stdout || "") + (e.stderr || "")).trim();
      throw new Error(msg || `git ${args.join(" ")} failed`);
    }
  }

  private _loadIndex(): { worktrees: WorktreeEntry[] } {
    return JSON.parse(fs.readFileSync(this.indexPath, "utf-8"));
  }
  private _saveIndex(data: { worktrees: WorktreeEntry[] }): void {
    fs.writeFileSync(this.indexPath, JSON.stringify(data, null, 2));
  }
  private _find(name: string): WorktreeEntry | undefined {
    return this._loadIndex().worktrees.find((wt) => wt.name === name);
  }
  private _validateName(name: string): void {
    if (!/^[A-Za-z0-9._-]{1,40}$/.test(name || "")) {
      throw new Error("Invalid worktree name. Use 1-40 chars: letters, numbers, ., _, -");
    }
  }

  create(name: string, taskId?: number, baseRef = "HEAD"): string {
    this._validateName(name);
    if (this._find(name)) throw new Error(`Worktree '${name}' already exists in index`);
    if (taskId !== undefined && !this.tasks.exists(taskId)) throw new Error(`Task ${taskId} not found`);

    const wtPath = path.join(this.dir, name);
    const branch = `wt/${name}`;
    if (fs.existsSync(wtPath)) {
      throw new Error(`Worktree path already exists: ${wtPath}. Remove it manually or choose a different name.`);
    }
    this.events.emit("worktree.create.before",
      taskId !== undefined ? { id: taskId } : {},
      { name, base_ref: baseRef });

    try {
      this._runGit(["worktree", "add", "-b", branch, wtPath, baseRef]);
      const entry: WorktreeEntry = {
        name, path: wtPath, branch, task_id: taskId ?? null,
        status: "active", created_at: Date.now() / 1000,
      };
      const idx = this._loadIndex();
      idx.worktrees.push(entry);
      this._saveIndex(idx);
      if (taskId !== undefined) this.tasks.bindWorktree(taskId, name);
      this.events.emit("worktree.create.after",
        taskId !== undefined ? { id: taskId } : {},
        { name, path: wtPath, branch, status: "active" });
      return JSON.stringify(entry, null, 2);
    } catch (e: any) {
      this.events.emit("worktree.create.failed",
        taskId !== undefined ? { id: taskId } : {},
        { name, base_ref: baseRef }, e.message);
      throw e;
    }
  }

  listAll(): string {
    const idx = this._loadIndex();
    const wts = idx.worktrees;
    if (!wts.length) return "No worktrees in index.";
    const lines: string[] = [];
    for (const wt of wts) {
      const suffix = wt.task_id ? ` task=${wt.task_id}` : "";
      lines.push(`[${wt.status || "unknown"}] ${wt.name} -> ${wt.path} (${wt.branch || "-"})${suffix}`);
    }
    return lines.join("\n");
  }

  status(name: string): string {
    const wt = this._find(name);
    if (!wt) return `Error: Unknown worktree '${name}'`;
    if (!fs.existsSync(wt.path)) return `Error: Worktree path missing: ${wt.path}`;
    try {
      const r = child_process.execSync("git status --short --branch", {
        cwd: wt.path, encoding: "utf-8", timeout: 60_000, stdio: ["pipe", "pipe", "pipe"],
      });
      return (r || "").trim() || "Clean worktree";
    } catch (e: any) {
      return ((e.stdout || "") + (e.stderr || "")).trim() || `Error: ${e.message}`;
    }
  }

  run(name: string, command: string): string {
    const dangerous = ["rm -rf /", "sudo", "shutdown", "reboot", "> /dev/"];
    if (dangerous.some((d) => command.includes(d))) return "Error: Dangerous command blocked";
    const wt = this._find(name);
    if (!wt) return `Error: Unknown worktree '${name}'`;
    if (!fs.existsSync(wt.path)) return `Error: Worktree path missing: ${wt.path}`;
    try {
      const r = child_process.execSync(command, {
        cwd: wt.path, encoding: "utf-8", timeout: 300_000, stdio: ["pipe", "pipe", "pipe"],
      });
      return (r || "").trim().slice(0, 50000) || "(no output)";
    } catch (e: any) {
      if (e.killed) return "Error: Timeout (300s)";
      return ((e.stdout || "") + (e.stderr || "")).trim().slice(0, 50000) || `Error: ${e.message}`;
    }
  }

  remove(name: string, force = false, completeTask = false): string {
    const wt = this._find(name);
    if (!wt) return `Error: Unknown worktree '${name}'`;
    this.events.emit("worktree.remove.before",
      wt.task_id !== null ? { id: wt.task_id } : {},
      { name, path: wt.path });
    try {
      const args = ["worktree", "remove"];
      if (force) args.push("--force");
      args.push(wt.path);
      this._runGit(args);

      if (completeTask && wt.task_id !== null) {
        const taskId = wt.task_id;
        const before = JSON.parse(this.tasks.get(taskId));
        this.tasks.update(taskId, "completed");
        this.tasks.unbindWorktree(taskId);
        this.events.emit("task.completed",
          { id: taskId, subject: before.subject || "", status: "completed" },
          { name });
      }

      const idx = this._loadIndex();
      idx.worktrees = idx.worktrees.filter((item) => item.name !== name);
      this._saveIndex(idx);
      this.events.emit("worktree.remove.after",
        wt.task_id !== null ? { id: wt.task_id } : {},
        { name, path: wt.path, status: "removed" });
      return `Removed worktree '${name}'`;
    } catch (e: any) {
      this.events.emit("worktree.remove.failed",
        wt.task_id !== null ? { id: wt.task_id } : {},
        { name, path: wt.path }, e.message);
      throw e;
    }
  }

  keep(name: string): string {
    const wt = this._find(name);
    if (!wt) return `Error: Unknown worktree '${name}'`;
    const idx = this._loadIndex();
    let kept: WorktreeEntry | undefined;
    for (const item of idx.worktrees) {
      if (item.name === name) { item.status = "kept"; item.kept_at = Date.now() / 1000; kept = item; }
    }
    this._saveIndex(idx);
    this.events.emit("worktree.keep",
      wt.task_id !== null ? { id: wt.task_id } : {},
      { name, path: wt.path, status: "kept" });
    return kept ? JSON.stringify(kept, null, 2) : `Error: Unknown worktree '${name}'`;
  }
}

const WORKTREES = new WorktreeManager(REPO_ROOT, TASKS, EVENTS);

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
  try { const r = child_process.execSync(command, { cwd: WORKDIR, encoding: "utf-8", timeout: 120_000, stdio: ["pipe", "pipe", "pipe"] }); return r.trim().slice(0, 50000) || "(no output)"; }
  catch (e: any) { if (e.killed) return "Error: Timeout (120s)"; const out = ((e.stdout || "") + (e.stderr || "")).trim(); return out.slice(0, 50000) || `Error: ${e.message}`; }
}
function runRead(filePath: string, limit?: number): string {
  try { const text = fs.readFileSync(safePath(filePath), "utf-8"); let lines = text.split("\n"); if (limit && limit < lines.length) lines = lines.slice(0, limit).concat([`... (${lines.length - limit} more)`]); return lines.join("\n").slice(0, 50000); }
  catch (e: any) { return `Error: ${e.message}`; }
}
function runWrite(filePath: string, content: string): string {
  try { const fp = safePath(filePath); fs.mkdirSync(path.dirname(fp), { recursive: true }); fs.writeFileSync(fp, content); return `Wrote ${content.length} bytes`; }
  catch (e: any) { return `Error: ${e.message}`; }
}
function runEdit(filePath: string, oldText: string, newText: string): string {
  try { const fp = safePath(filePath); const c = fs.readFileSync(fp, "utf-8"); if (!c.includes(oldText)) return `Error: Text not found in ${filePath}`; fs.writeFileSync(fp, c.replace(oldText, newText)); return `Edited ${filePath}`; }
  catch (e: any) { return `Error: ${e.message}`; }
}

type ToolHandler = (input: Record<string, any>) => string;

const TOOL_HANDLERS: Record<string, ToolHandler> = {
  bash: (kw) => runBash(kw.command),
  read_file: (kw) => runRead(kw.path, kw.limit),
  write_file: (kw) => runWrite(kw.path, kw.content),
  edit_file: (kw) => runEdit(kw.path, kw.old_text, kw.new_text),
  task_create: (kw) => TASKS.create(kw.subject, kw.description || ""),
  task_list: () => TASKS.listAll(),
  task_get: (kw) => TASKS.get(kw.task_id),
  task_update: (kw) => TASKS.update(kw.task_id, kw.status, kw.owner),
  task_bind_worktree: (kw) => TASKS.bindWorktree(kw.task_id, kw.worktree, kw.owner || ""),
  worktree_create: (kw) => { try { return WORKTREES.create(kw.name, kw.task_id, kw.base_ref || "HEAD"); } catch (e: any) { return `Error: ${e.message}`; } },
  worktree_list: () => WORKTREES.listAll(),
  worktree_status: (kw) => WORKTREES.status(kw.name),
  worktree_run: (kw) => WORKTREES.run(kw.name, kw.command),
  worktree_keep: (kw) => WORKTREES.keep(kw.name),
  worktree_remove: (kw) => { try { return WORKTREES.remove(kw.name, kw.force || false, kw.complete_task || false); } catch (e: any) { return `Error: ${e.message}`; } },
  worktree_events: (kw) => EVENTS.listRecent(kw.limit || 20),
};

const TOOLS: Anthropic.Messages.Tool[] = [
  { name: "bash", description: "Run a shell command in the current workspace (blocking).", input_schema: { type: "object" as const, properties: { command: { type: "string" } }, required: ["command"] } },
  { name: "read_file", description: "Read file contents.", input_schema: { type: "object" as const, properties: { path: { type: "string" }, limit: { type: "integer" } }, required: ["path"] } },
  { name: "write_file", description: "Write content to file.", input_schema: { type: "object" as const, properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } },
  { name: "edit_file", description: "Replace exact text in file.", input_schema: { type: "object" as const, properties: { path: { type: "string" }, old_text: { type: "string" }, new_text: { type: "string" } }, required: ["path", "old_text", "new_text"] } },
  { name: "task_create", description: "Create a new task on the shared task board.", input_schema: { type: "object" as const, properties: { subject: { type: "string" }, description: { type: "string" } }, required: ["subject"] } },
  { name: "task_list", description: "List all tasks with status, owner, and worktree binding.", input_schema: { type: "object" as const, properties: {} } },
  { name: "task_get", description: "Get task details by ID.", input_schema: { type: "object" as const, properties: { task_id: { type: "integer" } }, required: ["task_id"] } },
  { name: "task_update", description: "Update task status or owner.", input_schema: { type: "object" as const, properties: { task_id: { type: "integer" }, status: { type: "string", enum: ["pending", "in_progress", "completed"] }, owner: { type: "string" } }, required: ["task_id"] } },
  { name: "task_bind_worktree", description: "Bind a task to a worktree name.", input_schema: { type: "object" as const, properties: { task_id: { type: "integer" }, worktree: { type: "string" }, owner: { type: "string" } }, required: ["task_id", "worktree"] } },
  { name: "worktree_create", description: "Create a git worktree and optionally bind it to a task.", input_schema: { type: "object" as const, properties: { name: { type: "string" }, task_id: { type: "integer" }, base_ref: { type: "string" } }, required: ["name"] } },
  { name: "worktree_list", description: "List worktrees tracked in .worktrees/index.json.", input_schema: { type: "object" as const, properties: {} } },
  { name: "worktree_status", description: "Show git status for one worktree.", input_schema: { type: "object" as const, properties: { name: { type: "string" } }, required: ["name"] } },
  { name: "worktree_run", description: "Run a shell command in a named worktree directory.", input_schema: { type: "object" as const, properties: { name: { type: "string" }, command: { type: "string" } }, required: ["name", "command"] } },
  { name: "worktree_remove", description: "Remove a worktree and optionally mark its bound task completed.", input_schema: { type: "object" as const, properties: { name: { type: "string" }, force: { type: "boolean" }, complete_task: { type: "boolean" } }, required: ["name"] } },
  { name: "worktree_keep", description: "Mark a worktree as kept in lifecycle state without removing it.", input_schema: { type: "object" as const, properties: { name: { type: "string" } }, required: ["name"] } },
  { name: "worktree_events", description: "List recent worktree/task lifecycle events from .worktrees/events.jsonl.", input_schema: { type: "object" as const, properties: { limit: { type: "integer" } } } },
];

type MessageParam = Anthropic.Messages.MessageParam;

async function agentLoop(messages: MessageParam[], maxTurns = 50): Promise<void> {
  for (let turn = 0; turn < maxTurns; turn++) {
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
  console.log(`Repo root for s12: ${REPO_ROOT}`);
  if (!WORKTREES.gitAvailable) console.log("Note: Not in a git repo. worktree_* tools will return errors.");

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
    const query = await prompt("\x1b[36ms12 >> \x1b[0m");
    if (["q", "exit", ""].includes(query.trim().toLowerCase())) break;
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
