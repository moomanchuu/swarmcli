#!/usr/bin/env node
import { existsSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createInterface as questionInterface } from 'node:readline/promises';
import { parseArgs, stripVTControlCharacters } from 'node:util';
import { StringDecoder } from 'node:string_decoder';
import { checkLaunchTrust, executablePath, trustLaunchers } from './config/launch-policy.js';
import { runSolo, soloAgent, soloArgs } from './runner/solo.js';
import { resolve } from 'node:path';
import {
  BUILTIN_CLI_PROVIDERS,
  detectInstalledClis,
  discoverAllInstalledModels,
  discoverModelsForCli,
  inferCliForModel,
  isClearModelKeyword,
  normalizeModelSetting,
  normalizeProviderName,
  parseQualifiedModelInput,
  validateModelName,
  type BuiltinCliProvider,
  type DiscoveredModels,
  type UnifiedModelChoice,
} from './config/models.js';
import {
  DEFAULT_AGENT_CHOICES,
  loadSwarmConfig,
  parseSwarmConfig,
  renderDefaultSwarmYaml,
  resolveConfiguredAgentName,
  resolveTargetForCliModel,
  updateSwarmConfigFile,
  type DefaultAgentChoice,
  type SwarmConfig,
} from './config/schema.js';
import { BlackboardService, type BoardSnapshot } from './db/blackboard.js';
import { checkoutRoot, openBlackboardDb, repositoryRoot, resolveDbPath, worktreeSession } from './db/client.js';
import { ProcessRegistry } from './db/processes.js';
import type { DriverMode } from './drivers/types.js';
import { GitWorktreeManager } from './git/worktree.js';
import {
  applyMergeGate,
  buildUnifiedDiff,
  formatUnifiedDiffReport,
  loadMergeGateState,
  mergePolicyFromConfig,
  patchRevision,
  runWorktreeVerification,
  type MergeGateState,
  type WorktreeVerificationResult,
} from './gates/index.js';
import { startStdioMcpServer } from './mcp/server.js';
import { startHostStdioMcpServer } from './mcp/host-server.js';
import { installIntegration, type InstallIntegrationResult, type IntegrationTarget } from './integrations/index.js';
import { SwarmRunner, type SwarmRunPlan, type SwarmRunResult } from './runner/orchestrator.js';
import {
  SwarmDoctor,
  type DoctorStatusReport,
  type FixRunResult,
  type StopTargetResult,
} from './doctor/index.js';
import { triageTask } from './triage/router.js';
import { launchTui } from './tui/index.js';

const VERSION = '0.1.0';

interface CommonFlags {
  dbPath?: string;
  repoRoot?: string;
  agentId?: string;
  defaultAgent?: DefaultAgentChoice;
  defaultAgentTarget?: string;
  model?: string;
  runId?: string;
  configPath?: string;
  agents?: string[];
  driver?: DriverMode;
  attach?: string;
  swarm: boolean;
  global: boolean;
  offset: number;
  amendVersion?: number;
  limit: number;
  keepWorktrees: boolean;
  dryRun: boolean;
  plain: boolean;
  patch: boolean;
  commit: boolean;
  message?: string;
  deleteBranches: boolean;
  yes: boolean;
  releaseClaims: boolean;
  stallSeconds?: number;
  restart?: string;
  question?: string;
  answer?: 'allow' | 'deny';
  json: boolean;
  force: boolean;
  help: boolean;
  positionals: string[];
}

function parseDriverMode(value: string): DriverMode {
  if (value === 'auto' || value === 'acp' || value === 'pty') {
    return value;
  }
  throw new Error(`Invalid --driver "${value}". Expected "auto", "acp", or "pty".`);
}

function parseDefaultAgentFlag(value: string): DefaultAgentChoice {
  const normalized = value.trim().toLowerCase();
  if ((DEFAULT_AGENT_CHOICES as readonly string[]).includes(normalized)) {
    return normalized as DefaultAgentChoice;
  }
  throw new Error(`Invalid --default-agent "${value}". Expected "claude", "gemini", "codex", or "agy".`);
}

function parseModelFlagValue(value: string): string {
  const parsed = parseQualifiedModelInput(value);
  if (parsed.cli) {
    return parsed.model ? `${parsed.cli}:${parsed.model}` : `${parsed.cli}:default`;
  }
  return isClearModelKeyword(value) ? 'default' : validateModelName(value);
}

/**
 * Prompt the user in a TTY with a single model-first list across all installed CLIs.
 * Selecting a model automatically determines both the CLI harness and model.
 */
async function promptDefaultModelFirst(options?: {
  header?: string;
  filterCli?: DefaultAgentChoice;
}): Promise<{ cli: DefaultAgentChoice; model?: string; installedClis: BuiltinCliProvider[] } | undefined> {
  if (options?.header) {
    process.stderr.write(`${options.header}\n`);
  }
  process.stderr.write('Discovering available models from installed CLIs...\n');
  const discovered = await discoverAllInstalledModels({
    providers: options?.filterCli ? [options.filterCli] : undefined,
  });
  const installedClis = discovered.installedClis;
  const choices: UnifiedModelChoice[] =
    discovered.choices.length > 0
      ? discovered.choices
      : (options?.filterCli ? [options.filterCli] : [...BUILTIN_CLI_PROVIDERS]).map((cli) => ({
          id: null,
          cli,
          label: 'CLI default',
          description: `Let ${cli} choose its default model`,
          source: 'default' as const,
        }));

  process.stderr.write('Select default model (CLI harness in brackets):\n');
  choices.forEach((choice, idx) => {
    const title = choice.id
      ? choice.label !== choice.id
        ? `${choice.label} (${choice.id})`
        : choice.id
      : 'CLI default';
    const detail = choice.id ? '' : ` — ${choice.description}`;
    process.stderr.write(`  ${String(idx + 1).padStart(2, ' ')}) ${title} [${choice.cli}]${detail}\n`);
  });

  if (installedClis.length === 0) {
    process.stderr.write('  (no built-in CLI binaries detected on PATH — pick a harness or enter cli:model)\n');
  }

  const maxChoice = choices.length;
  const rl = questionInterface({ input: process.stdin, output: process.stderr });
  const end = new AbortController();
  rl.once('close', () => end.abort());
  rl.once('SIGINT', () => end.abort());
  try {
    while (!end.signal.aborted) {
      let reply: string;
      try {
        reply = await rl.question(`Model [1-${maxChoice}, model name, or cli:model, default: 1]: `, {
          signal: end.signal,
        });
      } catch (error) {
        if (end.signal.aborted) {
          process.stderr.write('\n');
          return undefined;
        }
        throw error;
      }
      const trimmed = reply.trim();
      if (trimmed === '') {
        const first = choices[0]!;
        return { cli: first.cli, model: first.id ?? undefined, installedClis };
      }
      if (/^\d+$/.test(trimmed)) {
        const index = Number(trimmed);
        if (index >= 1 && index <= maxChoice) {
          const picked = choices[index - 1]!;
          return { cli: picked.cli, model: picked.id ?? undefined, installedClis };
        }
        process.stderr.write(`Invalid choice "${trimmed}". Enter 1-${maxChoice} or a model name.\n`);
        continue;
      }

      const lower = trimmed.toLowerCase();
      if ((BUILTIN_CLI_PROVIDERS as readonly string[]).includes(lower)) {
        return { cli: lower as DefaultAgentChoice, installedClis };
      }

      try {
        const parsed = parseQualifiedModelInput(trimmed);
        if (parsed.cli) {
          return { cli: parsed.cli, model: parsed.model ?? undefined, installedClis };
        }
        if (!parsed.model) {
          const fallbackCli = options?.filterCli ?? choices[0]!.cli;
          return { cli: fallbackCli, installedClis };
        }
        const inferredCli =
          options?.filterCli ??
          inferCliForModel(
            parsed.model,
            installedClis.length > 0 ? installedClis : BUILTIN_CLI_PROVIDERS,
            choices,
          );
        if (!inferredCli) {
          const available = installedClis.length > 0 ? installedClis : BUILTIN_CLI_PROVIDERS;
          process.stderr.write(
            `Model "${parsed.model}" could run on multiple CLIs (${available.join(', ')}). Specify as <cli>:${parsed.model}.\n`,
          );
          continue;
        }
        return { cli: inferredCli, model: parsed.model, installedClis };
      } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      }
    }
    return undefined;
  } finally {
    rl.close();
  }
}

