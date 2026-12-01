import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  statSync,
  writeSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { checkManagedPath } from '../config/managed-path.js';
import type { AgentEvent } from '../drivers/types.js';

export type LoggedAgentEvent =
  | AgentEvent
  | {
      type: 'meta';
      agentName: string;
      message: string;
      timestamp: string;
    };

function sanitizeLogSegment(value: string): string {
  const cleaned = value
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return 'default';
  }
  return cleaned;
}

/**
 * Resolve `.swarm/logs/<runId>/<agent>.jsonl` inside `repoRoot` and validate
 * via `checkManagedPath` so symlinks cannot redirect logs outside the repo.
 */
export function resolveAgentLogPath(
  repoRoot: string,
  runId: string,
  agentName: string,
): string {
  const root = resolve(repoRoot);
  const logPath = join(
    root,
    '.swarm',
    'logs',
    sanitizeLogSegment(runId),
    `${sanitizeLogSegment(agentName)}.jsonl`,
  );
  checkManagedPath(root, logPath);
  return logPath;
}

/**
 * Synchronous, line-flushed JSONL event logger so an abrupt `Ctrl+C` (`SIGINT`)
 * or process crash never drops buffered diagnostic events.
 */
export class CrashSafeEventLogger {
  readonly logPath: string;
  private fd: number | null;

  constructor(logPath: string) {
    this.logPath = logPath;
    mkdirSync(dirname(logPath), { recursive: true });
    this.fd = openSync(logPath, 'a', 0o600);
  }

  append(event: LoggedAgentEvent): void {
    if (this.fd === null) {
      return;
    }
    try {
      writeSync(this.fd, `${JSON.stringify(event)}\n`, null, 'utf8');
    } catch {
      // Never crash the runner if diagnostic disk logging hits a transient error.
    }
  }

  close(): void {
    if (this.fd === null) {
      return;
    }
    const handle = this.fd;
    this.fd = null;
    try {
      closeSync(handle);
    } catch {
      // Ignore already-closed fd.
    }
  }
}

export interface ReadAgentLogOptions {
  maxBytes?: number;
  maxLines?: number;
}

/**
 * Read parsed events from a `.jsonl` agent log, reading at most `maxBytes`
 * from the tail and tolerating missing files or a truncated final line.
 */
export function readAgentLog(
  logPath: string,
  options: ReadAgentLogOptions = {},
): LoggedAgentEvent[] {
  if (!existsSync(logPath)) {
    return [];
  }

  const maxBytes = options.maxBytes ?? 512 * 1024;
  const maxLines = options.maxLines ?? 2000;
  const stats = statSync(logPath);
  if (stats.size === 0) {
    return [];
  }

  const startOffset = Math.max(0, stats.size - maxBytes);
  const bytesToRead = stats.size - startOffset;
  const buffer = Buffer.allocUnsafe(bytesToRead);

  const fd = openSync(logPath, 'r');
  try {
    let totalRead = 0;
    while (totalRead < bytesToRead) {
      const n = readSync(fd, buffer, totalRead, bytesToRead - totalRead, startOffset + totalRead);
      if (n <= 0) {
        break;
      }
      totalRead += n;
    }
  } finally {
    closeSync(fd);
  }

  let text = buffer.toString('utf8');
  // If we seeked into the middle of the file, drop the partial first line.
  if (startOffset > 0) {
    const firstNewline = text.indexOf('\n');
    text = firstNewline >= 0 ? text.slice(firstNewline + 1) : '';
  }

  const lines = text.split('\n').filter((line) => line.trim().length > 0);
  const tail = lines.slice(-maxLines);
  const events: LoggedAgentEvent[] = [];

  for (const line of tail) {
    try {
      const parsed = JSON.parse(line) as LoggedAgentEvent;
      if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') {
        events.push(parsed);
      }
    } catch {
      // Tolerate truncated trailing JSON line from an abrupt crash/kill.
    }
  }

  return events;
}
