import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { basename, delimiter, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const BUILTIN_CLI_PROVIDERS = ['claude', 'codex', 'agy', 'gemini'] as const;
export type BuiltinCliProvider = (typeof BUILTIN_CLI_PROVIDERS)[number];

export interface ModelOption {
  id: string;
  label: string;
  description: string;
}

export interface DiscoveredModels {
  provider: string;
  cli: string;
  source: 'cli' | 'help' | 'none';
  models: ModelOption[];
  error?: string;
}

export interface DiscoverModelsOptions {
  timeoutMs?: number;
  refresh?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface UnifiedModelChoice {
  id: string | null;
  cli: BuiltinCliProvider;
  label: string;
  description: string;
  source: 'cli' | 'help' | 'default';
}

export interface UnifiedModelDiscovery {
  installedClis: BuiltinCliProvider[];
  choices: UnifiedModelChoice[];
  byCli: Record<string, DiscoveredModels>;
}

const ANSI_ESCAPE_RE =
  /(?:\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)|\x1B\[[0-?]*[ -/]*[@-~]|\x1B[@-Z\\-_])/g;

const CLEAR_MODEL_KEYWORDS = new Set(['', 'default', 'reset', 'unset', 'none']);

const discoveryCache = new Map<string, DiscoveredModels>();

/** Clear the in-process CLI model discovery cache. */
export function clearDiscoveredModelsCache(): void {
  discoveryCache.clear();
}

/** Normalize a CLI binary name or path to its lowercase provider identifier. */
export function normalizeProviderName(cli: string): string {
  return basename(cli)
    .toLowerCase()
    .replace(/\.(exe|cmd|bat)$/i, '');
}

/** Return true when `value` represents clearing an explicit model back to CLI default. */
export function isClearModelKeyword(value: string): boolean {
  return CLEAR_MODEL_KEYWORDS.has(value.trim().toLowerCase());
}

/** Validate a model identifier, rejecting empty values, leading `-`, whitespace, or control chars. */
export function validateModelName(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error('Model name must not be empty.');
  }
  if (trimmed.startsWith('-') || /[\s\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error(
      `Invalid model name "${trimmed}". Model must not start with "-" or contain whitespace or control characters.`,
    );
  }
  return trimmed;
}

/** Normalize a model input (`null`/clear keyword -> `undefined`, otherwise validated string). */
export function normalizeModelSetting(value: string | null | undefined): string | undefined {
  if (value === undefined || value === null || isClearModelKeyword(value)) {
    return undefined;
  }
  return validateModelName(value);
}

/** Build `['--model', model]` unless unset or already overridden in `extraArgs`. */
export function agentModelArgs(
  model: string | undefined,
  extraArgs: readonly string[] = [],
): string[] {
  if (!model) return [];
  if (extraArgs.some((arg) => arg === '--model' || arg === '-m' || arg.startsWith('--model='))) {
    return [];
  }
  return ['--model', validateModelName(model)];
}

/** Parse `codex debug models` JSON output into visible, priority-sorted model options. */
export function parseCodexDebugModelsOutput(raw: string): ModelOption[] {
  const start = raw.indexOf('{');
  if (start === -1) return [];
  const parsed: unknown = JSON.parse(raw.slice(start));
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { models?: unknown }).models)) {
    return [];
  }
  const entries = (parsed as { models: unknown[] }).models
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .filter((item) => typeof item.slug === 'string' && item.slug.trim().length > 0 && item.visibility !== 'hide');

  entries.sort((a, b) => {
    const pa = typeof a.priority === 'number' && Number.isFinite(a.priority) ? a.priority : Number.MAX_SAFE_INTEGER;
    const pb = typeof b.priority === 'number' && Number.isFinite(b.priority) ? b.priority : Number.MAX_SAFE_INTEGER;
    return pa - pb;
  });

  const seen = new Set<string>();
  const results: ModelOption[] = [];
  for (const item of entries) {
    const id = String(item.slug).trim();
    if (seen.has(id)) continue;
    seen.add(id);
    const label =
      typeof item.display_name === 'string' && item.display_name.trim().length > 0
        ? item.display_name.trim()
        : id;
    const description =
      typeof item.description === 'string' ? item.description.trim() : '';
    results.push({ id, label, description });
  }
  return results;
}