async function discoverModelsForAgents(
  config: SwarmConfig,
  targetAgent?: string,
): Promise<Map<string, DiscoveredModels>> {
  const entries = targetAgent
    ? [[targetAgent, config.agents[targetAgent]!] as const]
    : Object.entries(config.agents);
  const uniqueClis = [...new Set(entries.map(([, agent]) => agent.cli))];
  const discovered = await Promise.all(uniqueClis.map((cli) => discoverModelsForCli(cli)));
  return new Map(uniqueClis.map((cli, idx) => [cli, discovered[idx]!]));
}

function formatModelSummary(
  config: SwarmConfig,
  discoveredByCli: ReadonlyMap<string, DiscoveredModels>,
  targetAgent?: string,
): string {
  const resolvedDefault = (() => {
    try {
      return resolveConfiguredAgentName(config);
    } catch {
      return config.default_agent;
    }
  })();
  const entries = targetAgent
    ? [[targetAgent, config.agents[targetAgent]!] as const]
    : Object.entries(config.agents);
  const activeAgent = config.agents[resolvedDefault];
  const activeSummary = activeAgent
    ? `${activeAgent.model ?? 'CLI default'} [${activeAgent.cli}] (role: ${resolvedDefault})`
    : config.default_agent;
  const lines = [`active default: ${activeSummary}`];
  for (const [name, agent] of entries) {
    const marker = name === resolvedDefault ? '*' : ' ';
    const modelLabel = agent.model ?? 'CLI default';
    lines.push(`${marker} ${name}: model=${modelLabel}, cli=${agent.cli} (${agent.permissions})`);
    const models = discoveredByCli.get(agent.cli)?.models ?? [];
    if (targetAgent && models.length > 0) {
      lines.push(`  available: ${models.map((m) => m.id).join(', ')}`);
    }
  }
  return lines.join('\n') + '\n';
}

function configPathFor(flags: CommonFlags): string {
  return flags.configPath ?? (existsSync('swarm.yaml') ? 'swarm.yaml' : resolve(repositoryRoot(), 'swarm.yaml'));
}

/** Load swarm.yaml, or interactively prompt to create one on first TTY run. */
async function loadOrInitConfig(flags: CommonFlags): Promise<SwarmConfig | undefined> {
  const path = configPathFor(flags);
  if (flags.configPath || existsSync(path)) return loadSwarmConfig(path);
  if (!process.stdin.isTTY || flags.json || flags.dryRun) return loadSwarmConfig(path);
  const picked = await promptDefaultModelFirst({ header: `No swarm.yaml found at ${path}.` });
  if (!picked) {
    process.stderr.write('Aborted.\n');
    process.exitCode = 1;
    return undefined;
  }
  writeFileSync(
    path,
    renderDefaultSwarmYaml(picked.cli, {
      model: picked.model,
      installedClis: picked.installedClis,
    }),
    'utf8',
  );
  process.stdout.write(
    `Created ${path} (model: ${picked.model ?? 'CLI default'} via ${picked.cli}, default_agent: ${picked.cli})\n`,
  );
  return loadSwarmConfig(path);
}

/** Project config when present, otherwise schema defaults (strictest merge policy). */
function loadConfigOrDefaults(flags: CommonFlags): SwarmConfig {
  const path = configPathFor(flags);
  if (flags.configPath || existsSync(path)) return loadSwarmConfig(path);
  return parseSwarmConfig('version: 1\n');
}

/** Resolve the target run and the persisted merge-gate state for diff/merge. */
function loadRunGate(flags: CommonFlags, usage: string): {runId: string; gate: MergeGateState} {
  const config = loadConfigOrDefaults(flags);
  const dbPath = resolveDbPath(flags.dbPath);
  let runId: string | undefined = flags.positionals[0] ?? flags.runId ?? worktreeSession().runId;
  let gate: MergeGateState | undefined;
  if (dbPath === ':memory:' || existsSync(dbPath)) {
    const db = openBlackboardDb(dbPath);
    try {
      runId ??= new ProcessRegistry(db).getLatestRun()?.runId;
      if (runId) gate = loadMergeGateState(db, runId, config);
    } finally {
      db.close();
    }
  }
  if (!runId) throw new Error(usage);
  // Without a database nothing about the run was recorded, so every agent stays blocked.
  return {runId, gate: gate ?? {policy: mergePolicyFromConfig(config), reviews: [], openEscalations: 0, recordedResults: []}};
}

function parseFlags(command: string, argv: string[]): CommonFlags {
  const allowed: Record<string, string[]> = {
    trust: ['config'], run: ['config','db','run','agents','agent','model','driver','attach','swarm','keep-worktrees','dry-run','plain','json','stall-seconds'],
    tui: ['config','db','run','driver','keep-worktrees','stall-seconds'],
    diff: ['config','db','run','patch','json'],
    verify: ['config','db','run','json'],
    merge: ['config','db','run','dry-run','commit','message','yes','force','keep-worktrees','delete-branches','json'],
    worktrees: ['json','delete-branches'], board: ['db','run','json','offset','limit'],
    reset: ['db','run'], recover: ['db','run'], resolve: ['db','run','amend-version'],
    doctor: ['db','run','config','json','force','dry-run','yes','release-claims','stall-seconds','restart','question','answer'],
    mcp: ['db','run','agent'],
    'mcp-host': ['repo','config','db'],
    integrate: ['global','dry-run','force','json'],
    init: ['force','default-agent','model'],
    model: ['config','default-agent','json'],
  };
  const strings = new Set(['db','repo','run','agents','agent','default-agent','model','attach','driver','config','limit','offset','amend-version','stall-seconds','restart','question','answer','message']);
  const options: Record<string, {type: 'string' | 'boolean'; short?: string}> = {help: {type: 'boolean', short: 'h'}};
  for (const key of allowed[command]) options[key] = {type: strings.has(key) ? 'string' : 'boolean'};
  if (command === 'init') options.force.short = 'f';
  const {values, positionals, tokens} = parseArgs({args: argv, options, allowPositionals: true, tokens: true});
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    if (seen.has(token.name)) throw new Error(`Repeated --${token.name}`);
    seen.add(token.name);
  }
  const value = (key: string) => typeof values[key] === 'string' ? values[key] as string : undefined;
  for (const key of strings) {
    if (value(key) !== undefined && !value(key)?.trim()) throw new Error(`Empty --${key}`);
  }
  const answer = value('answer');
  if (command === 'doctor') {
    const sub = positionals[0] ?? 'status';
    if (sub !== 'fix' && ['dry-run','restart','answer','question'].some(key => seen.has(key))) throw new Error('These recovery options require doctor fix');
    if (sub !== 'stop' && (seen.has('force') || seen.has('release-claims'))) throw new Error('--force and --release-claims require doctor stop');
    if (answer && answer !== 'allow' && answer !== 'deny') throw new Error('--answer requires allow or deny');
    if (Boolean(answer) !== Boolean(value('question'))) throw new Error('Supply --question <token> with --answer allow|deny');
    if (answer && value('restart')) throw new Error('Choose one repair per command');
  }
  const driver = value('driver');
  const defaultAgentRaw = value('default-agent');
  const modelRaw = value('model');
  const agents = value('agents')?.split(',').map(name => name.trim());
  if (agents?.includes('') || (agents && new Set(agents).size !== agents.length)) throw new Error('Specify distinct agent names');
  const amendVersion = value('amend-version') === undefined ? undefined : Number(value('amend-version'));
  if (amendVersion !== undefined && (!Number.isSafeInteger(amendVersion) || amendVersion < 0)) throw new Error('Invalid amendment version');
  const limit = Number(value('limit') ?? 100);
  const offset = Number(value('offset') ?? 0);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500 || !Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid board page');
  const stallSecondsRaw = value('stall-seconds');
  const stallSeconds = stallSecondsRaw === undefined ? undefined : Number(stallSecondsRaw);
  if (stallSeconds !== undefined && (!Number.isFinite(stallSeconds) || stallSeconds <= 0)) {
    throw new Error('Invalid --stall-seconds');
  }
  if (['reset','mcp','mcp-host','init','board','trust','tui'].includes(command) && positionals.length) throw new Error(`Unexpected argument to ${command}`);
  return {
    dbPath: value('db') ?? process.env.SWARM_DB_PATH,
    repoRoot: value('repo') ?? process.env.SWARM_REPO_ROOT,
    runId: value('run') ?? process.env.SWARM_RUN_ID,
    agentId: value('agent') ?? (command === 'mcp' ? process.env.SWARM_AGENT_ID : undefined),
    defaultAgent: command === 'init' && defaultAgentRaw ? parseDefaultAgentFlag(defaultAgentRaw) : undefined,
    defaultAgentTarget: command === 'model' && defaultAgentRaw ? defaultAgentRaw.trim() : undefined,
    model: modelRaw !== undefined ? parseModelFlagValue(modelRaw) : undefined,
    attach:value('attach'), configPath: value('config'), driver: driver ? parseDriverMode(driver) : undefined, agents,
    swarm: !!values.swarm, global: !!values.global, keepWorktrees: !!values['keep-worktrees'], dryRun: !!values['dry-run'],
    plain: !!values.plain, patch: !!values.patch, commit: !!values.commit, message: value('message'),
    deleteBranches: !!values['delete-branches'], yes: !!values.yes, releaseClaims: !!values['release-claims'],
    restart:value('restart'), question:value('question'), answer:answer as CommonFlags['answer'],
    stallSeconds, json: !!values.json, force: !!values.force,
    help: !!values.help, positionals, limit, offset, amendVersion,
  };
}

