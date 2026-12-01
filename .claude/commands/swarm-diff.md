---
description: Inspect unified cross-agent diffs and verification readiness for a SwarmCLI run
argument-hint: [runId]
---

Inspect the latest (or specified: "$ARGUMENTS") SwarmCLI run diffs:

1. Call `swarm_diff` (pass `run_id` if provided).
2. Report per-agent changed files, overlap conflicts, review/verification status, and block reasons.
3. If `verify.commands` are configured and verification has not yet passed, ask whether to run `swarm_verify`.
