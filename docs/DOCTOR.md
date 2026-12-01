# Swarm Doctor — Post-Mortem Diagnostics, Loop Detection & Process Control

## 1. Purpose & Primary Workflow

Because SwarmCLI orchestrates multiple external coding CLIs, SQLite state, Git worktrees, and pseudo-terminal shims across concurrent processes, runs can stall, hit permission deadlocks, or enter infinite retry loops that burn tokens.

**Primary User Workflow (Post-`Ctrl+C` Post-Mortem):**
1. The developer sees a swarm stalling, looping, or burning tokens and hits **`Ctrl+C` (`SIGINT`)** to abort the run.
2. Immediately afterward—without needing to remember a `runId`—they run:
   - `swarm doctor` (fast deterministic triage + anomaly report), or
   - `swarm doctor diagnose` / `/doctor` (AI-assisted root-cause post-mortem & recovery plan).
3. The Doctor automatically targets the **most recent active, interrupted (`sigint`), or failed run**, verifies whether any child processes survived `Ctrl+C`, diagnoses *what was happening*, and guides safe cleanup or fixes.

**Strict Role Boundary:**
- **Read-only on repository source code:** The Doctor never edits application code or joins feature-development worktrees.
- **Operates on runtime state & processes:** Inspects `.swarm/` databases, `runs` / `agent_processes` metadata, crash-safe per-agent `.jsonl` event logs, worktrees, and tracked PIDs/process groups.

---

## 2. Two-Tier Architecture

The Doctor splits into two tiers so the developer can always inspect, detect anomalies, and kill runaway processes—even if LLM APIs are down, rate-limited, or out of budget.

### Tier 1 — Deterministic CLI (`swarm doctor`, zero tokens)
Works offline with zero model calls:

- **`swarm doctor` / `swarm doctor status [--run <id>] [--json]`**
  - Defaults to the latest active/interrupted/failed run if `--run` is omitted.
  - **Surviving / Zombie Process Check:** Verifies whether any tracked `pid`/`pgid` from an interrupted (`sigint`/`sigterm`/`crashed`) run is **still alive and burning tokens** in the background.
  - **Loop, Token-Burn & Stall Heuristics:** Runs zero-token detectors over `.swarm/logs/<runId>/<agent>.jsonl`, SQLite, and worktrees (see Section 3).
  - **Lock & Blackboard Anomalies:** Flags active `file_claims` held by dead agents, locked `.git/swarm-locks/*.db` files with no live runner PID, pending reviews awaiting dead reviewers, and open escalations.
  - **Worktree & SQLite Health:** Reports preserved partial worktrees (`keptPaths`), missing `swarm-session.json` metadata, and SQLite WAL/busy status.
  - **Environment Checks:** Verifies Node.js (`>=24.1.0`), `git`, configured agent CLI binaries, and `dist/mcp/bin.js`.

- **`swarm doctor stop <agent|pid|all> [--run <id>] [--force] [--release-claims]`**
  - Looks up targets in `agent_processes` (refusing to signal arbitrary host PIDs not registered by Swarm).
  - Verifies PID + command/start-time match against the registry to guard against PID reuse.
  - Sends `SIGTERM` to the tracked process group (`-pgid`) so a wrapped PTY shim (`python3` -> CLI -> child `swarm-mcp` process) terminates cleanly as a tree.
  - Waits for a short grace period; escalates to `SIGKILL` only with `--force` (or after confirmation).
  - Leaves `file_claims` intact by default (unless `--release-claims` is passed) so partially edited scopes aren't blindly overwritten.

- **`swarm doctor fix [--run <id>] [--dry-run] [--yes]`**
  - During a run, inspect a pending ACP question and answer it on its originating session. For scripts, pass `--question <token> --answer allow|deny --yes`. A stale question expires with its attempt.
  - A confirmed `--restart <agent> --yes` stops only that quiet session through its coordinator. The coordinator waits for exit and uses the same worktree, task, role and review assignments for the replacement. New output and completion are reported separately.
  - Release a live blocker only after the tracked owner and its worker group have exited and the board has recorded a competing request from a live agent. Report whether that agent subsequently acquired the path. Offline repair uses the run lock and preserves claims with unknown owners.
  - Each coordinator uses a private per-user local SQLite control store outside the checkout. Requests are scoped to a run and a launch attempt. Doctor never reads a launch command or approval instruction from the shared agent board.

### Tier 2 — AI Doctor Post-Mortem (`swarm doctor diagnose` / `/doctor`)
When the deterministic report isn't enough (e.g., *"why did builder loop?"* or *"why did architect and auditor deadlock?"*):

- **Role & Config:** Configured via an optional `doctor:` entry in `swarm.yaml` (or falls back to `default_agent` with read-only permissions). Runs outside agent worktrees in the repo root.
- **Compact Incident Bundle:** Rather than dumping megabytes of raw logs into context, Swarm builds a structured **Incident Bundle** containing:
  1. Run metadata (`run_id`, `prompt`, `started_at`, `ended_at`, `termination_reason: completed | sigint | sigterm | failed`).
  2. Deterministic loop/stall flags & surviving PID alerts.
  3. Per-agent metrics (`event_count`, `tool_call_count`, `output_bytes`, elapsed runtime, `last_event_at`).
  4. Deduplicated repeating-error excerpts + bounded log tails from `.swarm/logs/<runId>/<agent>.jsonl`.
  5. Blackboard snapshot (`claims`, `learnings`, `reviews`, `escalations`, `decision_history`) and partial worktree diff stats.
