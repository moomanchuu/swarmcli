import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { resolveHostMcpBinPath } from '../drivers/mcp-inject.js';

export type IntegrationTarget = 'claude' | 'agy' | 'all';
export type IntegrationScope = 'project' | 'global';

export interface InstallIntegrationOptions {
  target: IntegrationTarget;
  repoRoot: string;
  scope?: IntegrationScope;
  dryRun?: boolean;
  force?: boolean;
  hostMcpBinPath?: string;
  nodeExecPath?: string;
  /** Override base global config directory (useful for isolated tests). */
  globalConfigDir?: string;
}

export interface InstalledFileRecord {
  target: 'claude' | 'agy';
  path: string;
  action: 'created' | 'updated' | 'merged' | 'skipped' | 'planned';
  description: string;
}

export interface InstallIntegrationResult {
  target: IntegrationTarget;
  scope: IntegrationScope;
  dryRun: boolean;
  files: InstalledFileRecord[];
  notes: string[];
}

const CLAUDE_COMMANDS: ReadonlyArray<{ filename: string; content: string }> = [
  {
    filename: 'swarm.md',
    content: `---
description: Launch a collaborative multi-model SwarmCLI run and synthesize its findings & worktrees back into Claude Code
argument-hint: [--last | --models m1,m2] <task prompt>
---

Orchestrate a collaborative multi-model SwarmCLI run for "$ARGUMENTS" (no \`swarm.yaml\` or \`default_agent\` setup required):

1. Check if "$ARGUMENTS" starts with inline shortcuts:
   - \`--last <task>\`: immediately call \`swarm_run\` with \`use_last_roster: true\` and the remaining task prompt.
   - \`--models <m1,m2,...> <task>\`: split the comma-separated model specs and immediately call \`swarm_run\` with \`models: [...]\` and the remaining task prompt.
2. Otherwise, choose which models to plug into this swarm:
   - Call \`swarm_roster_options\` with \`host: "claude"\` (uses the fast disk cache of installed CLIs + your last-used and recent lineups; pass \`refresh: true\` only if you need to re-scan newly installed CLIs).
   - Use \`AskUserQuestion\` to present:
     - First / recommended: \`lastUsed\` (if present) as a 1-click choice alongside ready presets from \`presets\` (external models / all installed CLIs).
     - Or let the user pick individual models from \`availableModels\` via multi-select (external providers such as \`codex\` / \`agy\` / \`gemini\` appear first; \`claude\` models appear marked \`(host)\` so you can include Claude when you want all 3).
   - If the task prompt itself is empty after selecting models, ask what the swarm should work on.
3. Launch the collaborative swarm by calling \`swarm_run\` with the chosen \`models\` array (or \`use_last_roster: true\`) and task prompt. Each plugged-in model gets an isolated Git worktree and coordinates on the shared Swarm Blackboard (file claims, learnings, reviews, escalations). Optionally call \`swarm_plan\` first if the user asks to preview before running.
4. When \`swarm_run\` finishes, inspect the full returned handoff report and report everything clearly back into this Claude Code session:
   - \`handoffSummary\` and each participant's \`cli\`/\`model\`, exit status, \`output\`, and \`changedFiles\` / \`diffStat\`
   - All shared blackboard \`learnings\` (what the models discovered and reasoned through together), \`reviews\`, and any \`openEscalations\`
   - \`unifiedDiff\` readiness (\`readyToMerge\`, \`overlappingFiles\`, \`blockReasons\`).
5. Do NOT run \`swarm_merge\` with \`dry_run: false\` until the user explicitly confirms merging (preview with \`swarm_merge\` \`dry_run: true\` first).
`,
  },
  {
    filename: 'swarm-diff.md',
    content: `---
description: Inspect unified cross-agent diffs and verification readiness for a SwarmCLI run
argument-hint: [runId]
---

Inspect the latest (or specified: "$ARGUMENTS") SwarmCLI run diffs:

1. Call \`swarm_diff\` (pass \`run_id\` if provided).
2. Report per-agent changed files, overlap conflicts, review/verification status, and block reasons.
3. If \`verify.commands\` are configured and verification has not yet passed, ask whether to run \`swarm_verify\`.
`,
  },
  {
    filename: 'swarm-merge.md',
    content: `---
description: Preview and apply verified SwarmCLI worktree diffs into the current branch
argument-hint: [runId]
---

Preview and safely merge SwarmCLI diffs for run "$ARGUMENTS" (defaults to latest run):

1. First call \`swarm_merge\` with \`dry_run: true\` to preview eligible agents, overlapping files, warnings, and block reasons.
2. Present the dry-run preview clearly and ask the user for explicit confirmation.
3. Only after confirmation, call \`swarm_merge\` with \`dry_run: false\` and \`confirm: true\`.
`,
  },
  {
    filename: 'swarm-doctor.md',
    content: `---
description: Diagnose SwarmCLI stalls, loops, orphan processes, and claims
argument-hint: [runId]
---

Run SwarmCLI post-mortem / runtime diagnostics (optional runId: "$ARGUMENTS"):

1. Call \`swarm_doctor_status\` to check environment health, tracked PIDs, loops/stalls, and stale claims.
2. Summarize any anomalies and suggested actions.
3. Before mutating state, preview repairs with \`swarm_doctor_control\` (\`action: "fix"\`, \`dry_run: true\`) and ask for confirmation before running \`stop\` or \`fix\` with \`confirm: true\`.
`,
  },
];

