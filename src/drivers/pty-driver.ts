import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { Readable } from 'node:stream';
import { existsSync } from 'node:fs';
import { prepareMcpInjection } from './mcp-inject.js';
import type {
  AgentDriver,
  AgentEvent,
  AgentExitResult,
  AgentLaunchSpec,
  AgentSession,
  AgentStatus,
} from './types.js';

const ANSI_ESCAPE_RE =
  /(?:\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)|\x1B\[[0-?]*[ -/]*[@-~]|\x1B[@-Z\\-_])/g;

const PERMISSION_PATTERNS: RegExp[] = [
  /\[y\/n\]/i,
  /\(y\/n\)/i,
  /\ballow\b[^?\n]{0,200}\?/i,
  /\bapprove\b[^?\n]{0,200}\?/i,
  /do you want to proceed/i,
  /press\s+y\s+to\s+confirm/i,
];

// forkpty creates a controlling terminal and a separate process group. The
// supervisor owns that group until its leader exits and drains the final output.
const PTY_SUPERVISOR = `
import fcntl, os, pty, select, signal, struct, sys, termios, time
blocked = {signal.SIGTERM, signal.SIGUSR1, signal.SIGINT}
signal.pthread_sigmask(signal.SIG_BLOCK, blocked)
pid, master = pty.fork()
if pid == 0:
    os.close(3)
    signal.pthread_sigmask(signal.SIG_UNBLOCK, blocked)
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack('HHHH', int(sys.argv[1]), int(sys.argv[2]), 0, 0))
    os.execvp(sys.argv[3], sys.argv[3:])
def terminate(sig, frame=None):
    try:
        os.killpg(pid, signal.SIGKILL if sig == signal.SIGUSR1 else sig)
    except (ProcessLookupError, PermissionError):
        pass
for sig in blocked:
    signal.signal(sig, terminate)
signal.pthread_sigmask(signal.SIG_UNBLOCK, blocked)
os.write(3, str(pid).encode('ascii'))
os.close(3)
inputs = [master, 0]
status = None
drain_until = None
while master in inputs or status is None:
    if status is None:
        done, code = os.waitpid(pid, os.WNOHANG)
        if done:
            status = code
            terminate(signal.SIGUSR1)
            drain_until = time.monotonic() + 0.5
    if drain_until is not None and time.monotonic() >= drain_until:
        break
    ready, _, _ = select.select(inputs, [], [], 0.1)
    for fd in ready:
        try:
            data = os.read(fd, 16384)
        except OSError:
            data = b''
        if not data:
            inputs.remove(fd)
            if fd == 0 and status is None:
                terminate(signal.SIGUSR1)
            continue
        dest = 1 if fd == master else master
        view = memoryview(data)
        while view:
            view = view[os.write(dest, view):]
os.close(master)
code = os.waitstatus_to_exitcode(status)
if code < 0:
    sig = -code
    if sig != signal.SIGKILL:
        signal.signal(sig, signal.SIG_DFL)
    os.kill(os.getpid(), sig)
sys.exit(code)
`;

function nowIso(): string { return new Date().toISOString(); }

function spawnWithPty(command: string, args: string[], cwd: string, env: Record<string,string>) {
  if (process.platform === 'win32') throw new Error('Swarm PTY sessions require POSIX');
  const python = existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3';
  return spawn(python, ['-I','-c', PTY_SUPERVISOR, String(process.stdout.rows || 24), String(process.stdout.columns || 80), command, ...args], {
    cwd, env, stdio: ['pipe','pipe','pipe','pipe'], detached: true,
  });
}

/**
 * Remove ANSI escape sequences (CSI, OSC, and single-character ESC codes).
 */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '');
}

/**
 * Inspect terminal output for interactive permission/confirmation prompts.
 * Returns the matching prompt line when detected, or `null` otherwise.
 */
export function detectPermissionPrompt(text: string): string | null {
  const clean = stripAnsi(text).replace(/\r\n?/g, '\n');
  const lines = clean
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (PERMISSION_PATTERNS.some((pattern) => pattern.test(line))) {
      return line;
    }
  }

  return null;
}

class PtySession implements AgentSession {
  readonly agentName: string;
  readonly driverKind = 'pty' as const;
  pgid?: number;

  private readonly child: ChildProcessWithoutNullStreams;
  private readonly listeners = new Set<(event: AgentEvent) => void>();
  private readonly bufferedEvents: AgentEvent[] = [];
  private readonly exitPromise: Promise<AgentExitResult>;

  private resolveExit!: (result: AgentExitResult) => void;
  private currentStatus: AgentStatus = 'starting';

  private exited = false;
  private stopping = false;

