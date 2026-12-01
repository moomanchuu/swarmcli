import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  BUILTIN_CLI_PROVIDERS,
  detectInstalledClis,
  discoverAllInstalledModels,
  inferCliForModel,
  parseQualifiedModelInput,
  type BuiltinCliProvider,
  type DiscoveredModels,
  type UnifiedModelChoice,
  type UnifiedModelDiscovery,
} from './models.js';
import { sanitizeGitSlug } from './managed-path.js';
import type { AgentConfig, SwarmConfig } from './schema.js';

export const DEFAULT_MODEL_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export interface CachedUnifiedModelDiscovery extends UnifiedModelDiscovery {
  fromCache: boolean;
  updatedAt: string;
}

export interface RosterEntry {
  cli: BuiltinCliProvider;
  model: string | null;
  label?: string;
}

export interface SavedRoster {
  id: string;
  label: string;
  specs: string[];
  entries: RosterEntry[];
  lastUsedAt: string;
  useCount: number;
}

export interface RosterHistory {
  version: 1;
  lastUsed: SavedRoster | null;
  recent: SavedRoster[];
}

export interface RosterPreset {
  id: string;
  label: string;
  specs: string[];
  entries: RosterEntry[];
  recommended?: boolean;
}

export interface AnnotatedModelChoice extends UnifiedModelChoice {
  spec: string;
  isHostCli: boolean;
}

export type HostCliIdentity = BuiltinCliProvider | 'standalone';

interface DiskModelCacheFile {
  version: 1;
  updatedAt: string;
  installedClis: BuiltinCliProvider[];
  choices: UnifiedModelChoice[];
  byCli: Record<string, DiscoveredModels>;
}

const BUILTIN_SET = new Set<string>(BUILTIN_CLI_PROVIDERS);

const AD_HOC_COLLABORATIVE_ROLE =
  'Collaborative swarm participant: coordinate via swarm-blackboard (post learnings, claim files before editing, review findings) and work together on the task.';

/** Resolve the user configuration directory used for SwarmCLI persistent caches and history. */
export function resolveSwarmConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'swarm');
}

function writeJsonAtomicBestEffort(filePath: string, payload: unknown): void {
  const dir = dirname(filePath);
  const tempPath = `${filePath}.${randomUUID()}`;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, {
      mode: 0o600,
      flag: 'wx',
    });
    renameSync(tempPath, filePath);
  } catch {
    // Cache/history writes should not block orchestration on read-only systems.
  } finally {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // Ignore cleanup failures.
    }
  }
}

function sameCliList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((val, idx) => val === b[idx]);
}

function isValidCachedModelFile(
  raw: unknown,
  currentClis: readonly BuiltinCliProvider[],
  ttlMs: number,
): raw is DiskModelCacheFile {
  if (!raw || typeof raw !== 'object') return false;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1 || typeof obj.updatedAt !== 'string') return false;
  const updatedMs = Date.parse(obj.updatedAt);
  if (!Number.isFinite(updatedMs) || Date.now() - updatedMs >= ttlMs) return false;
  if (!Array.isArray(obj.installedClis) || !sameCliList(obj.installedClis, currentClis)) return false;
  if (!Array.isArray(obj.choices) || !obj.byCli || typeof obj.byCli !== 'object') return false;
  return true;
}

/**
 * Discover installed CLI models using a persistent disk cache under `XDG_CONFIG_HOME/swarm/model-cache.json`.
 */
export async function discoverAllInstalledModelsCached(
  options: {
    env?: NodeJS.ProcessEnv;
    refresh?: boolean;
    ttlMs?: number;
    timeoutMs?: number;
  } = {},
): Promise<CachedUnifiedModelDiscovery> {
  const env = options.env ?? process.env;
  const ttlMs = options.ttlMs ?? DEFAULT_MODEL_CACHE_TTL_MS;
  const cachePath = join(resolveSwarmConfigDir(env), 'model-cache.json');
  const currentClis = detectInstalledClis({ env });

  if (!options.refresh && existsSync(cachePath)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(cachePath, 'utf8'));
      if (isValidCachedModelFile(parsed, currentClis, ttlMs)) {
        return {
          installedClis: parsed.installedClis,
          choices: parsed.choices,
          byCli: parsed.byCli,
          fromCache: true,
          updatedAt: parsed.updatedAt,
        };
      }
    } catch {
      // Ignore corrupt cache and re-discover live.
    }
  }

  const fresh = await discoverAllInstalledModels({
    env,
    refresh: true,
    timeoutMs: options.timeoutMs,
  });
  const updatedAt = new Date().toISOString();
  const payload: DiskModelCacheFile = {
    version: 1,
    updatedAt,
    installedClis: fresh.installedClis,
    choices: fresh.choices,
    byCli: fresh.byCli,
  };
  writeJsonAtomicBestEffort(cachePath, payload);

  return {
    ...fresh,
    fromCache: false,
    updatedAt,
  };
}

