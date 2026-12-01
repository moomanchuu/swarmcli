# SwarmCLI (`swarm`)

A unified, model-agnostic multi-agent coding CLI that wraps your existing coding CLIs (`claude`, `codex`, `gemini`, etc.) with a shared SQLite MCP Blackboard, isolated Git worktrees, and cross-model QA.

> **Current Status:** Phase 4 — Merge Gates, Automated Test Runners (`verify.commands`), Multi-Model Checkpoint Syncs, `swarm diff` / `swarm verify` / `swarm merge`, built on top of Phases 1–3 and Doctor Stage A+B.
> See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full 4-phase roadmap.

## Quick Start

Requires **Node.js >= 24.1.0** and Git. Team runs use POSIX process groups on macOS or Linux. PTY agents also require Python 3.9 or later.

```bash
nvm install
npm ci
npm run build
npm test
```

Optionally link `swarm` and `swarm-mcp` globally:

```bash
npm link
```

Or run directly via `node dist/cli.js ...`.

## Using the master CLI

Run `swarm init` in the project (or run `swarm` directly in an interactive terminal without `swarm.yaml`) and pick your **default model** from the unified list discovered live across whichever CLIs you have installed (`claude`, `codex`, `agy`, `gemini`)—or type any `model` or `cli:model`. Picking a model automatically configures the matching CLI harness and `default_agent` in `swarm.yaml`. You can also pass `swarm init --model <cli:model>` non-interactively, or inspect/switch models anytime with `swarm model [cli:model | agent model]`. Open `swarm` for a prompt, or pass a query directly.

```bash
swarm                             # Launch the Ink TUI dashboard in an interactive terminal
swarm tui                         # Explicitly launch the Ink TUI dashboard
swarm --plain                     # Fall back to the line-by-line REPL
swarm "Explain this module"
swarm run "Add a health check" --agent builder --model gpt-6.2-sol
swarm model agy:gemini-4-neon-high # Switch active default model & harness in swarm.yaml
swarm run --swarm "Implement and independently review the health check"
swarm run "Review the changes" --agents builder,auditor --dry-run
```

Inside the Ink TUI:
- **View Tabs (`Dashboard`, `Diff`, `Board`, `Inbox`, `Models`, `Doctor`):** Switch views anytime (`Ctrl+G` Diff, `Ctrl+B` Board, `Ctrl+A` Inbox, `Ctrl+P` Models, `Ctrl+D` Doctor, `Esc` back to Dashboard).
- **Model-First Picker (`Ctrl+P` / `/model`):** Opens directly on a unified scrollable list of live models across all installed CLIs (`↑`/`↓` + `Enter` switches your active model & CLI harness in `swarm.yaml`, `r` refreshes). Press `←`/`→`/`Tab` to customize individual swarm roles (`architect`, `builder`, `auditor`), or type `/model <model|cli:model>` or `/model <role> <model|default>`. Active models appear in the header and agent cards.
- **Conversational Activity Stream & Markdown:** Live streamed user prompts, formatted Markdown agent responses, tool call badges (`Ctrl+O` folds/expands tool calls), and `PageUp`/`PageDown` scrollback (`/clear` resets the stream).
- **Composer Autocomplete & Cursor Editing:** Typing `/` pops up slash-command suggestions and typing `@` opens a fuzzy `@file` picker (`↑`/`↓` select, `Tab` apply, `Esc` dismiss, `←`/`→`/`Ctrl+W`/`Ctrl+U` cursor editing).
- **Live Agent Dashboard:** Tracks `IDLE`, `STARTING`, `WORKING`, `BLOCKED`, `REVIEWING`, `DONE`, and `FAILED` states per agent plus live output tails (`Tab` cycles focused agent when autocomplete is closed).
- **Unified Diff Inspector (`Ctrl+G` / `/diff`):** Displays merge readiness (`READY TO MERGE` vs `BLOCKED`), per-agent verification/review status, overlaps, and syntax-colored scrollable hunks.
- **Approval Inbox (`Ctrl+A`):** Queues interactive ACP permission requests and open blackboard escalations (refreshed every 5 seconds during a run). Navigate with `↑`/`↓` and press `a` (approve) / `d` (deny) directly, or use `/approve <perm-id>`, `/deny <perm-id>`, and `/resolve <id> <answer>`. Read-only agents can only forward requests declared as `read`/`search`/`think` whose input carries no command or edit fields; all others are denied automatically.
- **Live Watchdog:** Surfaces early `silent_stall`, `tool_call_loop`, `repeating_error_loop`, and `high_burn_no_progress` alerts during active runs.
- **Triage Mode:** When `triage.mode: auto` is set in `swarm.yaml`, complex multi-file prompts automatically route to the team while localized tasks stay solo; `triage.mode: manual` (the default) stays solo unless `/swarm`, `--swarm`, or `--agents` is specified.

