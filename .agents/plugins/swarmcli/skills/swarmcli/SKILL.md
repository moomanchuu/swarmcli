---
name: swarmcli
description: >-
  Plug multiple AI models (GPT/Codex, Claude, Gemini) into a collaborative SwarmCLI run across
  isolated Git worktrees and a shared blackboard, then hand all findings and diffs back into this session.
  Use when the user asks to run a swarm across multiple models, reuse their last swarm lineup, inspect
  swarm diffs/board/status, verify or merge worktrees, or debug stuck swarm agents.
---

# SwarmCLI Collaborative Multi-Model Orchestrator

Use the `swarm-orchestrator` MCP tools directly inside this Antigravity (`agy`) session — no `swarm.yaml` or `default_agent` setup is required for multi-model swarms:

1. **Choose Which Models to Plug In**:
   - Unless the user already passed `--last` or explicit models in their request, call `swarm_roster_options` with `host: "agy"` to read the disk-cached discovered models across installed CLIs plus `lastUsed` and recent presets (pass `refresh: true` only to re-scan CLI binaries).
   - Call `ask_question` offering `lastUsed` (if present) first as a 1-click option alongside ready presets from `presets` (external CLIs / all installed CLIs) or custom multi-select from `availableModels` (external providers first; `agy` models marked as host).
2. **Run Collaborative Swarm & Synthesize Handoff**:
   - Call `swarm_run` with `models: [...]` (or `use_last_roster: true`) and the task prompt (or `swarm_plan` first if previewing).
   - When `swarm_run` completes, synthesize its returned handoff report directly for the user: `handoffSummary`, per-model `output`, shared blackboard `learnings`, `reviews`, `openEscalations`, `changedFiles` / `diffStat`, and `unifiedDiff` readiness.
3. **Inspect Blackboard & Diffs**: Use `swarm_board` for detailed blackboard inspection and `swarm_diff` for unified cross-agent diffs and overlap detection.
4. **Verify & Merge**: Run `swarm_verify` if `swarm.yaml` defines `verify.commands`. Always preview merges with `swarm_merge` (`dry_run: true`) before calling `swarm_merge` with `dry_run: false` and `confirm: true`.
5. **Doctor Diagnostics**: Run `swarm_doctor_status` to detect stalled processes, tool-call loops, or abandoned claims; preview repairs with `swarm_doctor_control` (`action: "fix"`, `dry_run: true`) before confirming `stop` or `fix`.