/** Format a single roster entry as `<cli>:<model|default>`. */
export function formatRosterEntrySpec(entry: Pick<RosterEntry, 'cli' | 'model'>): string {
  return entry.model ? `${entry.cli}:${entry.model}` : `${entry.cli}:default`;
}

/** Format a human-readable lineup label such as `GPT-6.2-Astra [codex] + Gemini 4 Neon (High) [agy]`. */
export function formatRosterLabel(entries: readonly RosterEntry[]): string {
  return entries
    .map((entry) => `${entry.label || entry.model || 'CLI default'} [${entry.cli}]`)
    .join(' + ');
}

/** Compute an order-independent canonical key for deduplicating saved lineups. */
export function canonicalRosterId(entries: readonly Pick<RosterEntry, 'cli' | 'model'>[]): string {
  return [...new Set(entries.map((entry) => formatRosterEntrySpec(entry)))].sort().join(',');
}

function deduplicateRosterEntries(entries: readonly RosterEntry[]): RosterEntry[] {
  const seen = new Set<string>();
  const unique: RosterEntry[] = [];
  for (const entry of entries) {
    const key = formatRosterEntrySpec(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({
      cli: entry.cli,
      model: entry.model ?? null,
      ...(entry.label ? { label: entry.label } : {}),
    });
  }
  return unique;
}

function isValidSavedRoster(raw: unknown): raw is SavedRoster {
  if (!raw || typeof raw !== 'object') return false;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.id !== 'string' ||
    typeof obj.label !== 'string' ||
    !Array.isArray(obj.specs) ||
    !Array.isArray(obj.entries) ||
    typeof obj.lastUsedAt !== 'string' ||
    typeof obj.useCount !== 'number'
  ) {
    return false;
  }
  return obj.entries.every(
    (entry) =>
      Boolean(entry) &&
      typeof entry === 'object' &&
      BUILTIN_SET.has(String((entry as { cli?: unknown }).cli)) &&
      ((entry as { model?: unknown }).model === null ||
        typeof (entry as { model?: unknown }).model === 'string'),
  );
}

/** Load persisted multi-model roster history from `XDG_CONFIG_HOME/swarm/roster-history.json`. */
export function loadRosterHistory(
  options: { env?: NodeJS.ProcessEnv } = {},
): RosterHistory {
  const historyPath = join(resolveSwarmConfigDir(options.env), 'roster-history.json');
  if (!existsSync(historyPath)) {
    return { version: 1, lastUsed: null, recent: [] };
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(historyPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') {
      return { version: 1, lastUsed: null, recent: [] };
    }
    const obj = parsed as Record<string, unknown>;
    const recent = Array.isArray(obj.recent) ? obj.recent.filter(isValidSavedRoster) : [];
    const lastUsed = isValidSavedRoster(obj.lastUsed) ? obj.lastUsed : recent[0] ?? null;
    return {
      version: 1,
      lastUsed,
      recent,
    };
  } catch {
    return { version: 1, lastUsed: null, recent: [] };
  }
}

/** Record a chosen model lineup as `lastUsed` and prepend/merge it into `recent`. */
export function recordRosterSelection(
  entries: readonly RosterEntry[],
  options: { env?: NodeJS.ProcessEnv; maxRecent?: number } = {},
): RosterHistory {
  const unique = deduplicateRosterEntries(entries);
  if (unique.length === 0) {
    return loadRosterHistory(options);
  }
  const maxRecent = Math.max(1, options.maxRecent ?? 5);
  const existing = loadRosterHistory(options);
  const id = canonicalRosterId(unique);
  const previous = existing.recent.find((item) => item.id === id);
  const saved: SavedRoster = {
    id,
    label: formatRosterLabel(unique),
    specs: unique.map((entry) => formatRosterEntrySpec(entry)),
    entries: unique,
    lastUsedAt: new Date().toISOString(),
    useCount: (previous?.useCount ?? 0) + 1,
  };
  const nextRecent = [saved, ...existing.recent.filter((item) => item.id !== id)].slice(0, maxRecent);
  const nextHistory: RosterHistory = {
    version: 1,
    lastUsed: saved,
    recent: nextRecent,
  };
  const historyPath = join(resolveSwarmConfigDir(options.env), 'roster-history.json');
  writeJsonAtomicBestEffort(historyPath, nextHistory);
  return nextHistory;
}