function buildAgySkillMarkdown(): string {
  return `---
name: swarmcli
description: >-
  Plug multiple AI models (GPT/Codex, Claude, Gemini) into a collaborative SwarmCLI run across
  isolated Git worktrees and a shared blackboard, then hand all findings and diffs back into this session.
  Use when the user asks to run a swarm across multiple models, reuse their last swarm lineup, inspect
  swarm diffs/board/status, verify or merge worktrees, or debug stuck swarm agents.
---

# SwarmCLI Collaborative Multi-Model Orchestrator

Use the \`swarm-orchestrator\` MCP tools directly inside this Antigravity (\`agy\`) session — no \`swarm.yaml\` or \`default_agent\` setup is required for multi-model swarms:

1. **Choose Which Models to Plug In**:
   - Unless the user already passed \`--last\` or explicit models in their request, call \`swarm_roster_options\` with \`host: "agy"\` to read the disk-cached discovered models across installed CLIs plus \`lastUsed\` and recent presets (pass \`refresh: true\` only to re-scan CLI binaries).
   - Call \`ask_question\` offering \`lastUsed\` (if present) first as a 1-click option alongside ready presets from \`presets\` (external CLIs / all installed CLIs) or custom multi-select from \`availableModels\` (external providers first; \`agy\` models marked as host).
2. **Run Collaborative Swarm & Synthesize Handoff**:
   - Call \`swarm_run\` with \`models: [...]\` (or \`use_last_roster: true\`) and the task prompt (or \`swarm_plan\` first if previewing).
   - When \`swarm_run\` completes, synthesize its returned handoff report directly for the user: \`handoffSummary\`, per-model \`output\`, shared blackboard \`learnings\`, \`reviews\`, \`openEscalations\`, \`changedFiles\` / \`diffStat\`, and \`unifiedDiff\` readiness.
3. **Inspect Blackboard & Diffs**: Use \`swarm_board\` for detailed blackboard inspection and \`swarm_diff\` for unified cross-agent diffs and overlap detection.
4. **Verify & Merge**: Run \`swarm_verify\` if \`swarm.yaml\` defines \`verify.commands\`. Always preview merges with \`swarm_merge\` (\`dry_run: true\`) before calling \`swarm_merge\` with \`dry_run: false\` and \`confirm: true\`.
5. **Doctor Diagnostics**: Run \`swarm_doctor_status\` to detect stalled processes, tool-call loops, or abandoned claims; preview repairs with \`swarm_doctor_control\` (\`action: "fix"\`, \`dry_run: true\`) before confirming \`stop\` or \`fix\`.
`;
}

