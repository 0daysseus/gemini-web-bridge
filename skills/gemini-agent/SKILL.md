---
name: gemini-agent
description: "Use when delegating a self-contained task to a Gemini web Task session as a subagent (gemini-agent run/send/wait/stop/resume/close), or running a file-backed local multi-agent swarm (gemini-agent swarm/board, defaults to --model neon) over board.jsonl + roster.json + plan.json, or when the user says 用 gemini task 子代理 / gemini subagent / 让 gemini 去干 / 用 gemini swarm."
---

# gemini-agent: Gemini Web Task Subagents & File-Backed Local Swarm

`gemini-agent` drives Task-mode conversations on the user's logged-in Gemini web page (with
your configured local shell MCP connector(s) — e.g., `LocalMCP` or `DesktopCommander` —
attached to every message via `--connectors`, `GEMINI_AGENT_CONNECTORS`, `config.defaultConnectors`,
or the Goal panel) as autonomous subagents or a file-backed local multi-agent swarm.

It costs **zero** Claude/Antigravity tokens while Gemini works, and runs can last hours.

## 1. Single Subagent (`run` / `send` / `wait` / `stop` / `resume` / `close`)

Write the task like a brief for a contractor who has never seen this conversation: end state,
absolute paths, known facts/ruled-out paths, limits (no commit/push unless asked), and exact
verification command + expected result.

```bash
gemini-agent run --model neon --name short-label - <<'EOF'
<the task>
EOF
```

Or detach and collect later:

```bash
gemini-agent run -d --model neon --name short-label "<task>"  # prints session id
gemini-agent wait <id> --timeout 60                            # exit 124 = still running
```

Follow-up / steer / manage:

```bash
gemini-agent send <id> "<follow-up>"               # follow-up or mid-turn steer
gemini-agent send <id> --model neon --goal "<new>" "<message>"
gemini-agent status <id>                           # state + page tail
gemini-agent result <id> [--all]                   # last reply (--all: last 6)
gemini-agent list [--all]                          # sessions
gemini-agent stop <id>                             # stop reply + pause goal
gemini-agent resume <id>                           # continue paused/closed session
gemini-agent close <id> [--forget]                 # close tab (--forget drops record)
```

- Single `run` defaults to `GEMINI_AGENT_MODEL` or `config.json` `defaultModel` (fallback `carbon`).
- Default connectors resolve from `--connectors` -> `GEMINI_AGENT_CONNECTORS` -> `config.json` `defaultConnectors` -> Goal panel saved connectors. Pass `--connectors ""` for pure-reasoning tasks with no MCP connector.
- Exit codes: `0` complete, `2` blocked, `3` paused/budget, `124` wait timed out, `1` error.

## 2. File-Backed Multi-Agent Swarm (`swarm` & `board`, default `--model neon`)

All agents share the same local filesystem via your local shell MCP connector (e.g. `LocalMCP`):
- `<swarm_dir>/board.jsonl`: append-only JSONL message board with cross-process atomic `#seq` lockfile
- `<swarm_dir>/roster.json`: members, models, session IDs, file-ownership fences, delivery cursors
- `<swarm_dir>/plan.json`: shared goal and thread status table
- `<swarm_dir>/artifacts/`: large logs, diffs, benchmark tables (share by path, never paste walls of text)
- Daemon-side `board-router` (inside `host/native-host.js`): watches `board.jsonl`, batches burst
  `@mentions` with debounce (default 6s) into ONE prompt, serializes Chrome tab actions (`min_send_gap_ms=15s`),
  caps concurrent active tabs (`max_active_tabs=2`) to avoid Google `/sorry/` CAPTCHA, holds non-urgent
  mentions until an active worker finishes its turn, and auto-mirrors unreported terminal completions to `@coordinator`.

