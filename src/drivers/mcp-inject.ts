import { providerEnv, validateReadOnlyArgs } from '../config/launch-policy.js';
import { agentModelArgs } from '../config/models.js';
import { randomUUID } from 'node:crypto';
import { checkManagedPath, sanitizeGitSlug } from '../config/managed-path.js';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentLaunchSpec } from './types.js';

/**
 * Standard stdio MCP server entry written to external MCP config files.
 */
export interface McpServerEntry {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/**
 * Resolved CLI invocation, environment, and MCP configuration produced by
 * {@link prepareMcpInjection}.
 */
export interface PreparedMcpLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
  configPath: string;
  mcpServerEntry: McpServerEntry;
  rolePreamble: string;
  fullPrompt: string;
}

function normalizeCliName(cli: string): string {
  return basename(cli)
    .toLowerCase()
    .replace(/\.(exe|cmd|bat)$/i, '');
}

/**
 * Resolve the path to the Swarm Blackboard MCP stdio server binary (`dist/mcp/bin.js`).
 */
export function resolveMcpBinPath(explicitPath?: string): string {
  if (explicitPath && explicitPath.trim().length > 0) {
    return resolve(explicitPath);
  }
  return fileURLToPath(new URL('../../dist/mcp/bin.js', import.meta.url));
}

/**
 * Resolve the path to the Swarm Host/Orchestrator MCP stdio server binary (`dist/mcp/host-bin.js`).
 */
export function resolveHostMcpBinPath(explicitPath?: string): string {
  if (explicitPath && explicitPath.trim().length > 0) {
    return resolve(explicitPath);
  }
  return fileURLToPath(new URL('../../dist/mcp/host-bin.js', import.meta.url));
}

/**
 * Build the concise Swarm coordination preamble injected into agent prompts.
 */
export function buildRolePreamble(
  spec: Pick<AgentLaunchSpec, 'agentName' | 'role' | 'permissions' | 'worktreePath'>,
): string {
  const permissionGuidance =
    spec.permissions === 'read-only'
      ? 'You are strictly read-only: inspect files and report findings without modifying files.'
      : 'You have read-write permissions: claim files via swarm-blackboard (`claim_files`) before editing and release them (`release_files`) when done.';

  return [
    `[Swarm Agent Context]`,
    `Agent: ${spec.agentName}`,
    `Role: ${spec.role}`,
    `Permissions: ${spec.permissions}. ${permissionGuidance}`,
    `Worktree: ${spec.worktreePath}`,
    `Blackboard MCP: Coordinate via the "swarm-blackboard" MCP tools (read_board, claim_files, release_files, post_learning, request_review, read_review_patch, submit_review, escalate_to_user).`,
  ].join('\n');
}

/**
 * Build the complete prompt combining the role/worktree/blackboard preamble
 * with the user task prompt.
 */
export function buildAgentPrompt(
  spec: Pick<AgentLaunchSpec, 'agentName' | 'role' | 'permissions' | 'worktreePath' | 'prompt'>,
): string {
  const preamble = buildRolePreamble(spec);
  return `${preamble}\n\nTask:\n${spec.prompt}`;
}

/**
 * Prepare CLI command, args, env, and external MCP config file for an agent launch.
 *
 * The MCP config file is always written under `<repoRoot>/.swarm/mcp-configs/`
 * outside the git worktree so `git status` in the worktree remains clean.
 */
