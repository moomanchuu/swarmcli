import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

export const AgentPermissionsSchema = z.enum(['read-only', 'read-write']);

export const AgentDriverModeSchema = z.enum(['auto', 'acp', 'pty']);

export const AgentConfigSchema = z.object({
  // Name or path of an installed coding CLI binary (e.g. "claude", "codex", "gemini").
  // TODO(future): Support direct LLM API key providers (e.g., provider/model/api_key_env)
  // in addition to wrapped CLI binaries.
  cli: z.string().min(1, 'agent.cli must not be empty'),
  role: z.string().min(1, 'agent.role must not be empty'),
  stage: z.enum(['work', 'review']).optional(),
  timeout_ms: z.number().int().min(1).max(2147483647).default(30 * 60 * 1000),
  permissions: AgentPermissionsSchema.default('read-only'),
  driver: AgentDriverModeSchema.default('auto'),
  args: z.array(z.string()).default([]),
});

export const TriageConfigSchema = z.object({
  mode: z.enum(['auto', 'manual']).default('manual'),
  max_review_rounds: z.number().int().min(1).default(2),
});

export const GitConfigSchema = z.object({
  base_branch: z.string().min(1).default('HEAD'),
  auto_cleanup_worktrees: z.boolean().default(true),
  wip_strategy: z
    .enum(['copy_to_worktree', 'auto_commit', 'require_clean'])
    .default('copy_to_worktree'),
});

export const VerifyCommandSchema = z.object({
  name: z.string().min(1, 'verify.command.name must not be empty'),
  command: z.string().min(1, 'verify.command.command must not be empty'),
  args: z.array(z.string()).default([]),
});

export const VerifyConfigSchema = z.object({
  commands: z.array(VerifyCommandSchema).default([]),
  timeout_ms: z.number().int().min(1000).max(2147483647).default(5 * 60 * 1000),
  require_approval_before_merge: z.boolean().default(true),
  // Names of extra environment variables passed to verify commands. Verification
  // runs agent-written code, so it only receives a minimal environment by default.
  env: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'verify.env entries must be variable names')).default([]),
});

export const SwarmConfigSchema = z.object({
  version: z.literal(1),
  default_agent: z.string().min(1).default('claude'),
  triage: TriageConfigSchema.default({}),
  agents: z.record(z.string().min(1), AgentConfigSchema).default({}),
  git: GitConfigSchema.default({}),
  verify: VerifyConfigSchema.default({}),
});

export type AgentPermissions = z.infer<typeof AgentPermissionsSchema>;
export type AgentConfig = z.infer<typeof AgentConfigSchema>;
export type TriageConfig = z.infer<typeof TriageConfigSchema>;
export type GitConfig = z.infer<typeof GitConfigSchema>;
export type VerifyCommand = z.infer<typeof VerifyCommandSchema>;
export type VerifyConfig = z.infer<typeof VerifyConfigSchema>;
export type SwarmConfig = z.infer<typeof SwarmConfigSchema>;

export const DEFAULT_SWARM_YAML = `# SwarmCLI project configuration
# For now, agents strictly wrap existing installed CLIs (claude, codex, gemini, etc.).
# TODO(future): Support direct LLM API key providers alongside wrapped CLI binaries.

version: 1
default_agent: claude

triage:
  mode: manual # user-invoked swarm; legacy auto configs also start solo
  max_review_rounds: 2

agents:
  architect:
    cli: claude
    role: "Break down tasks, define interfaces, and approve final plans."
    permissions: read-only

  builder:
    cli: codex
    role: "Implement features and unit tests within claimed file scopes."
    permissions: read-write

  auditor:
    stage: review
    cli: gemini
    role: "Review diffs for security issues, edge cases, and regressions."
    permissions: read-only

git:
  base_branch: HEAD
  auto_cleanup_worktrees: true
  wip_strategy: copy_to_worktree # copy_to_worktree | auto_commit | require_clean
`;

export function parseSwarmConfig(rawYaml: string): SwarmConfig {
  const parsed: unknown = parseYaml(rawYaml);
  return SwarmConfigSchema.parse(parsed);
}

export function loadSwarmConfig(filePath?: string): SwarmConfig {
  const resolvedPath = resolve(filePath ?? 'swarm.yaml');
  const contents = readFileSync(resolvedPath, 'utf8');
  return parseSwarmConfig(contents);
}

/**
 * Effective pipeline stage for an agent: explicit `stage`, otherwise a read-only
 * agent named `auditor` reviews and everyone else works.
 */
export function agentStage(name: string, agent: AgentConfig): 'work' | 'review' {
  return agent.stage ?? (name === 'auditor' && agent.permissions === 'read-only' ? 'review' : 'work');
}