function printHelp(): void {
  process.stdout.write(`swarm v${VERSION} — Multi-Agent Coding CLI (Phase 4: Merge Gates & Verification)

Usage:
  swarm                         Launch the Ink TUI dashboard (in interactive TTY)
  swarm [run] <query>            Route task via triage (solo by default in manual mode)
  swarm /swarm <query>           Start the team
  swarm <command> [options]

Commands:
  run <prompt...>   Route via triage or --swarm/--agents (use --plain for line REPL)
  tui               Launch the interactive Ink TUI dashboard explicitly
  diff [runId]      Show unified cross-agent diff & merge readiness for a run
  verify [runId]    Run swarm.yaml verify.commands inside a run's worktrees
  merge [runId]     Pre-check & merge verified worktree diffs into the active branch
  doctor            Diagnose runs/stalls/loops & stop stuck processes (status | stop | fix)
  worktrees         Manage swarm git worktrees (list | cleanup <runId>)
  integrate         Install Claude Code (.mcp.json + /swarm) & Antigravity plugin
                    Usage: swarm integrate [claude|agy|all] [--global] [--dry-run] [--force]
  mcp               Start the worker stdio MCP Blackboard server for agent CLIs
  mcp-host          Start the Host/Orchestrator stdio MCP server for Claude Code / AGY
  trust             Trust reviewed launcher settings from swarm.yaml
  init              Create swarm.yaml after prompting for default agent & model
  model             Inspect or update agent models and default_agent in swarm.yaml
  board             Display active file claims, learnings, reviews, and escalations
  resolve           Resolve an open user escalation: swarm resolve <id> <answer...>
  recover <id>      Release one abandoned claim
  reset             Clear blackboard state for a run

Run Options:
  --swarm             Explicitly start all configured agents
  --plain             Use line-by-line REPL instead of Ink TUI when no prompt is given
  --config <path>     Path to swarm.yaml (default: ./swarm.yaml)
  --attach <agent>    Send terminal input directly to one selected PTY session
  --agents <a,b>      Comma-separated subset of configured agents
  --driver <mode>     Override driver mode: auto | acp | pty
  --keep-worktrees    Keep temporary agent worktrees after run completes
  --dry-run           Print planned worktrees, drivers, and MCP configs without running
  --patch             Include full patch text in "swarm diff"
  --commit            Commit merged changes in "swarm merge"
  --message <msg>     Commit message for "swarm merge --commit"
  --delete-branches   Delete swarm/* branches during "worktrees cleanup" / "merge"
  --yes               Confirm non-interactive "doctor stop|fix" or "merge"
  --restart <agent>   Confirm a restart of this stalled team agent with doctor fix --yes
  --question <token>  Identify the pending question from doctor fix --dry-run
  --answer allow|deny Answer only that question with doctor fix --yes
  --release-claims    Release stopped agent file claims during "doctor stop"
  --stall-seconds <n> Idle threshold for live watchdog / "doctor status" (default: 60)

Common Options:
  --offset / --limit  Review and escalation pagination for board
  --db <path>         Path to SQLite blackboard DB (default: .swarm/blackboard.db)
  --run <id>          Run identifier namespace (default: "default" or generated for "run")
  --agent <id>        Solo agent choice or MCP session identity
  --default-agent <name> Default agent for "swarm init" (claude|gemini|codex|agy) or "swarm model"
  --model <name>      Model override for "swarm init" or solo "swarm run" (use "default" to clear)
  --json              Output JSON (for "board", "run", "diff", "verify", "merge", "worktrees", "model")
  --force, -f         Overwrite existing swarm.yaml / bypass merge block / force stop
  -h, --help          Show help
  -v, --version       Show version

Roadmap:
  Phase 1 (done):   SQLite MCP Blackboard & CLI tools
  Phase 2 (done):   Git worktree manager (copy_to_worktree) & ACP/PTY runner
  Phase 3 (done):   Ink TUI dashboard, approval inbox, live watchdog & auto-triage
  Phase 4 (done):   Merge gates, automated test runners & multi-model checkpoint syncs
`);
}

function formatBoard(snapshot: BoardSnapshot): string {
  const lines: string[] = [];
  lines.push(`=== Swarm Blackboard (run: ${snapshot.runId}) ===`);

  lines.push('');
  lines.push(`Active File Claims (${snapshot.claims.length}):`);
  if (snapshot.claims.length === 0) {
    lines.push('  (none)');
  } else {
    for (const claim of snapshot.claims) {
      const reason = claim.reason ? ` — ${claim.reason}` : '';
      lines.push(`  #${claim.id} [${claim.agentId}] ${claim.path}${reason}`);
    }
  }

  lines.push('');
  lines.push(`Learnings (${snapshot.learnings.length}):`);
  if (snapshot.learnings.length === 0) {
    lines.push('  (none)');
  } else {
    for (const item of snapshot.learnings) {
      const files = item.files.length > 0 ? ` (${item.files.join(', ')})` : '';
      lines.push(`  #${item.id} [${item.agentId}/${item.category}] ${item.note}${files}`);
    }
  }

  lines.push('');
  lines.push(`Reviews (${snapshot.reviews.length} of ${snapshot.totals.reviews}):`);
  if (snapshot.reviews.length === 0) {
    lines.push('  (none)');
  } else {
    for (const rev of snapshot.reviews) {
      const fb = rev.feedback ? ` — ${rev.feedback}` : '';
      lines.push(
        `  #${rev.id} [${rev.status}] ${rev.branch}: ${rev.requesterAgent} -> ${rev.targetAgent} (round ${rev.round}/${rev.maxRounds})${fb}`,
      );
    }
  }

  lines.push('');
  lines.push(`Escalations (${snapshot.escalations.length} of ${snapshot.totals.escalations}):`);
  if (snapshot.escalations.length === 0) {
    lines.push('  (none)');
  } else {
    for (const esc of snapshot.escalations) {
      const answer = esc.answer ? ` | Answer: ${esc.answer}` : '';
      lines.push(`  #${esc.id} [${esc.status}] (${esc.agentId}) ${esc.question}${answer}`);
    }
  }

  for (const entry of snapshot.amendments) {
    lines.push(`Prior ${entry.kind} #${entry.recordId} v${entry.version}: [${entry.status}] ${entry.text}`);
  }
  return lines.join('\n') + '\n';
}