/**
 * Resolve model specs (e.g. `codex:gpt-6.2-astra`, `agy:gemini-4-neon-high`, `astra`, `neon`, or bare CLI names)
 * into concrete CLI+model roster entries using discovered models and provider inference.
 */
export function resolveRosterSpecs(
  specs: readonly string[],
  discovery: UnifiedModelDiscovery,
): RosterEntry[] {
  const trimmedSpecs = specs.map((s) => s.trim()).filter(Boolean);
  if (trimmedSpecs.length === 0) {
    throw new Error('Specify at least one model or CLI to plug into the swarm.');
  }

  const resolved: RosterEntry[] = [];

  for (const raw of trimmedSpecs) {
    const lower = raw.toLowerCase();
    if (BUILTIN_SET.has(lower)) {
      const cli = lower as BuiltinCliProvider;
      resolved.push({ cli, model: null, label: `${cli} default` });
      continue;
    }

    const parsed = parseQualifiedModelInput(raw);
    if (parsed.cli) {
      const match = discovery.choices.find(
        (c) => c.cli === parsed.cli && c.id === parsed.model,
      );
      resolved.push({
        cli: parsed.cli,
        model: parsed.model,
        label:
          match?.label ??
          (parsed.model === null ? `${parsed.cli} default` : undefined),
      });
      continue;
    }

    if (parsed.model === null) {
      throw new Error(
        `Model spec "${raw}" does not identify a CLI harness. Use <cli>:default (e.g. codex:default) or pick a model name.`,
      );
    }

    const modelNeedle = parsed.model;
    const exactMatches = discovery.choices.filter(
      (c): c is UnifiedModelChoice & { id: string } => c.id === modelNeedle,
    );
    if (exactMatches.length === 1) {
      const match = exactMatches[0]!;
      resolved.push({ cli: match.cli, model: match.id, label: match.label });
      continue;
    }
    if (exactMatches.length > 1) {
      const optionsText = exactMatches.map((m) => `${m.cli}:${m.id}`).join(', ');
      throw new Error(
        `Model "${raw}" is available on multiple CLIs (${optionsText}). Prefix with <cli>: to disambiguate.`,
      );
    }

    const needleLower = modelNeedle.toLowerCase();
    const fuzzySeen = new Set<string>();
    const fuzzyMatches: Array<UnifiedModelChoice & { id: string }> = [];
    for (const choice of discovery.choices) {
      if (choice.id === null) continue;
      if (
        choice.id.toLowerCase().includes(needleLower) ||
        choice.label.toLowerCase().includes(needleLower)
      ) {
        const key = `${choice.cli}:${choice.id}`;
        if (!fuzzySeen.has(key)) {
          fuzzySeen.add(key);
          fuzzyMatches.push(choice as UnifiedModelChoice & { id: string });
        }
      }
    }

    if (fuzzyMatches.length === 1) {
      const match = fuzzyMatches[0]!;
      resolved.push({ cli: match.cli, model: match.id, label: match.label });
      continue;
    }
    if (fuzzyMatches.length > 1) {
      const optionsText = fuzzyMatches.map((m) => `${m.cli}:${m.id}`).join(', ');
      throw new Error(
        `Model "${raw}" matches multiple discovered models (${optionsText}). Specify an exact <cli>:<model>.`,
      );
    }

    const inferredCli = inferCliForModel(
      modelNeedle,
      discovery.installedClis,
      discovery.choices,
    );
    if (inferredCli) {
      resolved.push({ cli: inferredCli, model: modelNeedle });
      continue;
    }

    const installedText =
      discovery.installedClis.length > 0
        ? discovery.installedClis.join(', ')
        : 'none detected';
    throw new Error(
      `Could not match "${raw}" to any installed CLI (${installedText}). Specify <cli>:<model> (for example codex:${modelNeedle}).`,
    );
  }

  return deduplicateRosterEntries(resolved);
}

/**
 * Build an ephemeral SwarmConfig defining one collaborative worker per selected model,
 * preserving project git/verify/triage settings from `baseConfig` without requiring `swarm.yaml`.
 */
