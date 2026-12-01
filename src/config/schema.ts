import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseDocument, parse as parseYaml } from 'yaml';
import { z } from 'zod';
import {
  normalizeModelSetting,
  normalizeProviderName,
  validateModelName,
} from './models.js';

export const AgentPermissionsSchema = z.enum(['read-only', 'read-write']);

export const AgentDriverModeSchema = z.enum(['auto', 'acp', 'pty']);

export const AgentConfigSchema = z.object({
  // Name or path of an installed coding CLI binary (e.g. "claude", "codex", "gemini").
  // TODO(future): Support direct LLM API key providers (e.g., provider/model/api_key_env)
  // in addition to wrapped CLI binaries.
  cli: z.string().min(1, 'agent.cli must not be empty'),
  model: z
    .string()
    .trim()
    .min(1, 'agent.model must not be empty')
    .refine(
      (v) => !v.startsWith('-') && !/[\s\x00-\x1f\x7f]/.test(v),
      'agent.model must not start with "-" or contain whitespace/control characters',
    )
    .optional(),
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

export const DEFAULT_AGENT_CHOICES = ['claude', 'gemini', 'codex', 'agy'] as const;
export type DefaultAgentChoice = (typeof DEFAULT_AGENT_CHOICES)[number];

const STARTER_AGENT_FOR_CHOICE: Record<DefaultAgentChoice, 'architect' | 'builder' | 'auditor'> = {
  claude: 'architect',
  codex: 'builder',
  gemini: 'auditor',
  agy: 'auditor',
};

function formatYamlModelLine(model: string | undefined): string {
  if (!model) return '';
  const validated = validateModelName(model);
  const serialized = /^[A-Za-z0-9._/-]+$/.test(validated) ? validated : JSON.stringify(validated);
  return `\n    model: ${serialized}`;
}

/** Render a starter swarm.yaml configuration with the selected default agent and optional model(s). */
export function renderDefaultSwarmYaml(
  defaultAgent: DefaultAgentChoice = 'claude',
  options?: {
    model?: string;
    models?: Partial<Record<'architect' | 'builder' | 'auditor', string>>;
    installedClis?: readonly string[];
  },
): string {
  const models: Partial<Record<'architect' | 'builder' | 'auditor', string>> = {
    ...(options?.models ?? {}),
  };
  if (options?.model) {
    const validated = validateModelName(options.model);
    const starterAgent = STARTER_AGENT_FOR_CHOICE[defaultAgent];
    if (!models[starterAgent]) {
      models[starterAgent] = validated;
    }
  }
  const installed = new Set(options?.installedClis ?? []);
  const hasInstalled = installed.size > 0;
  const useAgyAuditor =
    defaultAgent === 'agy' ||
    Boolean(installed.has('agy') && !installed.has('gemini'));

  const agentBlocks: string[] = [];
  if (!hasInstalled || installed.has('claude') || defaultAgent === 'claude') {
    agentBlocks.push(`  architect:
    cli: claude${formatYamlModelLine(models.architect)}
    role: "Break down tasks, define interfaces, and approve final plans."
    permissions: read-only`);
  }
  if (!hasInstalled || installed.has('codex') || defaultAgent === 'codex') {
    agentBlocks.push(`  builder:
    cli: codex${formatYamlModelLine(models.builder)}
    role: "Implement features and unit tests within claimed file scopes."
    permissions: read-write`);
  }
  if (
    !hasInstalled ||
    installed.has('agy') ||
    installed.has('gemini') ||
    defaultAgent === 'agy' ||
    defaultAgent === 'gemini'
  ) {
    agentBlocks.push(`  auditor:
    stage: review
    cli: ${useAgyAuditor ? 'agy' : 'gemini'}${formatYamlModelLine(models.auditor)}
    role: "Review diffs for security issues, edge cases, and regressions."
    permissions: read-only`);
  }

  return `# SwarmCLI project configuration
# For now, agents strictly wrap existing installed CLIs (claude, codex, gemini, etc.).
# TODO(future): Support direct LLM API key providers alongside wrapped CLI binaries.

version: 1
default_agent: ${defaultAgent}

triage:
  mode: manual # user-invoked swarm; legacy auto configs also start solo
  max_review_rounds: 2

agents:
${agentBlocks.join('\n\n')}

git:
  base_branch: HEAD
  auto_cleanup_worktrees: true
  wip_strategy: copy_to_worktree # copy_to_worktree | auto_commit | require_clean
`;
}

export const DEFAULT_SWARM_YAML = renderDefaultSwarmYaml('claude');

export function parseSwarmConfig(rawYaml: string): SwarmConfig {
  const parsed: unknown = parseYaml(rawYaml);
  return SwarmConfigSchema.parse(parsed);
}

export function loadSwarmConfig(filePath?: string): SwarmConfig {
  const resolvedPath = resolve(filePath ?? 'swarm.yaml');
  const contents = readFileSync(resolvedPath, 'utf8');
  return parseSwarmConfig(contents);
}

/** Resolve an explicit or default configured agent by role name or unambiguous CLI name. */
export function resolveConfiguredAgentName(config: SwarmConfig, target?: string): string {
  const choice = target?.trim() || config.default_agent;
  const entries = Object.entries(config.agents);
  const exact = entries.find(([name]) => name === choice);
  if (exact) return exact[0];
  const normalizedChoice = normalizeProviderName(choice);
  const matches = entries.filter(([, agent]) => normalizeProviderName(agent.cli) === normalizedChoice);
  if (matches.length !== 1) {
    throw new Error(`Choose one configured agent by name. "${choice}" matches ${matches.length} agents.`);
  }
  return matches[0]![0];
}

/**
 * Find the best configured agent to host a model-first selection for `cli`:
 * reuses an existing agent whose CLI matches `cli`, otherwise falls back to
 * `default_agent` (or the first configured agent) and marks `updateCli: true`.
 */
export function resolveTargetForCliModel(
  config: SwarmConfig,
  cli: string,
): { agentName: string; updateCli: boolean } {
  const normalizedTarget = normalizeProviderName(cli);
  const entries = Object.entries(config.agents);
  if (entries.length === 0) {
    throw new Error('No agents configured in swarm.yaml.');
  }
  const matching = entries.filter(
    ([, agent]) => normalizeProviderName(agent.cli) === normalizedTarget,
  );
  if (matching.length > 0) {
    try {
      const currentDefault = resolveConfiguredAgentName(config);
      const defaultMatch = matching.find(([name]) => name === currentDefault);
      if (defaultMatch) return { agentName: defaultMatch[0], updateCli: false };
    } catch {
      // Ignore unresolvable default_agent; pick first matching agent.
    }
    return { agentName: matching[0]![0], updateCli: false };
  }

  try {
    return { agentName: resolveConfiguredAgentName(config), updateCli: true };
  } catch {
    return { agentName: entries[0]![0], updateCli: true };
  }
}

/** Return a cloned SwarmConfig with in-memory model, cli, and/or default_agent overrides applied. */
export function applyModelOverrides(
  config: SwarmConfig,
  overrides: {
    agent?: string;
    cli?: string;
    model?: string | null;
    models?: Record<string, string | null>;
    defaultAgent?: string;
  },
): SwarmConfig {
  const clonedAgents: Record<string, AgentConfig> = {};
  for (const [name, agent] of Object.entries(config.agents)) {
    clonedAgents[name] = { ...agent, args: [...agent.args] };
  }

  if (overrides.models) {
    for (const [target, value] of Object.entries(overrides.models)) {
      const resolved = resolveConfiguredAgentName(config, target);
      const normalized = normalizeModelSetting(value);
      if (normalized) {
        clonedAgents[resolved] = { ...clonedAgents[resolved]!, model: normalized };
      } else {
        const nextAgent = { ...clonedAgents[resolved]! };
        delete nextAgent.model;
        clonedAgents[resolved] = nextAgent;
      }
    }
  }

  if (overrides.model !== undefined || overrides.cli !== undefined) {
    const resolved = resolveConfiguredAgentName(config, overrides.agent);
    const nextAgent = { ...clonedAgents[resolved]! };
    if (overrides.cli !== undefined) {
      nextAgent.cli = overrides.cli;
    }
    if (overrides.model !== undefined) {
      const normalized = normalizeModelSetting(overrides.model);
      if (normalized) {
        nextAgent.model = normalized;
      } else {
        delete nextAgent.model;
      }
    }
    clonedAgents[resolved] = nextAgent;
  }

  const intermediate = SwarmConfigSchema.parse({
    ...config,
    agents: clonedAgents,
  });

  const nextDefaultAgent =
    overrides.defaultAgent !== undefined
      ? resolveConfiguredAgentName(intermediate, overrides.defaultAgent)
      : config.default_agent;

  return SwarmConfigSchema.parse({
    ...intermediate,
    default_agent: nextDefaultAgent,
  });
}

/** Update `agent.model`, `agent.cli`, and/or `default_agent` in `swarm.yaml`, preserving YAML comments. */
export function updateSwarmConfigFile(
  configPath: string,
  updates: {
    agent?: string;
    cli?: string;
    model?: string | null;
    defaultAgent?: string;
    createIfMissing?: boolean;
  },
): { config: SwarmConfig; configPath: string; resolvedAgent?: string } {
  const resolvedPath = resolve(configPath);
  const existed = existsSync(resolvedPath);
  if (!existed && !updates.createIfMissing) {
    throw new Error(`No swarm.yaml found at ${resolvedPath}`);
  }
  const raw = existed ? readFileSync(resolvedPath, 'utf8') : DEFAULT_SWARM_YAML;
  const parsed = parseSwarmConfig(raw);

  const resolvedAgent =
    updates.model !== undefined || updates.agent !== undefined || updates.cli !== undefined
      ? resolveConfiguredAgentName(parsed, updates.agent)
      : undefined;

  const doc = parseDocument(raw);
  if (updates.cli !== undefined && resolvedAgent) {
    doc.setIn(['agents', resolvedAgent, 'cli'], updates.cli);
  }
  if (updates.model !== undefined && resolvedAgent) {
    const normalized = normalizeModelSetting(updates.model);
    if (normalized) {
      doc.setIn(['agents', resolvedAgent, 'model'], normalized);
    } else {
      doc.deleteIn(['agents', resolvedAgent, 'model']);
    }
  }

  const intermediate = parseSwarmConfig(doc.toString());
  if (updates.defaultAgent !== undefined) {
    const nextDefaultAgent = resolveConfiguredAgentName(intermediate, updates.defaultAgent);
    doc.setIn(['default_agent'], nextDefaultAgent);
  }

  const updatedRaw = doc.toString();
  const validated = parseSwarmConfig(updatedRaw);
  writeFileSync(resolvedPath, updatedRaw, 'utf8');
  return { config: validated, configPath: resolvedPath, resolvedAgent };
}

/**
 * Effective pipeline stage for an agent: explicit `stage`, otherwise a read-only
 * agent named `auditor` reviews and everyone else works.
 */
export function agentStage(name: string, agent: AgentConfig): 'work' | 'review' {
  return agent.stage ?? (name === 'auditor' && agent.permissions === 'read-only' ? 'review' : 'work');
}