## Running SwarmCLI Inside Claude Code or Antigravity (`agy`)

Instead of switching terminals, you can plug SwarmCLI's Host/Orchestrator MCP server (`swarm-host-mcp` / `swarm mcp-host`) directly into **Claude Code** or **Antigravity (`agy`)**:

```bash
# Preview generated configs without modifying anything
swarm integrate all --dry-run

# Install project-local Claude Code (.mcp.json + .claude/commands/swarm*.md) & AGY (.agents/plugins/swarmcli/)
swarm integrate all

# Or target just one host, or install user-global configs:
swarm integrate claude
swarm integrate agy --global
```

Once installed:
- **Claude Code:** Uses `.mcp.json` (`swarm-orchestrator`) plus `/swarm`, `/swarm-diff`, `/swarm-merge`, and `/swarm-doctor` slash commands in `.claude/commands/`.
- **Antigravity (`agy`):** Loads the `swarmcli` plugin (`plugin.json`, `mcp_config.json`, `skills/swarmcli/SKILL.md`).
- **Model-First Multi-Model `/swarm` (Zero Config):** Calling `/swarm` inside Claude Code or `agy` calls `swarm_roster_options` to show your **Last used** lineup for 1-click reuse alongside presets and disk-cached live models from installed CLIs (`claude`, `codex`, `agy`, `gemini`) — or pass `/swarm --last <task>` or `/swarm --models astra,neon <task>`. Selected models run collaboratively in isolated worktrees on the shared blackboard without needing `swarm.yaml` or `default_agent`, and return a full handoff report (`handoffSummary`, per-model `output`, shared blackboard `learnings`, `reviews`, and `unifiedDiff` readiness) straight back into your active session.
- **Host MCP Tools (`swarm-orchestrator`):** `swarm_roster_options`, `swarm_plan`, `swarm_run`, `swarm_solo`, `swarm_list_models`, `swarm_set_model`, `swarm_board`, `swarm_diff`, `swarm_verify`, `swarm_merge` (defaults to `dry_run: true`, requires `confirm: true` to apply), `swarm_doctor_status`, and `swarm_doctor_control`.
- **Recursion Guard:** Worker CLIs spawned by `swarm` receive only the worker Blackboard MCP server (`swarm-blackboard`), run Claude with `--strict-mcp-config`, and carry `SWARM_WORKER_AGENT` / `SWARM_NESTING_DEPTH` so `swarm_run` / `swarm_solo` refuse recursive swarm-inside-swarm calls.

An ordinary query launches one local CLI in the current checkout. Within the master prompt, `/swarm <task>` starts the configured team. Entering `/swarm` alone reuses your last task. The solo agent can suggest that command. Each new turn defaults to solo. The prompt keeps up to 24,000 characters of recent solo conversation in memory. Enter `/exit` to finish.

Use `--dry-run` to see the selected executable and arguments. A team preview includes each agent’s stage, worktree, branch and MCP configuration path. Review IDs and patch hashes are assigned after workers finish.

### Launcher settings and trust

The CLI accepts the installed `claude`, `codex` and `gemini` commands with their default arguments. Custom executable paths, extra arguments, and the `auto_commit` strategy require approval for the checkout. Inspect the configuration and the scripts it invokes, then run `swarm trust` (or `swarm trust --config <path>`). Changing the approved launcher settings invalidates that approval. Approval covers command settings. A project script can change while retaining its path.

Agent processes inherit a limited environment with OS basics, a PATH excluding checkout-local and relative directories, and credentials specific to their provider. Agents still run as the local user. Read-only roles use the provider’s plan or sandbox mode and accept only model selection and verbosity as extra arguments. The programmatic runner accepts configuration supplied by its caller.

### Team execution and recovery