function formatRunPlan(plan: SwarmRunPlan): string {
  const lines: string[] = [];
  lines.push(`=== Swarm Dry Run Plan (${plan.runId}) ===`);
  lines.push(`Repo Root:    ${plan.repoRoot}`);
  lines.push(`Blackboard:   ${plan.dbPath}`);
  lines.push(`Base Branch:  ${plan.baseBranch}`);
  lines.push(`WIP Strategy: ${plan.wipStrategy}`);
  lines.push(`Prompt:       ${plan.prompt}`);
  lines.push('');
  lines.push(`Planned Agents (${plan.agents.length}):`);
  for (const agent of plan.agents) {
    lines.push(`  - ${agent.agentName} (${agent.cli}, ${agent.permissions}, driver=${agent.driverKind}, stage=${agent.stage})`);
    lines.push(`      argv:       ${JSON.stringify([agent.executable, ...agent.args])}`);
    lines.push(`      role:       ${agent.role}`);
    lines.push(`      branch:     ${agent.branch}`);
    lines.push(`      worktree:   ${agent.worktreePath}`);
    lines.push(`      mcpConfig:  ${agent.mcpConfigPath}`);
  }
  return lines.join('\n') + '\n';
}

function formatRunResult(result: SwarmRunResult): string {
  const lines: string[] = [];
  lines.push(`=== Swarm Run Complete (${result.runId}) ===`);
  lines.push(`Blackboard:        ${result.dbPath}`);
  lines.push(`Worktrees Cleaned: ${result.worktreesCleaned ? 'yes' : 'no'}`);
  lines.push('');
  lines.push(`Agent Results (${result.agents.length}):`);
  for (const agent of result.agents) {
    const status = agent.error
      ? `error: ${agent.error}`
      : `exit ${agent.exit.code ?? 'null'}`;
    lines.push(
      `  - ${agent.agentName} [${agent.driverKind}] (${status}, branch=${agent.worktree.branch})`,
    );
    if (agent.diff.changedFiles.length > 0) {
      lines.push(`      changedFiles: ${agent.diff.changedFiles.join(', ')}`);
    } else {
      lines.push('      changedFiles: (none)');
    }
  }
  lines.push('');
  lines.push(formatBoard(result.board).trimEnd());
  return lines.join('\n') + '\n';
}

async function confirmDoctorAction(
  question: string,
  action: string,
  flags: CommonFlags,
): Promise<boolean> {
  if (flags.yes) {
    return true;
  }
  if (process.stdin.isTTY && !flags.json) {
    const rl = questionInterface({ input: process.stdin, output: process.stderr });
    try {
      const answer = await rl.question(`${question} [y/N] `);
      return /^y(es)?$/i.test(answer.trim());
    } finally {
      rl.close();
    }
  }
  throw new Error(`Pass --yes to confirm non-interactive ${action}`);
}

function formatDoctorStatus(report: DoctorStatusReport): string {
  const lines: string[] = [];
  lines.push(`=== Swarm Doctor (${report.healthy ? 'HEALTHY' : 'ISSUES DETECTED'}) ===`);
  lines.push(`Repo Root: ${report.repoRoot}`);
  lines.push(`Database:  ${report.dbPath}`);

  lines.push('');
  lines.push('Environment:');
  for (const check of report.environment) {
    lines.push(`  [${check.ok ? 'OK' : 'FAIL'}] ${check.name}: ${check.detail}`);
  }

  lines.push('');
  if (report.targetRun) {
    lines.push(
      `Target Run: ${report.targetRun.runId} (status=${report.targetRun.terminationReason}, started=${report.targetRun.startedAt})`,
    );
    lines.push(`Prompt:     ${report.targetRun.prompt}`);
  } else {
    lines.push('Target Run: (none recorded)');
  }

  lines.push('');
  lines.push(`Tracked Processes (${report.processes.length}):`);
  if (report.processes.length === 0) {
    lines.push('  (none)');
  } else {
    for (const item of report.processes) {
      const proc = item.process;
      const aliveLabel = item.os.alive
        ? item.identityMatches
          ? 'ALIVE'
          : 'ALIVE(PID_MISMATCH)'
        : 'dead';
      lines.push(
        `  - #${proc.id} ${proc.agentId} [${proc.driver}] pid=${proc.pid} status=${proc.status} os=${aliveLabel} events=${proc.eventCount} tools=${proc.toolCallCount} bytes=${proc.outputBytes}`,
      );
      lines.push(`      log: ${proc.logPath}`);
    }
  }

  lines.push('');
  lines.push(`Anomalies (${report.anomalies.length}):`);
  if (report.anomalies.length === 0) {
    lines.push('  (none)');
  } else {
    for (const anomaly of report.anomalies) {
      lines.push(`  [${anomaly.severity.toUpperCase()}] ${anomaly.kind}: ${anomaly.summary}`);
      if (anomaly.detail) {
        lines.push(`      detail: ${anomaly.detail}`);
      }
      if (anomaly.suggestedAction) {
        lines.push(`      action: ${anomaly.suggestedAction}`);
      }
    }
  }

  return lines.join('\n') + '\n';
}

function formatDoctorStop(results: StopTargetResult[]): string {
  const lines: string[] = [];
  for (const item of results) {
    lines.push(`[${item.action}] ${item.agentId} (pid=${item.pid}): ${item.detail}`);
    if (item.releasedClaims.length > 0) {
      lines.push(`  releasedClaims: ${item.releasedClaims.join(', ')}`);
    }
  }
  return lines.join('\n') + '\n';
}

function formatDoctorFix(result: FixRunResult): string {
  const lines: string[] = [];
  lines.push(`=== Swarm Doctor Fix (${result.dryRun ? 'DRY RUN' : 'APPLIED'}) ===`);
  lines.push(`Run:               ${result.runId ?? '(none)'}`);
  lines.push(`Marked Crashed:    ${result.markedCrashedProcessIds.length} process(es)`);
  lines.push(`Run Marked Crash:  ${result.markedCrashedRun ? 'yes' : 'no'}`);
  lines.push(
    `Released Claims:   ${result.releasedClaimPaths.length > 0 ? result.releasedClaimPaths.join(', ') : '(none)'}`,
  );
  lines.push(`Pruned Worktrees:  ${result.prunedWorktrees ? 'yes' : 'no'}`);
  for (const note of result.notes) {
    lines.push(stripVTControlCharacters(`Note: ${note}`).replace(/[\x00-\x1f\x7f-\x9f]/g,' '));
  }
  return lines.join('\n') + '\n';
}

function withBlackboard<T>(
  flags: CommonFlags,
  fn: (blackboard: BlackboardService) => T,
): T {
  const dbPath = resolveDbPath(flags.dbPath);
  if (dbPath !== ':memory:' && !existsSync(dbPath)) throw new Error(`No blackboard at ${dbPath}`);
  const db = openBlackboardDb(dbPath);
  const blackboard = new BlackboardService(db, flags.runId ?? worktreeSession().runId ?? 'default');
  try {
    return fn(blackboard);
  } finally {
    blackboard.close();
  }
}

