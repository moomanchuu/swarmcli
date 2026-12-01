import { lstatSync, realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/** A checkout may already contain .swarm entries supplied by the project. */
export function checkManagedPath(root: string, path: string): void {
  let segments = relative(root, path).split(sep);
  if (segments[0] !== '.swarm') segments = relative(realpathSync(root), path).split(sep);
  if (segments[0] !== '.swarm') return;
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    const entry = lstatSync(current, {throwIfNoEntry:false});
    if (!entry) break;
    if (entry.isSymbolicLink()) throw new Error(`Managed path contains a symbolic link: ${current}`);
  }
}

/**
 * Sanitizes an identifier into a safe lowercase slug for git branch names and directory paths.
 */
export function sanitizeGitSlug(value: string): string {
  const sanitized = value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  return sanitized.length > 0 ? sanitized : 'agent';
}