- With the default `copy_to_worktree` strategy, a private Git index captures working files once. Each agent receives the same baseline. The runner reports changes relative to that baseline, including deletions of inherited work and newly created files.
- Workers run concurrently. Agents configured with `stage: review` start after workers finish successfully. A read-only agent named `auditor` uses the review stage by default. Each reviewer receives a review ID and SHA-256 for each worker patch. It must fetch the complete patch through `read_review_patch` and submit a decision. Pending reviews, requested changes, failed workers and detected reviewer edits cause the run to fail and preserve the checkouts.
- Team runs use ACP for Gemini and PTY for Claude and Codex. Custom read-write adapters can select either supported transport. The runner writes MCP settings under `.swarm/mcp-configs/`. Gemini receives the stdio server through ACP, Claude receives a configuration file, and Codex receives command-line settings.
- ACP processes report the result of their prompt through JSON-RPC. Unsafe or unclassified permission requests from a read-only session are denied. In an interactive terminal the operator can answer eligible requests. For direct keyboard input to a PTY, use `swarm run --swarm --attach builder "task"`. Ctrl-C cancels the team. Printed terminal prompts never generate approval events.
- `agents.<name>.timeout_ms` defaults to 1,800,000 ms (30 minutes) per team agent. On timeout or cancellation the runner stops the agent’s process group and attempts to collect its diff. Results include the last 65,536 characters of agent output.
- Use `swarm worktrees list` to find retained checkouts. `swarm worktrees cleanup <runId> --delete-branches` acquires the run lock and checks the recorded baseline, staged and ignored files, and branch ancestry before removing a checkout. An active run owns that same lock. A process exit releases it.

## Phase 1: Registering the MCP Blackboard Manually Across Agent CLIs

Point all participating agent CLIs at the **same** SQLite database path (for example, `/path/to/your-repo/.swarm/blackboard.db`) with each agent's own `--agent` identity. The examples use the binaries installed by `npm link`. Each session can write only under its configured identity. Claims coordinate cooperating agents and use portable case-insensitive, Unicode-normalized repository-relative names.

### Claude Code

```bash
claude mcp add swarm-blackboard -- swarm-mcp --agent claude --db /path/to/repo/.swarm/blackboard.db
```

### Codex CLI

```bash
codex mcp add swarm-blackboard -- swarm-mcp --agent codex --db /path/to/repo/.swarm/blackboard.db
```

### Gemini CLI (`~/.gemini/settings.json`)

```json
{
  "mcpServers": {
    "swarm-blackboard": {
      "command": "swarm-mcp",
      "args": [
        "--agent",
        "gemini",
        "--db",
        "/path/to/repo/.swarm/blackboard.db"
      ]
    }
  }
}
```

## Available MCP Tools

1. `claim_files` — Register exclusive write ownership over files or directories (`paths`, `reason?`, `agent_id?`). Overlapping directory/file claims by other agents are rejected atomically.
2. `release_files` — Release active claims (`paths?`, `release_all?`, `agent_id?`).
3. `post_learning` — Share discoveries, dead ends, schema quirks, decisions, or warnings (`note`, `category?`, `files?`, `agent_id?`).
4. `read_board` — Read active claims, learnings, reviews, and escalations (`since_learning_id?`, `category?`, `include_released_claims?`, `limit?`, `offset?`).
5. `request_review` — Request review by a different agent using `branch`, `target_agent`, and `revision` (full commit SHA or SHA-256 of the diff). Retries reuse the same record. The run’s `triage.max_review_rounds` sets the limit. At the cap, one human escalation is recorded. Answer `resume` to permit a new cycle, or record another answer to end that cycle.
6. `read_review_patch` — Fetch a page of the assigned runner-generated patch using `review_id` and `offset`. Follow `nextOffset` until it is null. Pages specify their encoding. For a non-UTF-8 patch, decode the concatenated base64 text to recover the original Git bytes.
7. `submit_review` — Submit `approved` or `changes_requested` feedback for an assigned review (`review_id`, `status`, `feedback`).
8. `escalate_to_user` — Raise a blocking question for human input (`question`, `context?`).

A reviewer can explicitly amend feedback with `amend_version` (zero for the first amendment). A human can use `swarm resolve <id> <answer> --amend-version <n>`. The board retains all superseded decisions. For existing databases, earlier reviews remain visible with a null revision. Request a pinned review before using older work for approval.

## Inspecting & Managing the Blackboard

```bash
# Inspect active claims, learnings, reviews, and escalations
node dist/cli.js board --db /path/to/repo/.swarm/blackboard.db

# Page through reviews and escalations, with active items first
swarm board --offset 100 --limit 100

# Release one abandoned claim by its board ID
swarm recover 12 --run my-run

# Answer an open escalation (e.g. #1)
node dist/cli.js resolve 1 "Use JWT cookies for session storage" --db /path/to/repo/.swarm/blackboard.db

# Clear blackboard state for the current run
node dist/cli.js reset --db /path/to/repo/.swarm/blackboard.db
```