async function runTeam(prompt: string, config: SwarmConfig, flags: CommonFlags): Promise<void> {
  const runner = new SwarmRunner({
    repoRoot: checkoutRoot(),
    config,
    dbPath: flags.dbPath,
    runId: flags.runId,
  });

  if (flags.dryRun || flags.attach) {
    const plan = runner.planRun({
      prompt,
      agentNames: flags.agents,
      driverOverride: flags.driver,
      attach: flags.attach,
    });
    if (flags.dryRun && flags.json) {
      process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
    } else if (flags.dryRun) {
      process.stdout.write(formatRunPlan(plan));
    }
    if (flags.dryRun) return;
    if (!process.stdin.isTTY || flags.json) throw new Error('--attach requires an interactive terminal');
  }

  checkLaunchTrust(runner.repoRoot, config, flags.agents ?? Object.keys(config.agents), true);
  const controller = new AbortController();
  const cancel = (reason: 'sigint' | 'sigterm' = 'sigint') => controller.abort(reason);
  const onSigint = () => cancel('sigint');
  const onSigterm = () => cancel('sigterm');
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);
  let permissions = Promise.resolve();
  let answering = false;
  let detach: (() => void) | undefined;
  try {
    const result = await runner.run({
      signal: controller.signal,
      prompt,
      agentNames: flags.agents,
      driverOverride: flags.driver,
      keepWorktrees: flags.keepWorktrees,
      attach: flags.attach,
      onSession: (name, session) => {
        if (flags.attach !== name) return;
        const wasRaw = process.stdin.isRaw;
        const decoder = new StringDecoder('utf8');
        const forward = (chunk: Buffer | string) => {
          const input = typeof chunk === 'string' ? chunk : decoder.write(chunk);
          if (input.includes('\x03')) cancel();
          else void session.sendInput(input).catch(cancel);
        };
        process.stderr.write(`Attached to ${name}. Ctrl-C cancels the run.\n`);
        process.stdin.setRawMode(true);
        process.stdin.on('data',forward);
        detach = () => {
          process.stdin.off('data',forward);
          process.stdin.setRawMode(Boolean(wasRaw));
          process.stdin.pause();
          detach = undefined;
        };
        void session.waitForExit().then(() => detach?.());
      },
      onEvent: (event, session) => {
        if (event.type === 'permission_prompt') {
          permissions = permissions.then(async () => {
            if (controller.signal.aborted || session.status !== 'waiting_permission') return;
            if (!process.stdin.isTTY || flags.json || flags.attach) return;
            let allow = false;
            if (process.stdin.isTTY && !flags.json && !flags.attach) {
              const rl = questionInterface({input: process.stdin, output: process.stderr});
              rl.once('SIGINT', cancel);
              answering = true;
              try {
                const question = stripVTControlCharacters(`[${event.agentName}] ${event.prompt}`).replace(/[\x00-\x1f\x7f-\x9f]/g,' ');
                const done = new AbortController();
                const off = session.onEvent(e => {
                  if (e.type === 'exit' || (e.type === 'permission_resolved' && e.requestId === event.requestId) ||
                      (e.type === 'status' && e.status !== 'waiting_permission')) done.abort();
                });
                let answer: string;
                try {
                  answer = await rl.question(`${question} [y/N] `, {signal: AbortSignal.any([controller.signal,done.signal])});
                } catch (error) { if (done.signal.aborted) return; throw error; }
                finally { off(); }
                allow = /^y(es)?$/i.test(answer.trim());
              } finally { answering = false; rl.close(); }
            }
            await session.respondPermission(event.requestId, allow);
          }).catch(error => { if (!controller.signal.aborted) console.error(error.message); });
          return;
        }
        if (flags.json || answering || (detach && event.agentName !== flags.attach)) return;
        if (flags.attach === event.agentName && event.type === 'output') {
          process.stderr.write(event.text);
          return;
        }
        if (event.type === 'status') {
          process.stderr.write(`[${event.agentName}] status: ${event.status}\n`);
        } else if (event.type === 'output' && event.text.trim().length > 0) {
          process.stderr.write(`[${event.agentName}] ${event.text.trimEnd()}\n`);
        }
      },
    });

    if (flags.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(formatRunResult(result));
    }

    if (result.agents.some((agent) => agent.error || agent.exit.code !== 0)) {
      process.exitCode = 1;
    }
  } finally {
    detach?.();
    controller.abort();
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
  }
}

