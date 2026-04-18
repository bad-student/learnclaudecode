# Learn Claude Code - TypeScript Implementation

> **Harness Engineering for Real Agents**  
> Bash is all you need. Real agents are all the universe needs.

This is a TypeScript re-implementation of the [learn-claude-code](https://github.com/shareAI-lab/learn-claude-code) project - a progressive learning path for building AI agent harnesses.

## What is a Harness?

```
Agency comes from the model. The harness makes agency real.

Harness = Tools + Knowledge + Observation + Action Interfaces + Permissions

- Tools:      file I/O, shell, network, database, browser
- Knowledge:  product docs, domain references, API specs, style guides
- Observation: git diff, error logs, browser state, sensor data
- Action:     CLI commands, API calls, UI interactions
- Permissions: sandboxing, approval workflows, trust boundaries
```

The model decides. The harness executes.

## Quick Start

```bash
# 1. Clone and install dependencies
cd learnclaudecode
npm install

# 2. Configure environment
cp .env.example .env
# Edit .env with your ANTHROPIC_API_KEY and MODEL_ID

# 3. Run any session
npm run s01       # Start here: The Agent Loop
npm run s12       # Full progression endpoint
npm run s_full    # Capstone: all mechanisms combined
```

## Sessions Overview

| Session | Topic | Motto | Tools |
|---------|-------|-------|-------|
| s01 | **The Agent Loop** | One loop & Bash is all you need | 1 |
| s02 | **Tool Use** | Adding a tool means adding one handler | 4 |
| s03 | **TodoWrite** | An agent without a plan drifts | 5 |
| s04 | **Subagents** | Break big tasks down; each subtask gets a clean context | 5 |
| s05 | **Skills** | Load knowledge when you need it, not upfront | 5 |
| s06 | **Context Compact** | Context will fill up; you need a way to make room | 5 |
| s07 | **Tasks** | Break big goals into small tasks, order them, persist to disk | 8 |
| s08 | **Background Tasks** | Run slow operations in the background; the agent keeps thinking | 6 |
| s09 | **Agent Teams** | When the task is too big for one, delegate to teammates | 9 |
| s10 | **Team Protocols** | Teammates need shared communication rules | 12 |
| s11 | **Autonomous Agents** | Teammates scan the board and claim tasks themselves | 14 |
| s12 | **Worktree + Task Isolation** | Each works in its own directory, no interference | 16 |

## Learning Path

### Phase 1: The Loop
```
s01: while + stop_reason → the core pattern
  ↓
s02: dispatch map: name → handler
```

### Phase 2: Planning & Knowledge
```
s03: TodoManager + nag reminder
  ↓
s04: fresh messages[] per child (subagents)
  ↓
s05: SKILL.md via tool_result (on-demand loading)
  ↓
s06: 3-layer compression (micro/auto/manual)
```

### Phase 3: Persistence
```
s07: file-based CRUD + deps graph
  ↓
s08: daemon threads + notify queue
```

### Phase 4: Teams
```
s09: teammates + JSONL mailboxes
  ↓
s10: shutdown + plan approval FSM
  ↓
s11: idle cycle + auto-claim
  ↓
s12: task coordination + isolated execution lanes
```

## The Core Pattern

```typescript
async function agentLoop(messages: MessageParam[]): Promise<void> {
  while (true) {
    const response = await client.messages.create({
      model: MODEL,
      system: SYSTEM,
      messages,
      tools: TOOLS,
      max_tokens: 8000,
    });
    messages.push({ role: "assistant", content: response.content });
    
    if (response.stop_reason !== "tool_use") return;

    const results: ToolResultBlockParam[] = [];
    for (const block of response.content) {
      if (block.type === "tool_use") {
        const output = TOOL_HANDLERS[block.name](block.input);
        results.push({
          type: "tool_result",
          tool_use_id: block.id,
          content: output,
        });
      }
    }
    messages.push({ role: "user", content: results });
  }
}
```

Every session layers one harness mechanism on top of this loop — without changing the loop itself.

## Project Structure

```
learnclaudecode/
├── agents/                    # TypeScript implementations
│   ├── s01_agent_loop.ts      # Start here
│   ├── s02_tool_use.ts
│   ├── s03_todo_write.ts
│   ├── s04_subagent.ts
│   ├── s05_skill_loading.ts
│   ├── s06_context_compact.ts
│   ├── s07_task_system.ts
│   ├── s08_background_tasks.ts
│   ├── s09_agent_teams.ts
│   ├── s10_team_protocols.ts
│   ├── s11_autonomous_agents.ts
│   ├── s12_worktree_task_isolation.ts
│   └── s_full.ts              # Capstone
├── skills/                    # Skill files for s05
│   ├── agent-builder/
│   ├── code-review/
│   ├── mcp-builder/
│   └── pdf/
├── .env.example              # Environment template
├── .gitignore                # Git ignore rules
├── package.json              # npm scripts & dependencies
└── tsconfig.json             # TypeScript configuration
```

## Environment Configuration

Copy `.env.example` to `.env` and configure:

```bash
# Required
ANTHROPIC_API_KEY=sk-ant-xxx
MODEL_ID=claude-sonnet-4-6

# Optional: use other providers
ANTHROPIC_BASE_URL=https://api.moonshot.cn/anthropic
MODEL_ID=kimi-k2.5
```

### Supported Providers

| Provider | MODEL_ID | Base URL |
|----------|----------|----------|
| Anthropic | claude-sonnet-4-6 | (default) |
| MiniMax | MiniMax-M2.5 | api.minimax.io/anthropic |
| GLM (Zhipu) | glm-5 | api.z.ai/api/anthropic |
| Kimi (Moonshot) | kimi-k2.5 | api.moonshot.ai/anthropic |
| DeepSeek | deepseek-chat | api.deepseek.com/anthropic |

## Key Insights

### s01: The Agent Loop
```
User → messages[] → LLM → response
                           |
                 stop_reason == "tool_use"?
                /                          \
              yes                           no
               |                             |
         execute tools                    return text
         append results
         loop back → messages[]
```

### s02: Tools
The loop didn't change at all. Just added tools to the array and a dispatch map to route calls.

### s03: TodoWrite
The agent can track its own progress — and you can see it.

### s04: Subagents
Process isolation gives context isolation for free.

### s05: Skills
Don't put everything in the system prompt. Load on demand.

### s06: Compact
The agent can forget strategically and keep working forever.

### s07: Tasks
State that survives compression — because it's outside the conversation.

### s08: Background Tasks
Fire and forget — the agent doesn't block while the command runs.

### s09: Agent Teams
Teammates that can talk to each other.

### s10: Team Protocols
Same `request_id` correlation pattern, two domains (shutdown + plan approval).

### s11: Autonomous Agents
The agent finds work itself.

### s12: Worktree Isolation
Isolate by directory, coordinate by task ID.

## TypeScript vs Python

| Python | TypeScript |
|--------|-----------|
| `anthropic.Anthropic()` | `new Anthropic()` |
| `subprocess.run()` | `child_process.execSync()` |
| `pathlib.Path` | `path` + `fs` modules |
| `threading.Thread` | `async/await` + Promise |
| `uuid.uuid4()` | `crypto.randomUUID()` |
| `input()` | `readline` + Promise |

## License

MIT

## References

- Original Python implementation: [shareAI-lab/learn-claude-code](https://github.com/shareAI-lab/learn-claude-code)
- Anthropic TypeScript SDK: [@anthropic-ai/sdk](https://www.npmjs.com/package/@anthropic-ai/sdk)

---

**Agency comes from the model. The harness makes agency real.**  
Build great harnesses. The model will do the rest.
