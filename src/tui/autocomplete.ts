import { readdirSync, type Dirent } from 'node:fs';
import { join } from 'node:path';

export interface SlashCommandSpec {
  name: string;
  usage: string;
  description: string;
}

export const SLASH_COMMAND_SPECS: readonly SlashCommandSpec[] = [
  { name: '/swarm', usage: '/swarm <task>', description: 'Launch multi-agent team across isolated worktrees' },
  { name: '/solo', usage: '/solo <task>', description: 'Run task with default solo agent' },
  { name: '/model', usage: '/model [agent] [model|default]', description: 'Open model picker or set an agent model' },
  { name: '/diff', usage: '/diff', description: 'Show unified cross-agent diff & merge readiness' },
  { name: '/verify', usage: '/verify [runId]', description: 'Run verification commands (CLI: swarm verify)' },
  { name: '/board', usage: '/board', description: 'Open shared Blackboard panel' },
  { name: '/doctor', usage: '/doctor [status|stop|fix]', description: 'Inspect run health, loops, or stop stuck agents' },
  { name: '/approve', usage: '/approve [perm-id]', description: 'Approve pending agent permission prompt' },
  { name: '/deny', usage: '/deny [perm-id]', description: 'Deny pending agent permission prompt' },
  { name: '/resolve', usage: '/resolve <id> <answer>', description: 'Resolve an open user escalation' },
  { name: '/clear', usage: '/clear', description: 'Clear the activity stream feed' },
  { name: '/help', usage: '/help', description: 'Show TUI commands and keybindings' },
  { name: '/exit', usage: '/exit', description: 'Cancel active run (if any) and exit TUI' },
];

export interface AutocompleteSuggestion {
  insertValue: string;
  label: string;
  description: string;
  kind: 'command' | 'file';
}

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.swarm',
  'dist',
  'coverage',
  '.next',
]);

/**
 * Suggest matching slash commands while typing a leading `/command` token.
 */
export function getSlashSuggestions(
  input: string,
  maxResults = 6,
): AutocompleteSuggestion[] {
  if (!input.startsWith('/') || /\s/.test(input)) {
    return [];
  }
  const query = input.toLowerCase();
  const matches = SLASH_COMMAND_SPECS.filter((spec) =>
    spec.name.toLowerCase().startsWith(query),
  );
  return matches.slice(0, maxResults).map((spec) => ({
    insertValue: `${spec.name} `,
    label: spec.usage,
    description: spec.description,
    kind: 'command' as const,
  }));
}

/**
 * Collect up to `maxFiles` POSIX-normalized relative file paths in `repoRoot`,
 * skipping noisy build/VCS/runtime directories.
 */
export function listRepoFiles(repoRoot: string, maxFiles = 800): string[] {
  const results: string[] = [];
  const stack: Array<{ absDir: string; relPrefix: string }> = [
    { absDir: repoRoot, relPrefix: '' },
  ];

  while (stack.length > 0 && results.length < maxFiles) {
    const current = stack.pop()!;
    let entries: Dirent[];
    try {
      entries = readdirSync(current.absDir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (IGNORED_DIRS.has(entry.name)) continue;
      const rel = current.relPrefix ? `${current.relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        stack.push({ absDir: join(current.absDir, entry.name), relPrefix: rel });
      } else if (entry.isFile()) {
        results.push(rel);
      }
    }
  }

  return results.sort((a, b) => a.localeCompare(b));
}

/**
 * Detect a trailing `@query` token and rank matching repository file paths.
 */
export function getAtFileSuggestions(
  input: string,
  files: string[],
  maxResults = 6,
): { tokenStart: number; query: string; suggestions: AutocompleteSuggestion[] } | null {
  const match = /(?:^|\s)@([^\s@]*)$/.exec(input);
  if (!match) {
    return null;
  }
  const query = match[1] ?? '';
  const tokenStart = match.index + (match[0].length - query.length - 1);
  const needle = query.toLowerCase();

  const scored: Array<{ file: string; score: number }> = [];
  for (const file of files) {
    const lower = file.toLowerCase();
    if (!needle) {
      scored.push({ file, score: 0 });
      continue;
    }
    const base = lower.split('/').pop() ?? lower;
    if (lower.startsWith(needle)) {
      scored.push({ file, score: 3 });
    } else if (base.startsWith(needle)) {
      scored.push({ file, score: 2 });
    } else if (lower.includes(needle)) {
      scored.push({ file, score: 1 });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
  const suggestions = scored.slice(0, maxResults).map(({ file }) => ({
    insertValue: `@${file} `,
    label: `@${file}`,
    description: file,
    kind: 'file' as const,
  }));

  return { tokenStart, query, suggestions };
}

/**
 * Apply an autocomplete suggestion to `input` at `tokenStart` (default 0 for slash commands).
 */
export function applyAutocomplete(
  input: string,
  suggestion: AutocompleteSuggestion,
  tokenStart = 0,
): string {
  if (suggestion.kind === 'command') {
    return suggestion.insertValue;
  }
  const prefix = input.slice(0, Math.max(0, tokenStart));
  return `${prefix}${suggestion.insertValue}`;
}