async function runDoctor(flags: CommonFlags): Promise<void> {
  const subcommand = flags.positionals[0] ?? 'status';
  const doctor = new SwarmDoctor({
    repoRoot: repositoryRoot(),
    dbPath: resolveDbPath(flags.dbPath),
    configPath: flags.configPath,
    stallThresholdMs: flags.stallSeconds !== undefined ? flags.stallSeconds * 1000 : undefined,
  });

  if (subcommand === 'status') {
    if (flags.positionals.length > 1) {
      throw new Error('Unexpected argument to doctor status');
    }
    const report = await doctor.status({ runId: flags.runId });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(formatDoctorStatus(report));
    }
    if (report.anomalies.some((item) => item.severity === 'critical')) {
      process.exitCode = 1;
    }
    return;
  }

  if (subcommand === 'stop') {
    const target = flags.positionals[1];
    if (!target || flags.positionals.length !== 2) {
      process.stderr.write(
        'Usage: swarm doctor stop <agent|pid|all> [--run <id>] [--force] [--release-claims] [--yes]\n',
      );
      process.exitCode = 1;
      return;
    }
    const confirmed = await confirmDoctorAction(
      `Stop tracked process(es) matching "${target}"?`,
      'stop',
      flags,
    );
    if (!confirmed) {
      process.stderr.write('Aborted.\n');
      process.exitCode = 1;
      return;
    }
    const results = await doctor.stop({
      target,
      runId: flags.runId,
      force: flags.force,
      releaseClaims: flags.releaseClaims,
    });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
    } else {
      process.stdout.write(formatDoctorStop(results));
    }
    if (results.some((item) => item.action === 'refused_identity_mismatch')) {
      process.exitCode = 1;
    }
    return;
  }

  if (subcommand === 'fix') {
    if (flags.positionals.length > 1) {
      throw new Error('Unexpected argument to doctor fix');
    }
    if (!flags.dryRun) {
      const confirmed = await confirmDoctorAction(
        flags.restart ? `Restart the stalled agent ${flags.restart} in its existing worktree?` : flags.answer ? `Send ${flags.answer} for question ${flags.question}?` : 'Inspect this run and repair verified stale claims?',
        'fix',
        flags,
      );
      if (!confirmed) {
        process.stderr.write('Aborted.\n');
        process.exitCode = 1;
        return;
      }
    }
    const fixed = await doctor.fix({
      runId: flags.runId,
      dryRun: flags.dryRun, restart: flags.restart, answer: flags.answer, questionToken: flags.question,
      decide: process.stdin.isTTY && !flags.json ? async issue => {
        const rl = questionInterface({input:process.stdin,output:process.stderr});
        const detail = stripVTControlCharacters(`[${issue.agent}] ${issue.detail}`).replace(/[\x00-\x1f\x7f-\x9f]/g,' ');
        try {
          if (issue.kind === 'approval') {
            const reply = (await rl.question(`${detail} [allow/deny/skip] `)).trim().toLowerCase();
            return reply === 'allow' || reply === 'deny' ? reply : undefined;
          }
          return /^y(es)?$/i.test((await rl.question(`${detail}. Restart this agent in place? [y/N] `)).trim()) ? 'restart' : undefined;
        } finally { rl.close(); }
      } : undefined,
    });
    if ((flags.restart || flags.answer) && !flags.dryRun &&
        !fixed.repairs.some(repair => ['applied','activity','completed'].includes(repair.outcome))) process.exitCode = 1;
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(fixed, null, 2)}\n`);
    } else {
      process.stdout.write(formatDoctorFix(fixed));
    }
    return;
  }

  process.stderr.write(
    `Unknown doctor subcommand: ${subcommand}. Expected "status", "stop", or "fix".\n`,
  );
  process.exitCode = 1;
  return;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === '--help' || argv[0] === '-h') { printHelp(); return; }
  if (argv[0] === '--version' || argv[0] === '-v') { console.log(VERSION); return; }
  const commands = ['run','tui','diff','verify','merge','doctor','trust','worktrees','integrate','mcp','mcp-host','init','model','board','resolve','reset','recover'];
  const command = commands.includes(argv[0]) ? argv.shift()! : 'run';
  const flags = parseFlags(command, argv);
  if (flags.help) { printHelp(); return; }
  switch (command) {
    case 'trust': {
      const path = flags.configPath ?? (existsSync('swarm.yaml') ? 'swarm.yaml' : resolve(repositoryRoot(), 'swarm.yaml'));
      trustLaunchers(checkoutRoot(), loadSwarmConfig(path));
      console.log('Saved launcher settings for this checkout.');
      return;
    }
    case 'tui': {
      if (!process.stdin.isTTY) {
        throw new Error('swarm tui requires an interactive terminal (TTY)');
      }
      const config = await loadOrInitConfig(flags);
      if (!config) return;
      await launchTui({
        repoRoot: checkoutRoot(),
        config,
        configPath: configPathFor(flags),
        dbPath: flags.dbPath,
        runId: flags.runId,
        driverOverride: flags.driver,
        keepWorktrees: flags.keepWorktrees,
        stallThresholdMs: flags.stallSeconds !== undefined ? flags.stallSeconds * 1000 : undefined,
      });
      return;
    }
    case 'run': {
      const initialConfig = await loadOrInitConfig(flags);
      if (!initialConfig) return;
      let config: SwarmConfig = initialConfig;
      let history = '';
      let lastTask = '';
      const dispatch = async (query: string) => {
        if (/^\/doctor(?:\s|$)/.test(query.trim())) {
          const doctorFlags = parseFlags('doctor', query.trim().split(/\s+/).slice(1));
          await runDoctor({...doctorFlags, dryRun: flags.dryRun || doctorFlags.dryRun,
            json: flags.json || doctorFlags.json, runId:doctorFlags.runId ?? flags.runId, dbPath:doctorFlags.dbPath ?? flags.dbPath});
          return;
        }
        if (/^\/model(?:\s|$)/i.test(query.trim())) {
          const args = query.trim().split(/\s+/).slice(1);
          if (args.length === 0) {
            const discovered = await discoverModelsForAgents(config);
            process.stdout.write(formatModelSummary(config, discovered));
            return;
          }
          if (args.length === 1 && Object.prototype.hasOwnProperty.call(config.agents, args[0]!) && !isClearModelKeyword(args[0]!)) {
            const discovered = await discoverModelsForAgents(config, args[0]!);
            process.stdout.write(formatModelSummary(config, discovered, args[0]!));
            return;
          }
          if (args.length <= 2) {
            if (args.length === 1) {
              const qualified = parseQualifiedModelInput(args[0]!);
              if (qualified.cli) {
                const target = resolveTargetForCliModel(config, qualified.cli);
                const updated = updateSwarmConfigFile(configPathFor(flags), {
                  agent: target.agentName,
                  ...(target.updateCli ? { cli: qualified.cli } : {}),
                  model: qualified.model,
                  defaultAgent: target.agentName,
                });
                config = updated.config;
                process.stdout.write(`Active default model: ${config.agents[target.agentName]?.model ?? 'CLI default'} [${config.agents[target.agentName]?.cli ?? qualified.cli}] (saved to ${updated.configPath})\n`);
                return;
              }
            }
            const agent = args.length === 2 ? args[0] : undefined;
            const model = args.length === 2 ? args[1] : args[0];
            const updated = updateSwarmConfigFile(configPathFor(flags), { agent, model });
            config = updated.config;
            const resolved = updated.resolvedAgent ?? resolveConfiguredAgentName(config);
            process.stdout.write(`Set model for ${resolved} to ${config.agents[resolved]?.model ?? 'CLI default'} (saved to ${updated.configPath})\n`);
            return;
          }
          throw new Error('Usage: /model [agent] [model|default]');
        }
        if (flags.agentId && (flags.swarm || flags.agents)) throw new Error('Choose either --agent or a team');
        const decision = triageTask({
          query,
          config,
          explicitSwarmFlag: flags.swarm,
          explicitAgents: flags.agents,
          explicitSoloAgent: flags.agentId,
          lastTask,
        });
        const prompt = decision.prompt;
        if (!prompt) throw new Error('Provide a task for the selected agent(s)');
        lastTask = prompt;
        if (decision.route === 'solo') {
          if (flags.driver || flags.keepWorktrees || flags.attach) throw new Error('--attach, --driver and --keep-worktrees apply to swarm worktrees');
          const qualifiedSolo = flags.model !== undefined ? parseQualifiedModelInput(flags.model) : undefined;
          const baseAgent = soloAgent(config, flags.agentId ?? qualifiedSolo?.cli);
          const effectiveModel = qualifiedSolo ? (qualifiedSolo.model ?? undefined) : baseAgent.model;
          const agent = { ...baseAgent, model: effectiveModel };
          if (flags.dryRun) {
            const plan = {mode: 'solo', agent: agent.name, cli: agent.cli, model: agent.model ?? null, executable: executablePath(agent.cli, checkoutRoot()), args: soloArgs(agent, prompt, history), cwd: process.cwd(), prompt, triage: decision};
            console.log(flags.json ? JSON.stringify(plan) : `Solo: ${agent.name} in ${plan.cwd} ${JSON.stringify([plan.executable, ...plan.args])}\nTriage: ${decision.reason}`);
            return;
          }
          checkLaunchTrust(checkoutRoot(), config, [agent.name]);
          const result = await runSolo(agent, prompt, history, flags.json, checkoutRoot());
          if (flags.json) console.log(JSON.stringify({mode: 'solo', agent: agent.name, model: agent.model ?? null, ...result}));
          if (result.code) process.exitCode = result.code;
          else history = (history + `\nUser: ${prompt}\nAssistant: ${result.output}\n`).slice(-24000);
          return;
        }
        const teamFlags = flags.agents ? flags : { ...flags, agents: decision.suggestedAgents };
        await runTeam(prompt, config, teamFlags);
      };
      const query = flags.positionals.join(' ').trim();
      if (query) { await dispatch(query); return; }
      if (process.stdin.isTTY && !flags.plain && !flags.json && !flags.dryRun) {
        await launchTui({
          repoRoot: checkoutRoot(),
          config,
          configPath: configPathFor(flags),
          dbPath: flags.dbPath,
          runId: flags.runId,
          driverOverride: flags.driver,
          keepWorktrees: flags.keepWorktrees,
          stallThresholdMs: flags.stallSeconds !== undefined ? flags.stallSeconds * 1000 : undefined,
        });
        return;
      }
      if (process.stdin.isTTY) {
        while (true) {
          const rl = questionInterface({input: process.stdin, output: process.stdout});
          const end = new AbortController();
          rl.once('close', () => end.abort());
          rl.once('SIGINT', () => end.abort());
          let line: string;
          try { line = (await rl.question('swarm> ', {signal:end.signal})).trim(); }
          catch (error) { if (end.signal.aborted) return; throw error; }
          finally { rl.close(); }
          if (line === '/exit' || line === '/quit') return;
          if (!line) continue;
          try { await dispatch(line); } catch (error) { console.error(error instanceof Error ? error.message : String(error)); }
        }
      }
      const lines = createInterface({input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY});
      try {
        for await (const line of lines) {
          if (line.trim() === '/exit' || line.trim() === '/quit') break;
          if (line.trim()) {
            try { await dispatch(line.trim()); }
            catch (error) {
              console.error(error instanceof Error ? error.message : String(error));
              process.exitCode = 1;
            }
          }
        }
      } finally { lines.close(); }
      return;
    }

    case 'diff': {
      const repoRoot = checkoutRoot();
      const {runId, gate} = loadRunGate(flags, 'Specify a runId (swarm diff <runId>) or run inside a swarm checkout.');
      const summary = await buildUnifiedDiff({ repoRoot, runId, gate });
      if (flags.json) {
        process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
      } else {
        process.stdout.write(formatUnifiedDiffReport(summary, { includePatch: flags.patch }));
      }
      return;
    }

    case 'verify': {
      const repoRoot = checkoutRoot();
      const config = loadSwarmConfig(configPathFor(flags));
      if (config.verify.commands.length === 0) {
        throw new Error('No verify.commands configured in swarm.yaml');
      }
      checkLaunchTrust(repoRoot, config, Object.keys(config.agents), true);
      const dbPath = resolveDbPath(flags.dbPath);
      let targetRunId: string | undefined = flags.positionals[0] ?? flags.runId ?? worktreeSession().runId;
      if (!targetRunId && existsSync(dbPath)) {
        const db = openBlackboardDb(dbPath);
        try {
          targetRunId = new ProcessRegistry(db).getLatestRun()?.runId;
        } finally {
          db.close();
        }
      }
      if (!targetRunId) {
        throw new Error('Specify a runId (swarm verify <runId>) to verify its worktrees.');
      }
      const runId = targetRunId;
      // Hold the run lock: never verify worktrees an active run is still editing.
      const results = await new GitWorktreeManager({ repoRoot }).withRunLock(runId, async () => {
        const summary = await buildUnifiedDiff({ repoRoot, runId });
        const verified: Array<WorktreeVerificationResult & {revision: string; branch: string}> = [];
        for (const agent of summary.agents) {
          if (!existsSync(agent.worktreePath) || agent.patch.length === 0) {
            continue;
          }
          const verification = await runWorktreeVerification({
            agentName: agent.agentName,
            worktreePath: agent.worktreePath,
            repoRoot,
            commands: config.verify.commands,
            timeoutMs: config.verify.timeout_ms,
            passEnv: config.verify.env,
          });
          // Pin the result to the tree as it stands after verification ran.
          const after = await new GitWorktreeManager({ repoRoot }).getWorktreeDiff(agent.worktreePath);
          verified.push({...verification, revision: patchRevision(after.patch, after.patchEncoding), branch: agent.branch});
        }
        return verified;
      });
      if (dbPath !== ':memory:') {
        const db = openBlackboardDb(dbPath);
        try {
          const registry = new ProcessRegistry(db);
          for (const item of results) {
            registry.recordVerification({
              runId, agentId: item.agentName, branch: item.branch,
              passed: item.passed, summary: item.summary, verifiedSha256: item.revision,
            });
          }
        } finally {
          db.close();
        }
      }
      if (flags.json) {
        process.stdout.write(`${JSON.stringify({ runId, results }, null, 2)}\n`);
      } else {
        for (const item of results) {
          process.stdout.write(`[${item.passed ? 'PASS' : 'FAIL'}] ${item.agentName}: ${item.summary}\n`);
        }
      }
      if (results.length === 0 || results.some((item) => !item.passed)) {
        process.exitCode = 1;
      }
      return;
    }

    case 'merge': {
      const repoRoot = checkoutRoot();
      const {runId: targetRunId, gate} = loadRunGate(flags, 'Specify a runId (swarm merge <runId>) to merge.');
      const summary = await buildUnifiedDiff({ repoRoot, runId: targetRunId, gate });
      if (summary.warnings.length > 0 && !flags.json) {
        process.stderr.write(`Warnings (inspect with \`swarm diff ${targetRunId} --patch\`):\n${summary.warnings.map((w) => `  - ${w}`).join('\n')}\n`);
      }
      if (!flags.dryRun) {
        const confirmed = await confirmDoctorAction(
          `Merge eligible diffs from run "${targetRunId}" into ${repoRoot}?`,
          'merge',
          flags,
        );
        if (!confirmed) {
          process.stderr.write('Aborted.\n');
          process.exitCode = 1;
          return;
        }
      }
      const result = await applyMergeGate({
        repoRoot,
        runId: targetRunId,
        summary,
        dryRun: flags.dryRun,
        force: flags.force,
        commit: flags.commit,
        commitMessage: flags.message,
        cleanupWorktrees: !flags.keepWorktrees,
        deleteBranches: flags.deleteBranches,
      });
      if (flags.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else if (result.blocked) {
        process.stderr.write(`Merge blocked:\n${result.blockReasons.map((r) => `  - ${r}`).join('\n')}\n`);
      } else {
        process.stdout.write(
          `${result.dryRun ? 'Merge check passed (dry run)' : 'Merged'}: agents=[${result.mergedAgents.join(', ')}] files=[${result.appliedFiles.join(', ')}]${result.commitSha ? ` commit=${result.commitSha.slice(0, 8)}` : ''}\n`,
        );
      }
      if (result.blocked) {
        process.exitCode = 1;
      }
      return;
    }

    case 'doctor': return runDoctor(flags);

    case 'worktrees': {
      const subcommand = flags.positionals[0] ?? 'list';
      const manager = new GitWorktreeManager({ repoRoot: checkoutRoot() });

      if (subcommand === 'list') {
        if (flags.positionals.length > 1 || flags.deleteBranches) throw new Error('Unexpected worktrees list argument');
        const worktrees = await manager.listWorktrees();
        if (flags.json) {
          process.stdout.write(`${JSON.stringify(worktrees, null, 2)}\n`);
        } else if (worktrees.length === 0) {
          process.stdout.write('No git worktrees found.\n');
        } else {
          for (const wt of worktrees) {
            process.stdout.write(
              `${wt.path}  [${wt.branch ?? 'detached'}]  (${wt.head.slice(0, 8)})\n`,
            );
          }
        }
        return;
      }

      if (subcommand === 'cleanup') {
        const targetRunId = flags.positionals[1];
        if (!targetRunId || flags.positionals.length !== 2) {
          process.stderr.write(
            'Usage: swarm worktrees cleanup <runId> [--delete-branches]\n',
          );
          process.exitCode = 1;
          return;
        }
        const cleaned = await manager.cleanupRun(targetRunId, {
          deleteBranches: flags.deleteBranches,
        });
        if (flags.json) {
          process.stdout.write(`${JSON.stringify(cleaned, null, 2)}\n`);
        } else {
          process.stdout.write(
            `Removed ${cleaned.removedPaths.length}, preserved ${cleaned.keptPaths.length} worktree(s) for run "${targetRunId}".\n`,
          );
        }
        return;
      }

      process.stderr.write(
        `Unknown worktrees subcommand: ${subcommand}. Expected "list" or "cleanup".\n`,
      );
      process.exitCode = 1;
      return;
    }

    case 'mcp': {
      await startStdioMcpServer({
        dbPath: flags.dbPath,
        agentId: flags.agentId,
        runId: flags.runId,
      });
      return;
    }

    case 'mcp-host': {
      await startHostStdioMcpServer({
        repoRoot: flags.repoRoot,
        configPath: flags.configPath,
        dbPath: flags.dbPath,
      });
      return;
    }

    case 'integrate': {
      if (flags.positionals.length > 1) {
        throw new Error('Usage: swarm integrate [claude|agy|all] [--global] [--dry-run] [--force] [--json]');
      }
      const rawTarget = (flags.positionals[0] ?? 'all').toLowerCase();
      if (rawTarget !== 'claude' && rawTarget !== 'agy' && rawTarget !== 'all') {
        throw new Error(`Unknown integration target "${rawTarget}". Expected "claude", "agy", or "all".`);
      }
      const target: IntegrationTarget = rawTarget;
      const result: InstallIntegrationResult = installIntegration({
        target,
        repoRoot: checkoutRoot(),
        scope: flags.global ? 'global' : 'project',
        dryRun: flags.dryRun,
        force: flags.force,
      });
      if (flags.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
      }
      process.stdout.write(
        `=== Swarm Integration (${result.target}, scope=${result.scope}${result.dryRun ? ', DRY RUN' : ''}) ===\n`,
      );
      for (const file of result.files) {
        process.stdout.write(`  [${file.action.toUpperCase()}] ${file.path} — ${file.description}\n`);
      }
      for (const note of result.notes) {
        process.stdout.write(`\nNote:\n${note}\n`);
      }
      return;
    }

    case 'init': {
      const targetPath = resolve(process.cwd(), 'swarm.yaml');
      if (existsSync(targetPath) && !flags.force) {
        process.stderr.write(
          `swarm.yaml already exists at ${targetPath}. Pass --force to overwrite.\n`,
        );
        process.exitCode = 1;
        return;
      }
      const qualifiedModel = flags.model !== undefined ? parseQualifiedModelInput(flags.model) : undefined;
      let defaultAgent: DefaultAgentChoice | undefined = flags.defaultAgent ?? qualifiedModel?.cli;
      let modelChoice: string | undefined = qualifiedModel ? (qualifiedModel.model ?? undefined) : undefined;
      let installedClis = detectInstalledClis();

      if (flags.model === undefined && !flags.defaultAgent && process.stdin.isTTY) {
        const picked = await promptDefaultModelFirst();
        if (!picked) {
          process.stderr.write('Aborted.\n');
          process.exitCode = 1;
          return;
        }
        defaultAgent = picked.cli;
        modelChoice = picked.model;
        installedClis = picked.installedClis;
      } else if (flags.model === undefined && flags.defaultAgent && process.stdin.isTTY) {
        const picked = await promptDefaultModelFirst({ filterCli: flags.defaultAgent });
        if (!picked) {
          process.stderr.write('Aborted.\n');
          process.exitCode = 1;
          return;
        }
        defaultAgent = picked.cli;
        modelChoice = picked.model;
        installedClis = picked.installedClis;
      } else {
        defaultAgent ??= 'claude';
      }

      writeFileSync(
        targetPath,
        renderDefaultSwarmYaml(defaultAgent, {
          model: modelChoice,
          installedClis,
        }),
        'utf8',
      );
      process.stdout.write(
        `Created ${targetPath} (model: ${modelChoice ?? 'CLI default'} via ${defaultAgent}, default_agent: ${defaultAgent})\n`,
      );
      return;
    }

    case 'model': {
      const path = configPathFor(flags);
      const config = loadSwarmConfig(path);
      const pos = flags.positionals;
      if (pos.length > 2) {
        throw new Error('Usage: swarm model [agent] [model|default|cli:model] [--default-agent <agent>]');
      }
      const isInspectSingleAgent =
        pos.length === 1 &&
        !flags.defaultAgentTarget &&
        Object.prototype.hasOwnProperty.call(config.agents, pos[0]!) &&
        !isClearModelKeyword(pos[0]!);
      if ((pos.length === 0 && !flags.defaultAgentTarget) || isInspectSingleAgent) {
        const target = isInspectSingleAgent ? pos[0]! : undefined;
        const discoveredByCli = await discoverModelsForAgents(config, target);
        const unified = target ? undefined : await discoverAllInstalledModels();
        if (flags.json) {
          const resolvedDefault = (() => {
            try {
              return resolveConfiguredAgentName(config);
            } catch {
              return config.default_agent;
            }
          })();
          const agents = Object.entries(config.agents)
            .filter(([name]) => !target || name === target)
            .map(([name, agent]) => {
              const info = discoveredByCli.get(agent.cli);
              return {
                agentName: name,
                cli: agent.cli,
                provider: normalizeProviderName(agent.cli),
                model: agent.model ?? null,
                availableModels: info?.models ?? [],
                modelSource: info?.source ?? 'none',
                ...(info?.error ? { discoveryError: info.error } : {}),
              };
            });
          process.stdout.write(
            `${JSON.stringify({
              configPath: resolve(path),
              defaultAgent: config.default_agent,
              resolvedDefaultAgent: resolvedDefault,
              ...(unified ? { installedClis: unified.installedClis, availableModels: unified.choices } : {}),
              agents,
            }, null, 2)}\n`,
          );
        } else {
          process.stdout.write(formatModelSummary(config, discoveredByCli, target));
        }
        return;
      }

      const qualified = pos.length === 1 && !flags.defaultAgentTarget
        ? parseQualifiedModelInput(pos[0]!)
        : undefined;
      if (qualified?.cli) {
        const target = resolveTargetForCliModel(config, qualified.cli);
        const updated = updateSwarmConfigFile(path, {
          agent: target.agentName,
          ...(target.updateCli ? { cli: qualified.cli } : {}),
          model: qualified.model,
          defaultAgent: target.agentName,
        });
        const activeModel = updated.config.agents[target.agentName]?.model ?? null;
        if (flags.json) {
          process.stdout.write(
            `${JSON.stringify({
              configPath: updated.configPath,
              defaultAgent: updated.config.default_agent,
              resolvedAgent: target.agentName,
              cli: updated.config.agents[target.agentName]?.cli ?? qualified.cli,
              model: activeModel,
            }, null, 2)}\n`,
          );
        } else {
          process.stdout.write(
            `Updated ${updated.configPath}: model -> ${activeModel ?? 'CLI default'} [${updated.config.agents[target.agentName]?.cli ?? qualified.cli}] (default_agent: ${updated.config.default_agent})\n`,
          );
        }
        return;
      }

      const agentTarget = pos.length === 2 ? pos[0] : undefined;
      const modelInput = pos.length === 2 ? pos[1] : pos.length === 1 ? pos[0] : undefined;
      const updated = updateSwarmConfigFile(path, {
        agent: agentTarget,
        model: modelInput,
        defaultAgent: flags.defaultAgentTarget,
      });
      const resolvedAgent = updated.resolvedAgent;
      if (flags.json) {
        process.stdout.write(
          `${JSON.stringify({
            configPath: updated.configPath,
            defaultAgent: updated.config.default_agent,
            resolvedAgent: resolvedAgent ?? null,
            model: resolvedAgent ? (updated.config.agents[resolvedAgent]?.model ?? null) : null,
          }, null, 2)}\n`,
        );
      } else {
        const parts: string[] = [];
        if (resolvedAgent && modelInput !== undefined) {
          parts.push(
            `model for ${resolvedAgent} -> ${updated.config.agents[resolvedAgent]?.model ?? 'CLI default'}`,
          );
        }
        if (flags.defaultAgentTarget !== undefined) {
          parts.push(`default_agent -> ${updated.config.default_agent}`);
        }
        process.stdout.write(`Updated ${updated.configPath}: ${parts.join(', ')}\n`);
      }
      return;
    }

    case 'recover': {
      const id = Number(flags.positionals[0]);
      if (flags.positionals.length !== 1 || !Number.isSafeInteger(id) || id < 1) throw new Error('Usage: swarm recover <claim-id>');
      withBlackboard(flags, bb => bb.recoverClaim(id));
      console.log(`Released claim #${id}`);
      return;
    }
    case 'board': {
      const dbPath = resolveDbPath(flags.dbPath);
      const snapshot = withBlackboard(flags, (bb) => bb.readBoard({offset: flags.offset, limit: flags.limit}));
      if (flags.json) {
        process.stdout.write(`${JSON.stringify({...snapshot, dbPath}, null, 2)}\n`);
      } else {
        process.stdout.write(`Database: ${dbPath}\n` + formatBoard(snapshot));
      }
      return;
    }

    case 'resolve': {
      const [idRaw, ...answerParts] = flags.positionals;
      const escalationId = Number(idRaw);
      const answer = answerParts.join(' ').trim();
      if (!Number.isInteger(escalationId) || escalationId <= 0 || !answer) {
        process.stderr.write('Usage: swarm resolve <escalation_id> <answer...>\n');
        process.exitCode = 1;
        return;
      }
      const resolved = withBlackboard(flags, (bb) =>
        bb.resolveEscalation({ escalationId, answer, amendVersion: flags.amendVersion }),
      );
      process.stdout.write(
        `Resolved escalation #${resolved.id}: ${resolved.answer}\n`,
      );
      return;
    }

    case 'reset': {
      withBlackboard(flags, (bb) => bb.resetRun());
      process.stdout.write(
        `Reset blackboard state for run "${flags.runId ?? worktreeSession().runId ?? 'default'}".\n`,
      );
      return;
    }

    default: {
      process.stderr.write(`Unknown command: ${command}\n\n`);
      printHelp();
      process.exitCode = 1;
    }
  }
}

main().catch((error) => {
  process.stderr.write(
    `[swarm] Error: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exit(1);
});
