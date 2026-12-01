---
description: Preview and apply verified SwarmCLI worktree diffs into the current branch
argument-hint: [runId]
---

Preview and safely merge SwarmCLI diffs for run "$ARGUMENTS" (defaults to latest run):

1. First call `swarm_merge` with `dry_run: true` to preview eligible agents, overlapping files, warnings, and block reasons.
2. Present the dry-run preview clearly and ask the user for explicit confirmation.
3. Only after confirmation, call `swarm_merge` with `dry_run: false` and `confirm: true`.