- **Required Diagnosis Output:**
  1. **What was happening:** Concrete root cause of the stall, infinite loop, permission deadlock, or token burn.
  2. **What is left behind:** Any surviving background PIDs, active locks/claims, and partial worktree changes worth keeping vs. discarding.
  3. **Recovery & prevention steps:** Exact `stop`/claim-release/worktree commands to run now, plus prompt, `swarm.yaml`, or CLI/driver fixes to prevent recurrence.
- **Dedicated Doctor MCP Server:** Attached only to the Doctor session, exposing:
  - **Read-only inspection tools:** `inspect_incident_bundle(run_id?)`, `inspect_processes(run_id?)`, `inspect_logs(run_id, agent_id, tail_lines?)`, `inspect_blackboard(run_id?)`, `inspect_worktrees(run_id?)`.
  - **Confirmation-gated action tools:** `stop_agent_process(run_id, agent_id, force?)`, `release_stale_claim(run_id, claim_id)`, `cleanup_orphaned_worktree(run_id, agent_id)`, `resolve_stuck_escalation(run_id, escalation_id, answer)`.

---

## 3. Loop, Token-Burn & Stall Detection (Deterministic Heuristics)

Computed directly from `.swarm/logs/<runId>/<agent>.jsonl`, SQLite, and git trees without calling an LLM:

1. **Silent Stall:**
   - No new `output` or `tool_call` event for more than a configurable threshold (e.g., `60s`) while process status is still `running`.
   - Stuck in `waiting_permission` (e.g., non-TTY run or missed prompt) or blocked on an unresolved `escalations` / `claim_files` conflict.
2. **Infinite Loop / Token-Burn Thrashing:**
   - **Tool-call cycle:** `>= 3` consecutive identical or alternating `(tool_name, args_hash)` calls without forward progress.
   - **Repeating error loop:** Same normalized error/output line repeated `>= 3` times in the log tail.
   - **High burn / zero diff progress:** High `output_bytes` or `tool_call_count` while the worktree `workingTree` hash remains identical to `baselineTree` (or oscillates back to an earlier tree hash).
   - **Blackboard thrashing:** Repeated `claim_files` conflict rejections or review ping-pong hitting `max_review_rounds`.
3. **Surviving / Zombie Subprocesses:**
   - Run ended with `termination_reason = 'sigint' | 'sigterm' | 'crashed'` while one or more `agent_processes` rows still have live OS PIDs/PGIDs.

### Phase 3 Live Watchdog Tie-In
The same lightweight heuristics from this section can run periodically during `SwarmRunner.run()` inside **Phase 3's Ink TUI**, surfacing an early **"Loop / Stall Warning"** banner and letting the user pause or stop a runaway agent *before* having to `Ctrl+C` the entire swarm.

---

## 4. Required Crash-Safe Runtime Plumbing

All telemetry must survive `Ctrl+C` (`SIGINT`) and unexpected process termination:

1. **SQLite `runs` & `agent_processes` Tables (`.swarm/blackboard.db`):**
   - `runs`: `run_id`, `prompt`, `started_at`, `ended_at`, `termination_reason` (`running` | `completed` | `sigint` | `sigterm` | `failed`).
   - `agent_processes`: `id`, `run_id`, `agent_id`, `driver` (`acp` | `pty` | `solo`), `pid`, `pgid`, `command`, `worktree_path`, `log_path`, `status` (`starting` | `running` | `waiting_permission` | `completed` | `failed` | `stopped` | `crashed`), `started_at`, `last_event_at`, `event_count`, `tool_call_count`, `output_bytes`, `exited_at`, `exit_code`.
   - Written immediately on launch, updated incrementally, and stamped with `termination_reason = 'sigint'` inside the `SIGINT` abort handler.
2. **Crash-Safe Per-Agent Event Log Teeing (`.swarm/logs/<runId>/<agent>.jsonl`):**
   - Append each normalized `AgentEvent` (`status`, `output`, `tool_call`, `permission_prompt`, `exit`) synchronously/line-flushed so an abrupt `Ctrl+C` never truncates the events immediately preceding the abort.
3. **Process-Group Spawning:**
   - Spawn ACP/PTY drivers as process-group leaders (`detached: true` on POSIX, or `os.setpgid(0, 0)` in the macOS `python3` `pty.fork()` shim) so `swarm doctor stop` can cleanly terminate an entire subprocess tree (`python3` + CLI + child `swarm-mcp`) with `process.kill(-pgid, signal)`.

---

## 5. Safety Guardrails & Implementation Stages

### Safety Guardrails
- **PID Ownership Verification:** Never signal a PID not present in `agent_processes` and verified against its recorded command/start-time.
- **No Source Code Edits:** The Doctor cannot edit application source files.
- **Confirmation by Default:** Destructive or state-mutating actions require `[y/N]` confirmation unless `--yes` is explicitly passed.
- **Preserve Unmerged Work:** Stopping processes or fixing runs never deletes modified worktrees or unmerged branches (`keptPaths`).

### Rollout Sequence
- **Stage A (Done) — Crash-Safe Telemetry & Process Registry:** `runs` + `agent_processes` SQLite tables, `SIGINT`-safe `.swarm/logs/<runId>/<agent>.jsonl` teeing, and process-group spawning.
- **Stage B (Done) — Deterministic CLI (`swarm doctor [status|stop|fix]`):** Zero-token post-`Ctrl+C` orphan detection, loop/stall heuristics, safe process-group termination, and tests.
- **Stage C (Next) — AI Post-Mortem (`swarm doctor diagnose` / `/doctor`):** Incident Bundle builder, Doctor MCP server, and integration into Phase 3's REPL/Ink TUI + live watchdog.