export function planMcpInjection(spec: AgentLaunchSpec): PreparedMcpLaunch {
  const mcpBinPath = resolveMcpBinPath(spec.mcpServerBinPath);
  const mcpArgs = [
    mcpBinPath,
    '--db',
    spec.dbPath,
    '--agent',
    spec.agentName,
    '--run',
    spec.runId,
  ];

  const mcpServerEntry: McpServerEntry = {
    command: process.execPath,
    args: mcpArgs,
    env: {
      SWARM_DB_PATH: spec.dbPath,
      SWARM_AGENT_ID: spec.agentName,
      SWARM_RUN_ID: spec.runId,
    },
  };

  const configPath = join(
    spec.repoRoot,
    '.swarm',
    'mcp-configs',
    sanitizeGitSlug(spec.runId),
    `${sanitizeGitSlug(spec.agentName)}.json`,
  );

  const rolePreamble = buildRolePreamble(spec);
  const fullPrompt = buildAgentPrompt(spec);

  const nextDepth = String(Math.max(0, Number.parseInt(process.env.SWARM_NESTING_DEPTH ?? '0', 10) || 0) + 1);

  const env: Record<string, string> = {
    ...providerEnv(spec.cli, spec.repoRoot),
    ...(spec.env ?? {}),
    SWARM_DB_PATH: spec.dbPath,
    SWARM_AGENT_ID: spec.agentName,
    SWARM_RUN_ID: spec.runId,
    SWARM_MCP_CONFIG_PATH: configPath,
    SWARM_PERMISSIONS: spec.permissions,
    SWARM_WORKTREE_PATH: spec.worktreePath,
    SWARM_PROMPT: fullPrompt,
    SWARM_WORKER_AGENT: spec.agentName,
    SWARM_NESTING_DEPTH: nextDepth,
  };

  const cliName = normalizeCliName(spec.cli);
  const isAcp = spec.driverMode === 'acp';
  const rawExtraArgs = spec.extraArgs ?? [];
  const modelArgs = agentModelArgs(spec.model, rawExtraArgs);
  const effectiveExtraArgs = [...modelArgs, ...rawExtraArgs];
  if (spec.permissions === 'read-only') validateReadOnlyArgs(effectiveExtraArgs);
  if (((cliName === 'gemini' || cliName === 'agy') && !isAcp) || (isAcp && ['claude','codex'].includes(cliName))) {
    throw new Error(`Unsupported provider/driver combination: ${cliName} with ${spec.driverMode}`);
  }
  if (spec.permissions === 'read-only' && !['claude','codex','gemini','agy'].includes(cliName)) {
    throw new Error('Read-only agents require a provider with a supported read-only mode');
  }

  let args: string[];
  if (cliName === 'claude') {
    args = [
      '--mcp-config',
      configPath,
      '--strict-mcp-config',
      '--append-system-prompt',
      rolePreamble,
      ...(spec.permissions === 'read-only' ? ['--permission-mode', 'plan'] : []),
      ...effectiveExtraArgs,
      ...(spec.singleTurn && !spec.attached && !isAcp ? ['--print'] : []),
      ...(isAcp ? [] : ['--', spec.prompt]),
    ];
  } else if (cliName === 'codex') {
    args = [
      ...(spec.attached ? [] : ['exec']),
      '-C',
      spec.worktreePath,
      '-s',
      spec.permissions === 'read-only' ? 'read-only' : 'workspace-write',
      '-c',
      `mcp_servers.swarm-blackboard.command=${JSON.stringify(process.execPath)}`,
      '-c',
      `mcp_servers.swarm-blackboard.args=${JSON.stringify(mcpArgs)}`,
      ...effectiveExtraArgs,
      ...(isAcp ? [] : [fullPrompt]),
    ];
  } else if (cliName === 'gemini') {
    args = [
      '--experimental-acp',
      ...(spec.permissions === 'read-only' ? ['--approval-mode','plan'] : []),
      ...effectiveExtraArgs,
      ...(isAcp ? [] : [fullPrompt]),
    ];
  } else if (cliName === 'agy') {
    args = [
      'acp',
      ...(spec.permissions === 'read-only' ? ['--mode', 'plan'] : []),
      ...effectiveExtraArgs,
    ];
  } else {
    args = [...effectiveExtraArgs];
  }

  return {
    command: spec.cli,
    args,
    env,
    configPath,
    mcpServerEntry,
    rolePreamble,
    fullPrompt,
  };
}

export function prepareMcpInjection(spec: AgentLaunchSpec): PreparedMcpLaunch {
  const plan = planMcpInjection(spec);
  checkManagedPath(spec.repoRoot, plan.configPath);
  mkdirSync(dirname(plan.configPath), {recursive:true});
  const temp = plan.configPath + '.' + randomUUID();
  try {
    writeFileSync(temp, JSON.stringify({mcpServers:{'swarm-blackboard':plan.mcpServerEntry}}, null, 2) + '\n', {mode:0o600,flag:'wx'});
    renameSync(temp, plan.configPath);
  } finally { rmSync(temp, {force:true}); }
  return plan;
}