## Swarm Doctor (Post-`Ctrl+C` Diagnostics & Process Control)

If a run stalls, loops, or you `Ctrl+C` out of a swarm, inspect and recover safely with `swarm doctor` (zero LLM tokens):

```bash
# Inspect the latest active/interrupted/failed run for surviving PIDs, loops, stalls, and stale claims
node dist/cli.js doctor status

# Gracefully stop a runaway tracked agent (or "all"), optionally releasing its file claims
node dist/cli.js doctor stop builder --release-claims --yes

# Diagnose the blocker and make a recovery decision interactively
swarm doctor fix

# Inspect first or target a particular live run from a second terminal
swarm doctor fix --run my-run --dry-run
swarm doctor fix --run my-run --question <token-from-preview> --answer deny --yes
swarm doctor fix --run my-run --restart builder --yes
```

Doctor can answer an outstanding ACP question on its original session. In a live team it releases a claim when a tracked owner has exited and another running agent has requested the path. It checks whether the waiting agent acquires the path on retry. For a quiet agent, Doctor shows the last observed activity and asks before starting one replacement with the original task, worktree, and edits. The replacement starts a fresh provider conversation and shares the original agent timeout. PTY questions can be answered directly in an attached terminal.

The report distinguishes an acknowledged decision, fresh activity, a completed turn, and a repair whose effect is still unknown. A generic `--yes` authorizes stale-claim cleanup. Scripted approval requires the current question token, and scripted restart requires the agent name. After the coordinator exits, Doctor can recover verified stale claims. Live approval and restart require the original coordinator. The local recovery channel is private to the operating-system user and intended for trusted local providers.

## Phase 4: Verification, Checkpoint Syncs & Merge Gates

Configure automated verification commands in `swarm.yaml` (and approve via `swarm trust`):

```yaml
verify:
  timeout_ms: 300000
  require_approval_before_merge: true
  env: ["DATABASE_URL"] # optional: extra variables verify commands may see
  commands:
    - name: typecheck
      command: npm
      args: ["run", "typecheck"]
    - name: test
      command: npm
      args: ["test"]
```

When `verify.commands` are configured, `SwarmRunner` runs them inside each worker's isolated worktree after execution. On failure, it triggers a **checkpoint sync retry** (up to `triage.max_review_rounds`) feeding the failure tail back to the worker, and escalates to the user on the blackboard if the convergence cap is reached.

Verify commands execute agent-written code, so they receive only OS basics (`HOME`, `USER`, `TMPDIR`, `LANG`, …), a `PATH` without checkout-local directories, `CI=1`, and the variable names listed in `verify.env`. Provider credentials and the rest of your environment are withheld. An agent can still edit the scripts a verify command runs (for example `package.json`); `swarm diff` and `swarm merge` flag such sensitive paths.

When a review-stage agent requests changes, the runner sends its feedback back to the authoring worker, re-verifies, and requests a fresh review of the revised patch, again up to `triage.max_review_rounds`, then escalates.

The runner records each agent's outcome, patch hash and verification result in the blackboard database. `swarm merge` blocks a patch unless:

- its agent finished successfully (an interrupted, timed-out or failed agent stays blocked);
- when `verify.commands` exist, a passing verification is recorded for the patch's exact SHA-256 (`swarm verify <runId>` re-verifies and records it);
- when `require_approval_before_merge` is true (the default), a review-stage agent approved that exact patch revision and no eligible reviewer objected to it — approvals by worker agents and approvals of earlier revisions do not count;
- no files overlap across agents (compared case-insensitively, including file-versus-directory clashes) and no escalation is open.

Merging holds the run lock (an active run cannot be merged or cleaned), re-checks that each worktree still matches the summary, and applies all patches in one atomic `git apply`. `--commit` refuses to run when the index has staged changes or when a touched file has uncommitted local edits, so only the agents' work is committed. `--force` overrides the eligibility checks above but never overlaps.

Inspect and merge verified diffs safely back into your active branch:

```bash
# Inspect unified diff, verification status, and cross-agent overlap checks
swarm diff --patch

# Re-run verify.commands inside a run's retained worktrees
swarm verify <runId>

# Pre-check patches without modifying the repo
swarm merge <runId> --dry-run

# Apply verified non-overlapping diffs, commit, and clean up temporary branches
swarm merge <runId> --commit --delete-branches --yes
```