function writeTextArtifact(
  filePath: string,
  content: string,
  target: 'claude' | 'agy',
  description: string,
  dryRun: boolean,
  force: boolean,
): InstalledFileRecord {
  const exists = existsSync(filePath);
  if (dryRun) {
    return { target, path: filePath, action: 'planned', description };
  }
  if (exists && !force) {
    return { target, path: filePath, action: 'skipped', description: `${description} (exists; pass --force to overwrite)` };
  }
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
  return { target, path: filePath, action: exists ? 'updated' : 'created', description };
}

function mergeClaudeMcpJson(
  mcpJsonPath: string,
  serverEntry: { command: string; args: string[] },
  dryRun: boolean,
  force: boolean,
): InstalledFileRecord {
  const exists = existsSync(mcpJsonPath);
  let rootObj: Record<string, unknown> = {};
  if (exists) {
    const raw = readFileSync(mcpJsonPath, 'utf8').trim();
    if (raw.length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        throw new Error(
          `Cannot merge ${mcpJsonPath}: invalid JSON (${error instanceof Error ? error.message : String(error)})`,
        );
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`Cannot merge ${mcpJsonPath}: expected a JSON object at top level.`);
      }
      rootObj = { ...(parsed as Record<string, unknown>) };
    }
  }

  const rawServers = rootObj.mcpServers;
  if (rawServers !== undefined && (!rawServers || typeof rawServers !== 'object' || Array.isArray(rawServers))) {
    throw new Error(`Cannot merge ${mcpJsonPath}: "mcpServers" must be a JSON object.`);
  }
  const mcpServers: Record<string, unknown> = rawServers ? { ...(rawServers as Record<string, unknown>) } : {};

  if (mcpServers['swarm-orchestrator'] !== undefined && !force && !dryRun) {
    return {
      target: 'claude',
      path: mcpJsonPath,
      action: 'skipped',
      description: 'Claude Code MCP config already defines "swarm-orchestrator" (pass --force to overwrite)',
    };
  }

  mcpServers['swarm-orchestrator'] = serverEntry;
  rootObj.mcpServers = mcpServers;

  if (dryRun) {
    return {
      target: 'claude',
      path: mcpJsonPath,
      action: 'planned',
      description: 'Claude Code project MCP config (.mcp.json)',
    };
  }

  mkdirSync(dirname(mcpJsonPath), { recursive: true });
  writeFileSync(mcpJsonPath, `${JSON.stringify(rootObj, null, 2)}\n`, 'utf8');
  return {
    target: 'claude',
    path: mcpJsonPath,
    action: exists ? 'merged' : 'created',
    description: 'Claude Code project MCP config (.mcp.json)',
  };
}

function installClaude(
  options: Required<Pick<InstallIntegrationOptions, 'repoRoot' | 'scope' | 'dryRun' | 'force' | 'hostMcpBinPath' | 'nodeExecPath'>> & {
    globalConfigDir?: string;
  },
): { files: InstalledFileRecord[]; notes: string[] } {
  const files: InstalledFileRecord[] = [];
  const notes: string[] = [];

  if (options.scope === 'project') {
    const mcpJsonPath = join(options.repoRoot, '.mcp.json');
    files.push(
      mergeClaudeMcpJson(
        mcpJsonPath,
        {
          command: options.nodeExecPath,
          args: [options.hostMcpBinPath, '--repo', options.repoRoot],
        },
        options.dryRun,
        options.force,
      ),
    );
  } else {
    notes.push(
      `To register the user-global MCP server in Claude Code without overwriting ~/.claude.json, run:\n` +
        `  claude mcp add --scope user swarm-orchestrator -- ${options.nodeExecPath} ${options.hostMcpBinPath}`,
    );
  }

  const commandsDir =
    options.scope === 'project'
      ? join(options.repoRoot, '.claude', 'commands')
      : join(options.globalConfigDir ?? join(homedir(), '.claude'), 'commands');

  for (const cmd of CLAUDE_COMMANDS) {
    files.push(
      writeTextArtifact(
        join(commandsDir, cmd.filename),
        cmd.content,
        'claude',
        `Claude Code slash command /${cmd.filename.replace(/\.md$/, '')}`,
        options.dryRun,
        options.force,
      ),
    );
  }

  return { files, notes };
}

