---
description: Launch a collaborative multi-model SwarmCLI run and synthesize its findings & worktrees back into Claude Code
argument-hint: [--last | --models m1,m2] <task prompt>
---

Orchestrate a collaborative multi-model SwarmCLI run for "$ARGUMENTS" (no `swarm.yaml` or `default_agent` setup required):

1. Check if "$ARGUMENTS" starts with inline shortcuts:
   - `--last <task>`: immediately call `swarm_run` with `use_last_roster: true` and the remaining task prompt.
   - `--models <m1,m2,...> <task>`: split the comma-separated model specs and immediately call `swarm_run` with `models: [...]` and the remaining task prompt.
2. Otherwise, choose which models to plug into this swarm:
   - Call `swarm_roster_options` with `host: "claude"` (uses the fast disk cache of installed CLIs + your last-used and recent lineups; pass `refresh: true` only if you need to re-scan newly installed CLIs).
   - Use `AskUserQuestion` to present:
     - First / recommended: `lastUsed` (if present) as a 1-click choice alongside ready presets from `presets` (external models / all installed CLIs).
     - Or let the user pick individual models from `availableModels` via multi-select (external providers such as `codex` / `agy` / `gemini` appear first; `claude` models appear marked `(host)` so you can include Claude when you want all 3).
   - If the task prompt itself is empty after selecting models, ask what the swarm should work on.
3. Launch the collaborative swarm by calling `swarm_run` with the chosen `models` array (or `use_last_roster: true`) and task prompt. Each plugged-in model gets an isolated Git worktree and coordinates on the shared Swarm Blackboard (file claims, learnings, reviews, escalations). Optionally call `swarm_plan` first if the user asks to preview before running.
4. When `swarm_run` finishes, inspect the full returned handoff report and report everything clearly back into this Claude Code session:
   - `handoffSummary` and each participant's `cli`/`model`, exit status, `output`, and `changedFiles` / `diffStat`
   - All shared blackboard `learnings` (what the models discovered and reasoned through together), `reviews`, and any `openEscalations`
   - `unifiedDiff` readiness (`readyToMerge`, `overlappingFiles`, `blockReasons`).
5. Do NOT run `swarm_merge` with `dry_run: false` until the user explicitly confirms merging (preview with `swarm_merge` `dry_run: true` first).