  constructor(agentName: string, child: ChildProcessWithoutNullStreams, attached: boolean) {
    this.agentName = agentName;
    this.child = child;
    this.exitPromise = new Promise<AgentExitResult>((resolve) => {
      this.resolveExit = resolve;
    });

    this.emit({
      type: 'status',
      agentName: this.agentName,
      status: 'starting',
      timestamp: nowIso(),
    });
    this.setStatus('running');

    child.stdin.on('error', () => { /* Closing the terminal can race a pending write. */ });
    child.stdout.setEncoding('utf8').on('data', (chunk: Buffer | string) => {
      const raw = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const clean = attached ? raw : stripAnsi(raw).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      if (clean.length === 0) {
        return;
      }

      this.emit({
        type: 'output',
        agentName: this.agentName,
        stream: 'stdout',
        text: clean,
        timestamp: nowIso(),
      });

    });

    child.stderr.on('data', (chunk: Buffer | string) => {
      const raw = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const clean = stripAnsi(raw).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      if (clean.length > 0) {
        this.emit({
          type: 'output',
          agentName: this.agentName,
          stream: 'stderr',
          text: clean,
          timestamp: nowIso(),
        });
      }
    });

    child.on('error', (error) => {
      this.emit({
        type: 'output',
        agentName: this.agentName,
        stream: 'stderr',
        text: `${error.message}\n`,
        timestamp: nowIso(),
      });
    });

    child.on('close', (code, signal) => {
      if (this.exited) {
        return;
      }
      this.exited = true;
      const finalStatus: AgentStatus = this.stopping
        ? 'killed'
        : code === 0
          ? 'completed'
          : 'failed';
      this.setStatus(finalStatus);
      this.emit({
        type: 'exit',
        agentName: this.agentName,
        code,
        signal,
        timestamp: nowIso(),
      });
      this.resolveExit({ code, signal });
    });
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get status(): AgentStatus {
    return this.currentStatus;
  }

  onEvent(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    if (this.bufferedEvents.length > 0) {
      const replay = this.bufferedEvents.splice(0, this.bufferedEvents.length);
      for (const event of replay) {
        listener(event);
      }
    }
    return () => {
      this.listeners.delete(listener);
    };
  }

  async sendInput(text: string): Promise<void> {
    if (this.exited || !this.child.stdin.writable) {
      throw new Error(`PTY session "${this.agentName}" is not writable`);
    }

    await new Promise<void>((resolve, reject) => {
      this.child.stdin.write(text, (error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
  }

  async respondPermission(
    _requestId: string | number | undefined,
    allow: boolean,
  ): Promise<void> {
    throw new Error('PTY output has no structured permission requests. Use direct terminal input.');
  }

  waitForExit(): Promise<AgentExitResult> {
    return this.exitPromise;
  }

  async stop(): Promise<void> {
    if (this.exited) {
      return this.exitPromise.then(() => undefined);
    }

    this.stopping = true;
    try {
      this.child.kill('SIGTERM');
    } catch {
      // Process may already be dead.
    }

    const killTimer = setTimeout(() => {
      if (!this.exited) {
        try {
          this.child.kill('SIGUSR1');
        } catch {
          // Ignore errors if already exited.
        }
      }
    }, 1000);
    killTimer.unref();

    try {
      await this.exitPromise;
    } finally {
      clearTimeout(killTimer);
    }
  }

  private setStatus(status: AgentStatus): void {
    if (this.currentStatus === status) {
      return;
    }
    this.currentStatus = status;
    this.emit({
      type: 'status',
      agentName: this.agentName,
      status,
      timestamp: nowIso(),
    });
  }

  private emit(event: AgentEvent): void {
    if (this.listeners.size === 0) {
      if (this.bufferedEvents.length >= 64) this.bufferedEvents.shift();
      this.bufferedEvents.push(event);
      return;
    }
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}

/**
 * Driver allocating a real pseudo-terminal for interactive CLI agents.
 */
export class PtyDriver implements AgentDriver {
  readonly kind = 'pty' as const;

  async launch(spec: AgentLaunchSpec): Promise<AgentSession> {
    const prepared = prepareMcpInjection({
      ...spec,
      driverMode: 'pty',
    });

    const child = spawnWithPty(
      prepared.command,
      prepared.args,
      spec.worktreePath,
      prepared.env,
    );

    const session = new PtySession(spec.agentName, child, Boolean(spec.attached));
    // A private descriptor carries the forkpty group ID separately from agent output.
    const pipe = child.stdio[3];
    const cancel = () => { void session.stop(); };
    spec.signal?.addEventListener('abort',cancel,{once:true});
    const timer = setTimeout(cancel,3000);
    try {
      if (spec.signal?.aborted) cancel();
      if (!(pipe instanceof Readable)) throw new Error('Missing PTY control descriptor');
      let value = '';
      for await (const chunk of pipe) value += chunk.toString();
      const group = Number(value);
      if (!Number.isSafeInteger(group) || group <= 1) throw new Error('PTY supervisor did not report its worker group');
      session.pgid = group;
      return session;
    } catch (error) {
      await session.stop();
      throw error;
    } finally {
      clearTimeout(timer);
      spec.signal?.removeEventListener('abort',cancel);
    }
  }
}