function installAgy(
  options: Required<Pick<InstallIntegrationOptions, 'repoRoot' | 'scope' | 'dryRun' | 'force' | 'hostMcpBinPath' | 'nodeExecPath'>> & {
    globalConfigDir?: string;
  },
): { files: InstalledFileRecord[]; notes: string[] } {
  const pluginDir =
    options.scope === 'project'
      ? join(options.repoRoot, '.agents', 'plugins', 'swarmcli')
      : join(options.globalConfigDir ?? join(homedir(), '.gemini', 'config'), 'plugins', 'swarmcli');

  const mcpArgs =
    options.scope === 'project'
      ? [options.hostMcpBinPath, '--repo', options.repoRoot]
      : [options.hostMcpBinPath];

  const files: InstalledFileRecord[] = [
    writeTextArtifact(
      join(pluginDir, 'plugin.json'),
      `${JSON.stringify({ name: 'swarmcli' }, null, 2)}\n`,
      'agy',
      'Antigravity plugin manifest (plugin.json)',
      options.dryRun,
      options.force,
    ),
    writeTextArtifact(
      join(pluginDir, 'mcp_config.json'),
      `${JSON.stringify(
        {
          mcpServers: {
            'swarm-orchestrator': {
              command: options.nodeExecPath,
              args: mcpArgs,
            },
          },
        },
        null,
        2,
      )}\n`,
      'agy',
      'Antigravity plugin MCP server config (mcp_config.json)',
      options.dryRun,
      options.force,
    ),
    writeTextArtifact(
      join(pluginDir, 'skills', 'swarmcli', 'SKILL.md'),
      buildAgySkillMarkdown(),
      'agy',
      'Antigravity SwarmCLI skill runbook (SKILL.md)',
      options.dryRun,
      options.force,
    ),
  ];

  return { files, notes: [] };
}

/**
 * Install SwarmCLI host integrations for Claude Code (`.mcp.json` + slash commands)
 * and/or Antigravity (`plugins/swarmcli/` with `plugin.json`, `mcp_config.json`, `SKILL.md`).
 */
export function installIntegration(
  options: InstallIntegrationOptions,
): InstallIntegrationResult {
  const scope: IntegrationScope = options.scope ?? 'project';
  const dryRun = options.dryRun ?? false;
  const force = options.force ?? false;
  const repoRoot = resolve(options.repoRoot);
  const hostMcpBinPath = resolveHostMcpBinPath(options.hostMcpBinPath);
  const nodeExecPath = options.nodeExecPath ?? process.execPath;

  const resolved = {
    repoRoot,
    scope,
    dryRun,
    force,
    hostMcpBinPath,
    nodeExecPath,
    globalConfigDir: options.globalConfigDir,
  };

  const files: InstalledFileRecord[] = [];
  const notes: string[] = [];

  if (options.target === 'claude' || options.target === 'all') {
    const res = installClaude(resolved);
    files.push(...res.files);
    notes.push(...res.notes);
  }

  if (options.target === 'agy' || options.target === 'all') {
    const res = installAgy(resolved);
    files.push(...res.files);
    notes.push(...res.notes);
  }

  return {
    target: options.target,
    scope,
    dryRun,
    files,
    notes,
  };
}
