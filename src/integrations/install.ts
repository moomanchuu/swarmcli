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
description: Run SwarmCLI multi-agent orchestration across isolated Git worktrees
argument-hint: <task prompt>
---

Orchestrate a multi-agent SwarmCLI run for the user's request: "$ARGUMENTS".

1. Call \`swarm_plan\` first to triage the task and inspect planned agents/worktrees.
2. Call \`swarm_run\` with the task prompt (or selected agents) to execute the isolated worktree run.
3. Summarize each agent's outcome, changed files, \`swarm_board\` status (claims/learnings/escalations), and \`swarm_diff\` readiness.
4. Do NOT run \`swarm_merge\` with \`dry_run: false\` until the user explicitly confirms merging.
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
  Orchestrate multi-agent SwarmCLI worktree runs, inspect shared blackboard state,
  verify cross-agent diffs, safely merge changes, and run Swarm Doctor diagnostics.
  Use when the user asks to run a swarm across claude/codex/gemini, inspect swarm
  diffs/board/status, merge worktrees, or debug stuck swarm agents.
---

# SwarmCLI Orchestrator

Use the \`swarm-orchestrator\` MCP tools to coordinate multi-agent coding runs in isolated Git worktrees:

1. **Plan & Run**: Call \`swarm_plan\` to preview triage and agent assignments, then \`swarm_run\` (multi-agent worktrees) or \`swarm_solo\` (single agent).
2. **Inspect Blackboard & Diffs**: Use \`swarm_board\` for active file claims, learnings, reviews, and escalations, and \`swarm_diff\` for unified cross-agent diffs and overlap detection.
3. **Verify & Merge**: Run \`swarm_verify\` to execute configured \`swarm.yaml\` verification checks inside worktrees. Always preview merges with \`swarm_merge\` (\`dry_run: true\`) before calling \`swarm_merge\` with \`dry_run: false\` and \`confirm: true\`.
4. **Doctor Diagnostics**: Run \`swarm_doctor_status\` to detect stalled processes, tool-call loops, or abandoned claims; preview repairs with \`swarm_doctor_control\` (\`action: "fix"\`, \`dry_run: true\`) before confirming \`stop\` or \`fix\`.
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
