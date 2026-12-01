---
description: Diagnose SwarmCLI stalls, loops, orphan processes, and claims
argument-hint: [runId]
---

Run SwarmCLI post-mortem / runtime diagnostics (optional runId: "$ARGUMENTS"):

1. Call `swarm_doctor_status` to check environment health, tracked PIDs, loops/stalls, and stale claims.
2. Summarize any anomalies and suggested actions.
3. Before mutating state, preview repairs with `swarm_doctor_control` (`action: "fix"`, `dry_run: true`) and ask for confirmation before running `stop` or `fix` with `confirm: true`.
