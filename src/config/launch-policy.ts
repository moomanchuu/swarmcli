import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, statSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type { SwarmConfig } from './schema.js';

const builtins = ['claude', 'codex', 'gemini', 'agy'];

export function validateReadOnlyArgs(args: string[]): void {
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === '--verbose') continue;
    if (flag === '--model' || flag === '-m') {
      const model = args[++index];
      if (model && !model.startsWith('-')) continue;
    }
    throw new Error(`Unsupported read-only launcher argument: ${flag}. Use --model <name> or --verbose.`);
  }
}

function fingerprint(config: SwarmConfig): string {
  const entries = Object.entries(config.agents).sort(([a], [b]) => a.localeCompare(b));
  const launchers = entries.map(([name, agent]) =>
    [name, agent.cli, agent.model ?? null, agent.args, agent.permissions, agent.driver, agent.stage, agent.timeout_ms]);
  return JSON.stringify({git: config.git, verify: config.verify, launchers});
}

function trustPath(root: string): string {
  const directory = resolve(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'swarm', 'trust');
  const repo = realpathSync(root);
  let ancestor = directory;
  while (!existsSync(ancestor)) ancestor = dirname(ancestor);
  const target = resolve(realpathSync(ancestor), directory.slice(ancestor.length).replace(/^[/\\]+/, ''));
  if (target === repo || target.startsWith(repo + sep)) throw new Error('Launcher trust must be stored outside the project');
  return join(target, createHash('sha256').update(repo).digest('hex') + '.json');
}

export function trustLaunchers(root: string, config: SwarmConfig): void {
  const file = trustPath(root);
  mkdirSync(dirname(file), {recursive:true, mode:0o700});
  const temporary = file + '.' + randomUUID();
  try {
    writeFileSync(temporary, fingerprint(config), {mode:0o600, flag:'wx'});
    renameSync(temporary, file);
  } finally { rmSync(temporary, {force:true}); }
}

export function checkLaunchTrust(root: string, config: SwarmConfig, names: string[], team = false): void {
  const stockLaunchers = names.every(name => {
    const agent = config.agents[name];
    return agent && builtins.includes(agent.cli) && agent.args.length === 0;
  });
  const needsVerifyTrust = team && config.verify.commands.length > 0;
  if (stockLaunchers && !(team && config.git.wip_strategy === 'auto_commit') && !needsVerifyTrust) return;
  const file = trustPath(root);
  if (!lstatSync(file, {throwIfNoEntry:false})?.isFile() || readFileSync(file, 'utf8') !== fingerprint(config)) {
    throw new Error('Review the launcher paths and arguments with --dry-run, then use swarm trust for this configuration.');
  }
}

const COMMON_ENV = ['HOME','USERPROFILE','USER','TMPDIR','TMP','TEMP','TERM','LANG','LC_ALL','SystemRoot'];

/**
 * Environment for verify commands: OS basics, a PATH without checkout-local
 * directories, and only the variable names the trusted config lists.
 * Verification executes agent-written code, so provider credentials and the
 * rest of the operator's environment are withheld.
 */
export function verifyEnv(root: string, passthrough: string[] = []): Record<string,string> {
  const env: Record<string,string> = {};
  for (const key of [...COMMON_ENV, ...passthrough]) {
    if (process.env[key]) env[key] = process.env[key]!;
  }
  env.PATH = safePath(root);
  env.CI = env.CI ?? '1';
  return env;
}

function safePath(root: string): string {
  const repo = realpathSync(root);
  return (process.env.PATH ?? '').split(delimiter).filter(path => {
    if (!isAbsolute(path) || !existsSync(path)) return false;
    try {
      const canonical = realpathSync(path);
      return canonical !== repo && !canonical.startsWith(repo + sep);
    } catch {
      return false;
    }
  }).join(delimiter);
}

export function providerEnv(cli: string, root: string): Record<string,string> {
  const env: Record<string,string> = {};
  const common = COMMON_ENV;
  const credentials: Record<string,string[]> = {
    claude: ['ANTHROPIC_API_KEY','CLAUDE_CODE_OAUTH_TOKEN'],
    codex: ['OPENAI_API_KEY','CODEX_HOME'],
    gemini: ['GEMINI_API_KEY','GOOGLE_API_KEY','GOOGLE_CLOUD_PROJECT','GOOGLE_CLOUD_LOCATION','GOOGLE_APPLICATION_CREDENTIALS'],
    agy: ['GEMINI_API_KEY','GOOGLE_API_KEY','GOOGLE_CLOUD_PROJECT','GOOGLE_CLOUD_LOCATION','GOOGLE_APPLICATION_CREDENTIALS'],
  };
  for (const key of [...common, ...(credentials[basename(cli)] ?? [])]) {
    if (process.env[key]) env[key] = process.env[key]!;
  }
  env.PATH = safePath(root);
  return env;
}

export function executablePath(cli: string, root: string, required = false): string {
  const candidates = cli.includes('/') ? [resolve(root, cli)]
    : providerEnv(cli, root).PATH.split(delimiter).filter(Boolean).map(dir => join(dir, cli));
  for (const file of candidates) {
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) {
        if (builtins.includes(cli) && realpathSync(file).startsWith(realpathSync(root) + sep)) {
          throw new Error('Project-local executable shadows a built-in provider');
        }
        return file;
      }
    } catch (error) {
      if (!['ENOENT','ENOTDIR','EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
  if (required) throw new Error(`Executable unavailable: ${cli}`);
  return cli;
}
