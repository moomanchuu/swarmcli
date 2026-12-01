# SwarmCLI Architecture

`swarm` is a unified, model-agnostic multi-agent coding CLI that wraps existing developer coding CLIs (`claude`, `codex`, `gemini`, etc.)—running solo on small tasks and orchestrating a communicating, self-checking swarm on complex tasks.

## Locked-In Design Decisions

- **CLI Command:** `swarm` (plus `swarm-mcp` as the dedicated stdio MCP server binary).
- **Agent Integration:** Strictly wraps existing installed coding CLIs via ACP / PTY.
  - **TODO (Future):** Add optional support for direct LLM API key providers (e.g., Anthropic / OpenAI / Google API keys) alongside wrapped CLIs.
- **Uncommitted WIP Strategy:** `copy_to_worktree` — uncommitted tracked edits and untracked files on the developer's active branch are snapshotted and applied into isolated agent worktrees without mutating the active branch.
- **Runtime & Storage:** Node.js (`>=24.1.0`, TypeScript ESM) using built-in `node:sqlite` (`DatabaseSync`) with WAL mode and `busy_timeout` for zero-native-build local persistence.

## 4-Layer Architecture

1. **Layer 1 — Front-Door Router (Triage):** `triageTask` (`src/triage/router.ts`) evaluates prompts cleanly—staying solo in `manual` mode unless `/swarm`, `--swarm`, or `--agents` is used, and routing localized vs. multi-file/complex tasks in `auto` mode.
2. **Terminal UI (`src/tui/`):** Ink (React for CLI) dashboard featuring live per-agent panes, an approval inbox for permission prompts and escalations, a live loop/stall watchdog banner, and blackboard/doctor views.
2. **Layer 2 — Universal Agent Drivers (ACP + PTY):**
   - `AcpDriver` (`src/drivers/acp-driver.ts`): Newline-delimited JSON-RPC 2.0 (`initialize`, `session/new` with `mcpServers`, `session/prompt`, `session/update`, `session/request_permission`).
   - `PtyDriver` (`src/drivers/pty-driver.ts`): Real kernel pseudo-terminal allocation (Python `pty.fork()` on macOS and Linux) with process-group cancellation and explicit operator attachment.
   - `prepareMcpInjection` (`src/drivers/mcp-inject.ts`): Generates external `.swarm/mcp-configs/<runId>/<agent>.json` configs and CLI-specific flags/env for `claude`, `codex`, `gemini`, and custom binaries.
3. **Layer 3 — Automatic Git Worktree Manager:**
   - `GitWorktreeManager` (`src/git/worktree.ts`): Creates isolated `swarm/<run>/<agent>` branches and `.swarm/worktrees/<run>/<agent>` directories off `HEAD`, applies WIP via `copy_to_worktree` (or `auto_commit` / `require_clean`), inspects worktree diffs, and cleans up temporary worktrees/branches.
   - The runner checks every selected launcher and worktree destination, then snapshots the base once. Workers finish before review agents receive patch assignments. The runner and operator cleanup both acquire the same per-run SQLite lock in Git’s common directory.
4. **Layer 4 — The Shared Brain (Local MCP Server):** SQLite-backed local MCP server (`.swarm/blackboard.db`) shared across all agents via stdio, exposing:
   - `claim_files` / `release_files` — atomic directory/file ownership locking to prevent overlapping edits.
   - `post_learning` / `read_board` — asynchronous shared discoveries, dead ends, schema quirks, and decisions.
   - `request_review`, `read_review_patch` and `submit_review` store a revision-pinned review, deliver its patch to the assigned reviewer, and record the decision. Managed reviews require complete patch delivery. Round tracking and convergence caps also apply to manual reviews.
   - `escalate_to_user` — human-in-the-loop deadlock breaking.

## Phased Roadmap

1. **Phase 1 (Done) — The MCP Blackboard:** Repo scaffold, `swarm.yaml` config schema, SQLite blackboard service, stdio MCP server (`swarm mcp` / `swarm-mcp`), CLI board inspection/resolution (`swarm board`, `swarm resolve`, `swarm reset`, `swarm init`), and unit + multi-process stdio MCP integration tests.
2. **Phase 2 (Done) — Automated Worktree & Process Runner:** `GitWorktreeManager` (`copy_to_worktree` WIP support), ACP/PTY process drivers with automatic `swarm-blackboard` MCP injection, `SwarmRunner` orchestrator (`swarm run`, `swarm run --dry-run`, `swarm worktrees`), and worktree/driver/runner integration tests.
3. **Phase 3 (Done) — Front-Door TUI & Triage:** Ink terminal interface (`swarm` / `swarm tui`) with live status dashboard, approval inbox, live loop/stall watchdog, and `auto | manual` triage routing (`src/triage/router.ts`).
4. **Phase 4 (Done) — Merge Gates & Checkpoint Syncs:** Automated verification runners (`src/gates/verifier.ts`), checkpoint retry & convergence-cap sync (`src/gates/checkpoint.ts`), unified diff presentation & safe `git apply --check` merge gates (`src/gates/merge.ts`), and `swarm diff` / `swarm verify` / `swarm merge` CLI commands.
5. **Doctor Role (Scoped) — Out-of-Band Diagnostics & Process Control:** See [docs/DOCTOR.md](DOCTOR.md) for the scoped `swarm doctor` CLI and `/doctor` diagnostic agent design.