export function buildAdHocSwarmConfig(
  baseConfig: SwarmConfig,
  entries: readonly RosterEntry[],
): { config: SwarmConfig; agentNames: string[] } {
  const unique = deduplicateRosterEntries(entries);
  if (unique.length === 0) {
    throw new Error('Specify at least one model entry to build a swarm roster.');
  }

  const usedNames = new Set<string>();
  const usedSlugs = new Set<string>();
  const agents: Record<string, AgentConfig> = {};
  const agentNames: string[] = [];

  for (const entry of unique) {
    const rawBase = entry.model
      ? `${entry.cli}-${sanitizeGitSlug(entry.model)}`
      : entry.cli;
    const trimmedBase = rawBase.slice(0, 48).replace(/-+$/, '') || entry.cli;
    let candidate = trimmedBase;
    let suffix = 2;
    while (usedNames.has(candidate) || usedSlugs.has(sanitizeGitSlug(candidate))) {
      const tag = `-${suffix}`;
      candidate = `${trimmedBase.slice(0, Math.max(1, 48 - tag.length)).replace(/-+$/, '')}${tag}`;
      suffix += 1;
    }
    usedNames.add(candidate);
    usedSlugs.add(sanitizeGitSlug(candidate));
    agentNames.push(candidate);

    agents[candidate] = {
      cli: entry.cli,
      ...(entry.model ? { model: entry.model } : {}),
      role: AD_HOC_COLLABORATIVE_ROLE,
      stage: 'work',
      timeout_ms: 30 * 60 * 1000,
      permissions: 'read-write',
      driver: 'auto',
      args: [],
    };
  }

  return {
    agentNames,
    config: {
      version: 1,
      default_agent: agentNames[0] ?? baseConfig.default_agent,
      triage: baseConfig.triage,
      agents,
      git: baseConfig.git,
      verify: baseConfig.verify,
    },
  };
}

function firstEntryForCli(
  cli: BuiltinCliProvider,
  choices: readonly UnifiedModelChoice[],
): RosterEntry {
  const concrete = choices.find((c) => c.cli === cli && c.id !== null);
  if (concrete && concrete.id !== null) {
    return { cli, model: concrete.id, label: concrete.label };
  }
  return { cli, model: null, label: `${cli} default` };
}

/** Build host-ordered model choices and ready-to-pick presets (`last`, `external`, `all`, `recent`). */
export function buildRosterOptions(input: {
  host?: HostCliIdentity;
  discovery: UnifiedModelDiscovery;
  history: RosterHistory;
}): {
  availableModels: AnnotatedModelChoice[];
  presets: RosterPreset[];
} {
  const hostCli =
    input.host && input.host !== 'standalone' ? input.host : undefined;

  const annotated: AnnotatedModelChoice[] = input.discovery.choices.map((choice) => ({
    ...choice,
    spec: formatRosterEntrySpec({ cli: choice.cli, model: choice.id }),
    isHostCli: Boolean(hostCli && choice.cli === hostCli),
  }));

  const availableModels = hostCli
    ? [
        ...annotated.filter((item) => !item.isHostCli),
        ...annotated.filter((item) => item.isHostCli),
      ]
    : annotated;

  const presets: RosterPreset[] = [];
  const seenPresetIds = new Set<string>();

  if (input.history.lastUsed) {
    seenPresetIds.add(input.history.lastUsed.id);
    presets.push({
      id: 'last',
      label: `Last used: ${input.history.lastUsed.label}`,
      specs: input.history.lastUsed.specs,
      entries: input.history.lastUsed.entries,
      recommended: true,
    });
  }

  if (hostCli) {
    const externalClis = input.discovery.installedClis.filter((cli) => cli !== hostCli);
    if (externalClis.length >= 2) {
      const entries = externalClis.map((cli) =>
        firstEntryForCli(cli, input.discovery.choices),
      );
      const canonical = canonicalRosterId(entries);
      if (!seenPresetIds.has(canonical)) {
        seenPresetIds.add(canonical);
        presets.push({
          id: 'external',
          label: `Other CLIs (${externalClis.length}): ${formatRosterLabel(entries)}`,
          specs: entries.map(formatRosterEntrySpec),
          entries,
        });
      }
    }
  }

  if (input.discovery.installedClis.length >= 2) {
    const entries = input.discovery.installedClis.map((cli) =>
      firstEntryForCli(cli, input.discovery.choices),
    );
    const canonical = canonicalRosterId(entries);
    if (!seenPresetIds.has(canonical)) {
      seenPresetIds.add(canonical);
      presets.push({
        id: 'all',
        label: `All installed CLIs (${input.discovery.installedClis.length}): ${formatRosterLabel(entries)}`,
        specs: entries.map(formatRosterEntrySpec),
        entries,
      });
    }
  }

  let recentIndex = 0;
  for (const saved of input.history.recent) {
    if (seenPresetIds.has(saved.id)) continue;
    seenPresetIds.add(saved.id);
    recentIndex += 1;
    presets.push({
      id: `recent-${recentIndex}`,
      label: `Recent: ${saved.label}`,
      specs: saved.specs,
      entries: saved.entries,
    });
    if (recentIndex >= 2) break;
  }

  return { availableModels, presets };
}