/** Parse `agy models` stdout, stripping ANSI codes and spinner `\r` frames. */
export function parseAgyModelsOutput(raw: string): ModelOption[] {
  const clean = raw.replace(ANSI_ESCAPE_RE, '');
  const seen = new Set<string>();
  const results: ModelOption[] = [];

  for (const rawLine of clean.split('\n')) {
    const segments = rawLine.split('\r');
    let line = '';
    for (let i = segments.length - 1; i >= 0; i--) {
      const candidate = segments[i]!.trim();
      if (candidate.length > 0) {
        line = candidate;
        break;
      }
    }
    if (!line) continue;
    if (/^(?:ERROR:|WARN(?:ING)?:|Failed|Usage:|Flags:|Fetching\b|[IWEF]\d{4}\b)/i.test(line)) {
      continue;
    }
    const match = /^([a-zA-Z0-9][a-zA-Z0-9._:/-]*)(?:\t+|\s{2,})(.+)$/.exec(line);
    if (!match) continue;
    const id = match[1]!.trim();
    const label = match[2]!.trim();
    if (!id || !label || seen.has(id)) continue;
    seen.add(id);
    results.push({ id, label, description: id });
  }

  return results;
}

/** Parse `--model <model>` alias examples from `claude --help`. */
export function parseClaudeHelpModelAliases(raw: string): ModelOption[] {
  const lines = raw.split(/\r?\n/);
  const block: string[] = [];
  let collecting = false;

  for (const line of lines) {
    if (!collecting) {
      if (/^\s+--model(?:\s|<|,|$)/.test(line)) {
        collecting = true;
        block.push(line);
      }
      continue;
    }
    if (!line.trim() || /^\s+-[a-zA-Z-]/.test(line) || /^[A-Za-z].*:$/.test(line)) {
      break;
    }
    block.push(line);
  }

  if (block.length === 0) return [];
  const text = block.join(' ');
  const egMatch = /\(e\.g\.?\s*([^)]+)\)/i.exec(text);
  const searchSpace = egMatch ? egMatch[1]! : text;

  const seen = new Set<string>();
  const results: ModelOption[] = [];
  for (const match of searchSpace.matchAll(/['"]([a-zA-Z0-9._-]+)['"]/g)) {
    const alias = match[1]!.trim();
    if (!alias || seen.has(alias)) continue;
    seen.add(alias);
    results.push({
      id: alias,
      label: alias,
      description: 'Claude CLI model alias',
    });
  }
  return results;
}

/**
 * Discover available models dynamically from the user's installed CLI binary.
 * Never throws; failures are returned in `error` with an empty `models` list.
 */
export async function discoverModelsForCli(
  cli: string,
  options: DiscoverModelsOptions = {},
): Promise<DiscoveredModels> {
  const provider = normalizeProviderName(cli);
  const useCache = !options.refresh && !options.env;
  if (useCache) {
    const cached = discoveryCache.get(cli);
    if (cached) return cached;
  }

  const env = options.env ?? process.env;
  let result: DiscoveredModels;

  try {
    if (provider === 'codex') {
      const { stdout } = await execFileAsync(cli, ['debug', 'models'], {
        timeout: options.timeoutMs ?? 15_000,
        maxBuffer: 8 * 1024 * 1024,
        env,
        encoding: 'utf8',
      });
      result = {
        provider,
        cli,
        source: 'cli',
        models: parseCodexDebugModelsOutput(stdout),
      };
    } else if (provider === 'agy') {
      const { stdout } = await execFileAsync(cli, ['models'], {
        timeout: options.timeoutMs ?? 35_000,
        maxBuffer: 2 * 1024 * 1024,
        env,
        encoding: 'utf8',
      });
      result = {
        provider,
        cli,
        source: 'cli',
        models: parseAgyModelsOutput(stdout),
      };
    } else if (provider === 'claude') {
      const { stdout } = await execFileAsync(cli, ['--help'], {
        timeout: options.timeoutMs ?? 5_000,
        maxBuffer: 1024 * 1024,
        env,
        encoding: 'utf8',
      });
      result = {
        provider,
        cli,
        source: 'help',
        models: parseClaudeHelpModelAliases(stdout),
      };
    } else {
      result = { provider, cli, source: 'none', models: [] };
    }
  } catch (error) {
    result = {
      provider,
      cli,
      source: 'none',
      models: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }

  if (useCache) {
    discoveryCache.set(cli, result);
  }
  return result;
}

/** Detect which built-in CLI harnesses are installed and executable on PATH. */
export function detectInstalledClis(
  options: { env?: NodeJS.ProcessEnv } = {},
): BuiltinCliProvider[] {
  const pathValue = options.env?.PATH ?? process.env.PATH ?? '';
  const dirs = pathValue.split(delimiter).filter(Boolean);
  const installed: BuiltinCliProvider[] = [];

  for (const provider of BUILTIN_CLI_PROVIDERS) {
    const found = dirs.some((dir) => {
      const candidate = join(dir, provider);
      try {
        accessSync(candidate, constants.X_OK);
        return statSync(candidate).isFile();
      } catch {
        return false;
      }
    });
    if (found) installed.push(provider);
  }
  return installed;
}

/** Parse `<cli>:<model>` or plain `<model>` / `"default"` into normalized parts. */
export function parseQualifiedModelInput(raw: string): {
  cli?: BuiltinCliProvider;
  model: string | null;
} {
  const trimmed = raw.trim();
  const match = /^(claude|codex|agy|gemini):(.*)$/i.exec(trimmed);
  if (match) {
    const cli = match[1]!.toLowerCase() as BuiltinCliProvider;
    return { cli, model: normalizeModelSetting(match[2]!) ?? null };
  }
  return { model: normalizeModelSetting(trimmed) ?? null };
}

/** Infer the best installed CLI harness for an unqualified model identifier. */
export function inferCliForModel(
  modelId: string,
  installedClis: readonly BuiltinCliProvider[],
  choices: readonly UnifiedModelChoice[],
): BuiltinCliProvider | undefined {
  const exactClis = [
    ...new Set(choices.filter((c) => c.id === modelId).map((c) => c.cli)),
  ];
  if (exactClis.length === 1) {
    return exactClis[0];
  }
  if (/^gemini/i.test(modelId)) {
    if (installedClis.includes('agy')) return 'agy';
    if (installedClis.includes('gemini')) return 'gemini';
  }
  if (/^(?:claude|opus|sonnet|haiku|fable)/i.test(modelId)) {
    if (installedClis.includes('claude')) return 'claude';
    if (installedClis.includes('agy')) return 'agy';
  }
  if (/^(?:gpt|o[1-9]|codex)/i.test(modelId)) {
    if (installedClis.includes('codex')) return 'codex';
  }
  if (installedClis.length === 1) {
    return installedClis[0];
  }
  return undefined;
}

/**
 * Discover available models across all installed built-in CLIs in parallel and
 * return a unified model-first list tagged with each CLI harness.
 */
export async function discoverAllInstalledModels(
  options: DiscoverModelsOptions & { providers?: readonly BuiltinCliProvider[] } = {},
): Promise<UnifiedModelDiscovery> {
  const installedClis = options.providers
    ? [...options.providers]
    : detectInstalledClis({ env: options.env });
  const results = await Promise.all(
    installedClis.map((cli) => discoverModelsForCli(cli, options)),
  );
  const byCli: Record<string, DiscoveredModels> = {};
  const choices: UnifiedModelChoice[] = [];

  for (let i = 0; i < installedClis.length; i += 1) {
    const cli = installedClis[i]!;
    const res = results[i]!;
    byCli[cli] = res;
    for (const model of res.models) {
      choices.push({
        id: model.id,
        cli,
        label: model.label,
        description: model.description,
        source: res.source === 'help' ? 'help' : 'cli',
      });
    }
  }

  for (const cli of installedClis) {
    choices.push({
      id: null,
      cli,
      label: 'CLI default',
      description: `Let ${cli} choose its default model`,
      source: 'default',
    });
  }

  return { installedClis, choices, byCli };
}