```bash
# 1. Initialize swarm (defaults to --model neon, --max-tabs 2, --debounce 6s, --send-gap 15s)
gemini-agent swarm init --dir /abs/path/to/swarm --goal "Fix test regressions and optimize hot path" --model neon

# 2. Spawn workers with explicit file fences (blocks overlapping file edits in same worktree)
gemini-agent swarm add --dir /abs/path/to/swarm --name worker-a \
  --worktree /abs/path/to/repo --files "src/module_a/*" - <<'EOF'
Fix the parser edge-case regression and prove with local regression tests...
EOF

# 3. Monitor / coordinate (board wait consumes ZERO tokens while blocking!)
gemini-agent swarm status --dir /abs/path/to/swarm
gemini-agent board read --dir /abs/path/to/swarm --since 0
gemini-agent board wait --dir /abs/path/to/swarm --for coordinator --timeout 30

# 4. Message a worker via the board (router batches & wakes idle worker automatically)
gemini-agent board post --dir /abs/path/to/swarm --from coordinator "@worker-a please also check ..."
gemini-agent swarm send --dir /abs/path/to/swarm worker-a --urgent "stop that approach, pivot to ..."

# 5. Update shared plan, switch models, stop/kill/close
gemini-agent swarm plan --dir /abs/path/to/swarm thread "Parser fix" --owner worker-a --status in_progress --summary "bisecting"
gemini-agent swarm model --dir /abs/path/to/swarm all neon
gemini-agent swarm kill --dir /abs/path/to/swarm worker-a
gemini-agent swarm close --dir /abs/path/to/swarm
```

## Rules

- Keep active Gemini tabs low (`2`–`3` workers max); let each Gemini worker use its own internal
  subagents/tools for inner parallelism instead of spawning many browser tabs.
- Verify worker results yourself (read the diff / run tests). `GOAL_STATUS: COMPLETE` is a claim.
- Never chat in tiny back-and-forth messages — Gemini bills per prompt and focuses the tab briefly
  on send. Put full context + artifact paths in one board post.
- After modifying `extension/` or `host/`, run `gemini-agent reload-extension` (reloads extension
  and restarts `native-host.js` cleanly).

## 3. Worker & Subagent Protocol

When operating as a worker or subagent inside a local `gemini-agent` swarm (brief provides `Swarm directory`, worker `name`, `board.jsonl`, and optional `worktree`/`files` fence):

1. **Shared Board via Local Shell MCP**:
   - Read updates: `gemini-agent board read --dir "<swarm_dir>" --since <seq> --mark <my_name>`
   - Post results/handoffs/blockers: `gemini-agent board post --dir "<swarm_dir>" --from <my_name> --kind <done|blocked|review|note> [--artifact <path>] "@coordinator <concise verified summary>"`
   - Always `@mention` `@coordinator` or the next peer `@<worker>` so `board-router` wakes the target automatically.
   - Keep posts concise; write large logs, diffs, or tables to `<swarm_dir>/artifacts/<file>` and cite the absolute path.
2. **File Fence & Safety**:
   - Never edit files outside the assigned `worktree` and `files` fence. If a change requires touching another owner's files, post the minimal required patch/interface to `@coordinator` or that owner instead.
   - Never run `git push`, destructive `git reset --hard`, or edit unrelated repositories/branches unless explicitly instructed.
   - Clean up temporary processes and temporary files before finishing.
3. **Turn Budget & Inner Parallelism**:
   - Every turn costs quota. Maximize work per turn using internal subagents and parallel tool calls; NEVER end a turn with a status-only update or unexecuted plan.
   - Block and poll long-running commands/jobs inside the same turn until terminal or actionable.
   - Emit `GOAL_STATUS: COMPLETE` ONLY after real local verification (command output, tests, diff) AND posting the final report via `gemini-agent board post`.
   - Emit `GOAL_STATUS: BLOCKED: <reason>` only on a genuine impasse.
4. **Verification & Safety Guardrails**:
   - Verify claims against actual files, diffs, and runtime output; avoid unrequested feature flags, default-off switches, defensive caps, or weakened tests.
   - Bound long-running or resource-heavy commands with timeouts and avoid leaving orphaned background processes behind.
   - Never overwrite or delete remote/production resources or upload sensitive artifacts without explicit user instruction.
