import { spawn } from 'node:child_process';
import { executablePath, verifyEnv } from '../config/launch-policy.js';
import type { VerifyCommand } from '../config/schema.js';

export interface VerifyStepResult {
  name: string;
  command: string;
  args: string[];
  exitCode: number | null;
  signal: string | null;
  passed: boolean;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
}

export interface WorktreeVerificationResult {
  agentName: string;
  worktreePath: string;
  passed: boolean;
  steps: VerifyStepResult[];
  summary: string;
}

export interface RunVerificationOptions {
  agentName: string;
  worktreePath: string;
  repoRoot?: string;
  commands: VerifyCommand[];
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Extra environment variable names to pass through (from `verify.env`). */
  passEnv?: string[];
}

const MAX_OUTPUT_CHARS = 32_768;
// After the step's leader exits, stragglers that keep stdout/stderr open must
// not hold verification forever.
const STREAM_DRAIN_GRACE_MS = 2_000;

function appendBounded(existing: string, chunk: string): string {
  const merged = existing + chunk;
  return merged.length > MAX_OUTPUT_CHARS
    ? merged.slice(merged.length - MAX_OUTPUT_CHARS)
    : merged;
}

async function runSingleCommand(
  cmd: VerifyCommand,
  worktreePath: string,
  repoRoot: string,
  timeoutMs: number,
  env: Record<string, string>,
  parentSignal?: AbortSignal,
): Promise<VerifyStepResult> {
  const startedAt = Date.now();
  const resolvedCommand = executablePath(cmd.command, repoRoot, true);
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = parentSignal
    ? AbortSignal.any([parentSignal, timeoutSignal])
    : timeoutSignal;

  return new Promise<VerifyStepResult>((resolve) => {
    if (combinedSignal.aborted) {
      resolve({
        name: cmd.name,
        command: resolvedCommand,
        args: cmd.args,
        exitCode: null,
        signal: null,
        passed: false,
        timedOut: timeoutSignal.aborted,
        durationMs: Date.now() - startedAt,
        stdout: '',
        stderr: timeoutSignal.aborted
          ? `Verification step "${cmd.name}" timed out before starting`
          : 'Verification aborted',
      });
      return;
    }

    const child = spawn(resolvedCommand, cmd.args, {
      cwd: worktreePath,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout = appendBounded(stdout, chunk);
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = appendBounded(stderr, chunk);
    });

    const terminateChild = () => {
      if (settled || !child.pid) {
        return;
      }
      try {
        if (process.platform !== 'win32') {
          process.kill(-child.pid, 'SIGTERM');
        } else {
          child.kill('SIGTERM');
        }
      } catch {
        // Process may already have exited.
      }
      killTimer = setTimeout(() => {
        if (settled || !child.pid) {
          return;
        }
        try {
          if (process.platform !== 'win32') {
            process.kill(-child.pid, 'SIGKILL');
          } else {
            child.kill('SIGKILL');
          }
        } catch {
          // Ignore already-exited errors.
        }
      }, 500);
      killTimer.unref();
    };

    combinedSignal.addEventListener('abort', terminateChild, { once: true });

    const finish = (exitCode: number | null, signal: string | null) => {
      if (settled) {
        return;
      }
      settled = true;
      combinedSignal.removeEventListener('abort', terminateChild);
      if (killTimer) {
        clearTimeout(killTimer);
      }
      const timedOut = timeoutSignal.aborted;
      const passed = !timedOut && !parentSignal?.aborted && exitCode === 0;
      resolve({
        name: cmd.name,
        command: resolvedCommand,
        args: cmd.args,
        exitCode,
        signal,
        passed,
        timedOut,
        durationMs: Date.now() - startedAt,
        stdout,
        stderr,
      });
    };

    child.once('error', (error) => {
      stderr = appendBounded(stderr, error.message);
      finish(1, null);
    });

    child.once('close', (code, signal) => {
      finish(code, signal);
    });

    child.once('exit', (code, signal) => {
      // Reap anything the step left behind in its process group, then stop
      // waiting for pipes held open by processes that escaped the group.
      if (process.platform !== 'win32' && child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* group already gone */ }
      }
      setTimeout(() => {
        if (settled) return;
        child.stdout.destroy();
        child.stderr.destroy();
        stderr = appendBounded(stderr, '\n[swarm] output streams still open after exit; stopped waiting');
        finish(code, signal);
      }, STREAM_DRAIN_GRACE_MS).unref();
    });
  });
}

/**
 * Execute configured verification commands sequentially inside an agent's worktree
 * without shell interpolation, capturing bounded stdout/stderr per step.
 */
export async function runWorktreeVerification(
  options: RunVerificationOptions,
): Promise<WorktreeVerificationResult> {
  const repoRoot = options.repoRoot ?? options.worktreePath;
  const timeoutMs = options.timeoutMs ?? 5 * 60 * 1000;
  const steps: VerifyStepResult[] = [];
  const env = verifyEnv(repoRoot, options.passEnv);

  for (const cmd of options.commands) {
    let step: VerifyStepResult;
    try {
      step = await runSingleCommand(
        cmd,
        options.worktreePath,
        repoRoot,
        timeoutMs,
        env,
        options.signal,
      );
    } catch (error) {
      step = {
        name: cmd.name,
        command: cmd.command,
        args: cmd.args,
        exitCode: 1,
        signal: null,
        passed: false,
        timedOut: false,
        durationMs: 0,
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
      };
    }

    steps.push(step);
    if (!step.passed) {
      const reason = step.timedOut
        ? `timed out after ${timeoutMs}ms`
        : `exited with code ${step.exitCode ?? 'null'}`;
      return {
        agentName: options.agentName,
        worktreePath: options.worktreePath,
        passed: false,
        steps,
        summary: `Verification step "${step.name}" failed (${reason}).`,
      };
    }
  }

  return {
    agentName: options.agentName,
    worktreePath: options.worktreePath,
    passed: true,
    steps,
    summary:
      steps.length === 0
        ? 'No verification commands configured.'
        : `All ${steps.length} verification step(s) passed.`,
  };
}
