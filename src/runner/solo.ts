import { executablePath, providerEnv, validateReadOnlyArgs } from '../config/launch-policy.js';
import { agentModelArgs } from '../config/models.js';
import { spawn } from 'node:child_process';
import { basename } from 'node:path';
import type { SwarmConfig } from '../config/schema.js';

export function soloAgent(config: SwarmConfig, choice = config.default_agent) {
  const entries = Object.entries(config.agents);
  const exact = entries.find(([name]) => name === choice);
  const matches = exact ? [exact] : entries.filter(([, agent]) => basename(agent.cli) === choice);
  if (matches.length !== 1) throw new Error(`Choose one configured agent by name. "${choice}" matches ${matches.length} agents.`);
  const [name, agent] = matches[0];
  return {name, ...agent};
}

export function soloArgs(agent: ReturnType<typeof soloAgent>, task: string, history: string) {
  const guidance = 'Handle this request yourself. If parallel agents would help, explain why and suggest /swarm. Only the user can start the swarm.';
  const prompt = [guidance, `Role: ${agent.role}. Permissions: ${agent.permissions}.`, history, `User: ${task}`].filter(Boolean).join('\n\n');
  const modelArgs = agentModelArgs(agent.model, agent.args);
  const readOnly = agent.permissions === 'read-only';
  if (readOnly) validateReadOnlyArgs([...modelArgs, ...agent.args]);
  const args = [...agent.args];
  switch (basename(agent.cli)) {
    case 'claude':
      args.unshift(...modelArgs);
      if (readOnly) args.push('--permission-mode', 'plan');
      args.push('-p', prompt);
      break;
    case 'codex':
      args.push('exec', ...modelArgs, '-s', readOnly ? 'read-only' : 'workspace-write', '--', prompt);
      break;
    case 'gemini':
      args.unshift(...modelArgs);
      if (readOnly) args.push('--approval-mode', 'plan');
      args.push('-p', prompt);
      break;
    case 'agy':
      args.unshift(...modelArgs);
      if (readOnly) args.push('--mode', 'plan');
      args.push('-p', prompt);
      break;
    default:
      if (readOnly) throw new Error('Read-only agents require a supported provider');
      args.unshift(...modelArgs);
      args.push(prompt);
  }
  return args;
}

export interface RunSoloOptions {
  /** Abort the solo agent (its whole process group) when this signal fires. */
  signal?: AbortSignal;
  /** Pipe stderr instead of inheriting the terminal (required under the Ink TUI). */
  captureStderr?: boolean;
  /** Live output callback for stdout and captured stderr chunks. */
  onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void;
}

const MAX_CAPTURED_STDERR = 65_536;

export async function runSolo(
  agent: ReturnType<typeof soloAgent>,
  task: string,
  history: string,
  quiet: boolean,
  root = process.cwd(),
  options: RunSoloOptions = {},
) {
  const args = soloArgs(agent, task, history);
  const {signal, captureStderr = false, onOutput} = options;
  signal?.throwIfAborted();
  return new Promise<{output: string; stderr: string; code: number; aborted: boolean}>((resolve, reject) => {
    // A separate process group lets an abort stop the provider and its helpers together.
    const detached = signal !== undefined && process.platform !== 'win32';
    const nextDepth = String(Math.max(0, Number.parseInt(process.env.SWARM_NESTING_DEPTH ?? '0', 10) || 0) + 1);
    const child = spawn(executablePath(agent.cli, root, true), args, {
      env: {
        ...providerEnv(agent.cli, root),
        SWARM_WORKER_AGENT: agent.name,
        SWARM_NESTING_DEPTH: nextDepth,
      },
      stdio: ['ignore', 'pipe', captureStderr ? 'pipe' : 'inherit'],
      detached,
    });
    let output = '';
    let stderr = '';
    let aborted = false;
    let killTimer: NodeJS.Timeout | undefined;
    const signalChild = (sig: NodeJS.Signals) => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      try {
        if (detached) process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {
        // Already exited.
      }
    };
    const onAbort = () => {
      aborted = true;
      signalChild('SIGTERM');
      killTimer = setTimeout(() => signalChild('SIGKILL'), 1000);
      killTimer.unref();
    };
    signal?.addEventListener('abort', onAbort, {once: true});
    child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk;
      if (!quiet) process.stdout.write(chunk);
      onOutput?.(chunk, 'stdout');
    });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-MAX_CAPTURED_STDERR);
      onOutput?.(chunk, 'stderr');
    });
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      if (killTimer) clearTimeout(killTimer);
    };
    child.once('error', (error) => { cleanup(); reject(error); });
    child.once('close', code => {
      cleanup();
      if (aborted && detached && child.pid) {
        // Reap helpers that outlived the provider.
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* group already gone */ }
      }
      resolve({output, stderr, code: code ?? 1, aborted});
    });
  });
}
