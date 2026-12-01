import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { prepareMcpInjection } from './mcp-inject.js';
import type {
  AgentDriver,
  AgentEvent,
  AgentExitResult,
  AgentLaunchSpec,
  AgentSession,
  AgentStatus,
  PermissionToolInfo,
} from './types.js';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number | string;
  method: string;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number | string;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface PendingRpcRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nowIso(): string {
  return new Date().toISOString();
}

function firstNonEmptyString(...candidates: unknown[]): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) {
      return candidate;
    }
  }
  return undefined;
}

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content.map((item) => extractTextContent(item)).join('');
  }
  if (isRecord(content)) {
    if (typeof content.text === 'string') {
      return content.text;
    }
    if (content.content !== undefined) {
      return extractTextContent(content.content);
    }
  }
  return '';
}

function extractPermissionPromptText(params: unknown): string {
  if (!isRecord(params)) {
    return 'Agent requested permission';
  }
  if (typeof params.prompt === 'string' && params.prompt.length > 0) {
    return params.prompt;
  }
  if (typeof params.message === 'string' && params.message.length > 0) {
    return params.message;
  }
  if (isRecord(params.toolCall)) {
    const title = firstNonEmptyString(
      params.toolCall.title,
      params.toolCall.name,
      params.toolCall.toolCallId,
    );
    if (title) {
      return title;
    }
  }
  return 'Agent requested permission';
}

const MAX_PERMISSION_INPUT_CHARS = 500;
const READ_ONLY_TOOL_KINDS = new Set(['read', 'search', 'think']);
// Input keys that indicate a command, write, or edit regardless of the declared tool kind.
const MUTATING_INPUT_KEYS = new Set([
  'command', 'commands', 'cmd', 'argv', 'script', 'shell', 'exec',
  'content', 'contents', 'newtext', 'new_text', 'newstring', 'new_string',
  'oldtext', 'old_text', 'oldstring', 'old_string', 'edits', 'edit',
  'patch', 'diff', 'replacement', 'write', 'data', 'body', 'url', 'method',
]);

function hasMutatingKey(value: unknown, depth = 0): boolean {
  if (depth > 4) return true;
  if (Array.isArray(value)) return value.some((item) => hasMutatingKey(item, depth + 1));
  if (!isRecord(value)) return false;
  return Object.entries(value).some(([key, nested]) =>
    MUTATING_INPUT_KEYS.has(key.toLowerCase()) || hasMutatingKey(nested, depth + 1));
}

function summarizeInput(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  let text: string;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (text === undefined) return undefined;
  return text.length > MAX_PERMISSION_INPUT_CHARS
    ? `${text.slice(0, MAX_PERMISSION_INPUT_CHARS)}… (${text.length} chars)`
    : text;
}

/**
 * Extract the structured (agent-declared, untrusted) tool details behind an
 * ACP `session/request_permission` request for operator display.
 */
export function extractPermissionToolInfo(params: unknown): PermissionToolInfo {
  if (!isRecord(params) || !isRecord(params.toolCall)) return {};
  const call = params.toolCall;
  const info: PermissionToolInfo = {};
  const kind = firstNonEmptyString(call.kind);
  const title = firstNonEmptyString(call.title, call.name);
  const toolCallId = firstNonEmptyString(call.toolCallId);
  const input = summarizeInput(call.rawInput !== undefined ? call.rawInput : call.input);
  if (kind) info.kind = kind;
  if (title) info.title = title;
  if (toolCallId) info.toolCallId = toolCallId;
  if (input) info.input = input;
  if (Array.isArray(call.locations)) {
    const locations = call.locations
      .map((loc) => (isRecord(loc) ? firstNonEmptyString(loc.path) : firstNonEmptyString(loc)))
      .filter((loc): loc is string => Boolean(loc))
      .slice(0, 20);
    if (locations.length > 0) info.locations = locations;
  }
  return info;
}

/**
 * Decide whether a read-only session may forward a permission request to the
 * operator. The declared kind alone is agent-controlled, so the request is also
 * rejected when its raw input carries command, write, or edit fields.
 */
export function isReadOnlyPermissionEligible(params: unknown): boolean {
  if (!isRecord(params) || !isRecord(params.toolCall)) return false;
  const call = params.toolCall;
  if (!READ_ONLY_TOOL_KINDS.has(String(call.kind))) return false;
  if (hasMutatingKey(call.rawInput) || hasMutatingKey(call.input) || hasMutatingKey(call.content)) return false;
  return true;
}

class AcpSession implements AgentSession {
  readonly agentName: string;
  readonly driverKind = 'acp' as const;

  private readonly child: ChildProcessWithoutNullStreams;
  private pendingLine = '';
  private bufferedSize = 0;
  private readonly listeners = new Set<(event: AgentEvent) => void>();
  private readonly bufferedEvents: AgentEvent[] = [];
  private readonly pendingRequests = new Map<number | string, PendingRpcRequest>();
  private readonly pendingPermissions = new Map<number | string, string | undefined>();
  private readonly exitPromise: Promise<AgentExitResult>;

  private resolveExit!: (result: AgentExitResult) => void;
  private nextRequestId = 1;
  private sessionId = 'default';
  private currentStatus: AgentStatus = 'starting';
  private exited = false;
  private stopping = false;
  private terminalResponse = false;
  private taskError?: string;
  private shutdownTimer?: NodeJS.Timeout;
  private singleTurn = false;


  constructor(agentName: string, child: ChildProcessWithoutNullStreams, private readonly readOnly: boolean) {
    this.agentName = agentName;
    this.child = child;
    this.exitPromise = new Promise<AgentExitResult>((resolve) => {
      this.resolveExit = resolve;
    });

    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (this.stopping) return;
      const lines = (this.pendingLine + chunk).split('\n');
      this.pendingLine = lines.pop()!;
      if (this.pendingLine.length > 4 * 1024 * 1024 || lines.some(line => line.length > 4 * 1024 * 1024)) {
        this.taskError = 'ACP message exceeded the size limit';
        this.pendingLine = '';
        void this.stop();
        return;
      }
      for (const line of lines) this.handleStdoutLine(line);
    });
    child.stdout.once('end', () => {
      if (this.pendingLine && !this.stopping) this.handleStdoutLine(this.pendingLine);
      this.pendingLine = '';
    });

    child.stderr.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (text.length > 0) {
        this.emit({
          type: 'output',
          agentName: this.agentName,
          stream: 'stderr',
          text,
          timestamp: nowIso(),
        });
      }
    });

    child.on('error', (error) => {
      this.rejectAllPending(error);
      this.emit({
        type: 'output',
        agentName: this.agentName,
        stream: 'stderr',
        text: `${error.message}\n`,
        timestamp: nowIso(),
      });
    });

    child.stdin.on('error', error => this.rejectAllPending(error));
    let drainTimer: NodeJS.Timeout | undefined;
    child.once('exit', () => {
      this.signalGroup('SIGKILL');
      // A helper that detached can still have copies of the stdio handles.
      drainTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
      }, 500);
      drainTimer.unref();
    });
    child.on('close', (code, signal) => {
      if (this.exited) {
        return;
      }
      this.exited = true;
      clearTimeout(drainTimer);
      clearTimeout(this.shutdownTimer);
      if (this.singleTurn && !this.terminalResponse && !this.taskError) this.taskError = 'ACP exited without completing its task';
      this.rejectAllPending(
        new Error(
          `ACP agent "${this.agentName}" exited (code=${String(code)}, signal=${String(signal)})`,
        ),
      );

      const finalStatus: AgentStatus = this.taskError ? 'failed' : this.terminalResponse && this.stopping ? 'completed' : this.stopping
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
      const completed = this.singleTurn && this.terminalResponse && !this.taskError;
      this.resolveExit({code: completed && this.stopping ? 0 : code, signal,
        ...(this.taskError ? {taskError:this.taskError} : {})});
    });

    this.emit({
      type: 'status',
      agentName: this.agentName,
      status: 'starting',
      timestamp: nowIso(),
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
      this.bufferedSize = 0;
      for (const event of replay) {
        listener(event);
      }
    }
    return () => {
      this.listeners.delete(listener);
    };
  }

  async initialize(
    cwd: string,
    mcpCommand: string,
    mcpArgs: string[],
  ): Promise<void> {
    const initialized = await this.sendRequest('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: {
        name: 'swarmcli',
        version: '0.1.0',
      },
    });
    if (!isRecord(initialized) || initialized.protocolVersion !== 1) throw new Error('Unsupported ACP protocol version');

    const sessionResult = await this.sendRequest('session/new', {
      cwd,
      mcpServers: [
        {
          name: 'swarm-blackboard',
          command: mcpCommand,
          args: mcpArgs,
          env: [],
        },
      ],
    });

    if (!isRecord(sessionResult) || typeof sessionResult.sessionId !== 'string') throw new Error('Invalid ACP session ID');
    this.sessionId = sessionResult.sessionId;

    this.setStatus('running');
  }

  startInitialPrompt(promptText: string, singleTurn = false): void {
    this.singleTurn = singleTurn;
    void this.sendRequest('session/prompt', {
      sessionId: this.sessionId,
      prompt: [{ type: 'text', text: promptText }],
    }).then(result => {
      if (!singleTurn || this.exited) return;
      this.terminalResponse = true;
      if (!isRecord(result) || result.stopReason !== 'end_turn') {
        this.taskError = `ACP task ended with ${isRecord(result) ? result.stopReason : 'an invalid response'}`;
      }
      this.child.stdin.end();
      this.shutdownTimer = setTimeout(() => { void this.stop(); }, 1000);
    }).catch((error: unknown) => {
      if (this.exited || this.stopping) {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.emit({
        type: 'output',
        agentName: this.agentName,
        stream: 'stderr',
        text: `ACP session/prompt error: ${message}\n`,
        timestamp: nowIso(),
      });
      if (singleTurn) { this.taskError = message; void this.stop(); }
    });
  }

  async sendInput(text: string): Promise<void> {
    if (this.exited || !this.child.stdin.writable) {
      throw new Error(`ACP session "${this.agentName}" is not writable`);
    }
    void this.sendRequest('session/prompt', {
      sessionId: this.sessionId,
      prompt: [{ type: 'text', text }],
    }).catch((error: unknown) => {
      if (this.exited || this.stopping) {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.emit({
        type: 'output',
        agentName: this.agentName,
        stream: 'stderr',
        text: `ACP follow-up session/prompt error: ${message}\n`,
        timestamp: nowIso(),
      });
    });
  }

  async respondPermission(
    requestId: string | number | undefined,
    allow: boolean,
  ): Promise<void> {
    let targetId = requestId;
    if (targetId === undefined) {
      if (this.pendingPermissions.size === 1) {
        targetId = this.pendingPermissions.keys().next().value;
      } else {
        throw new Error('Permission response requires a valid requestId');
      }
    }

    if (targetId === undefined || !this.pendingPermissions.has(targetId)) {
      throw new Error(`Unknown permission requestId: ${String(targetId)}`);
    }

    const optionId = this.pendingPermissions.get(targetId);
    const response: JsonRpcResponse = {
      jsonrpc: '2.0',
      id: targetId,
      result: {
        outcome: allow && optionId
          ? { outcome: 'selected', optionId }
          : { outcome: 'cancelled' },
      },
    };

    this.writeJsonLine(response);
    this.pendingPermissions.delete(targetId);
    this.emit({type:'permission_resolved',agentName:this.agentName,requestId:targetId,timestamp:nowIso()});

    if (
      this.pendingPermissions.size === 0 &&
      !this.exited &&
      !this.stopping &&
      this.currentStatus === 'waiting_permission'
    ) {
      this.setStatus('running');
    }
  }

  waitForExit(): Promise<AgentExitResult> {
    return this.exitPromise;
  }

  private signalGroup(signal: NodeJS.Signals): void {
    if (!this.child.pid) return;
    try { process.kill(-this.child.pid, signal); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  }

  async stop(): Promise<void> {
    if (this.exited) {
      return this.exitPromise.then(() => undefined);
    }

    this.stopping = true;
    try {
      if (this.child.stdin.writable) {
        this.writeJsonLine({
          jsonrpc: '2.0',
          method: 'session/cancel',
          params: { sessionId: this.sessionId },
        });
      }
    } catch {
      // Ignore write failures during shutdown.
    }

    try {
      this.signalGroup('SIGTERM');
    } catch {
      // Process may already be dead.
    }

    const killTimer = setTimeout(() => {
      if (!this.exited) {
        try {
          this.signalGroup('SIGKILL');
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

  private sendRequest(method: string, params?: unknown): Promise<unknown> {
    if (this.exited || !this.child.stdin.writable) {
      return Promise.reject(
        new Error(`Cannot send "${method}": ACP process stdin is closed`),
      );
    }

    const id = this.nextRequestId++;
    const payload: JsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    return new Promise((resolve, reject) => {
      this.pendingRequests.set(id, { resolve, reject });
      try {
        this.writeJsonLine(payload);
      } catch (error) {
        this.pendingRequests.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private writeJsonLine(message: unknown): void {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private handleStdoutLine(rawLine: string): void {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.emit({
        type: 'output',
        agentName: this.agentName,
        stream: 'stdout',
        text: `${rawLine}\n`,
        timestamp: nowIso(),
      });
      return;
    }

    if (!isRecord(parsed)) {
      return;
    }

    const id = parsed.id;
    const hasValidId = typeof id === 'string' || typeof id === 'number';
    const method = typeof parsed.method === 'string' ? parsed.method : undefined;

    if (hasValidId && !method) {
      const pending = this.pendingRequests.get(id);
      if (!pending) {
        return;
      }
      this.pendingRequests.delete(id);
      if (isRecord(parsed.error)) {
        const msg =
          typeof parsed.error.message === 'string'
            ? parsed.error.message
            : 'JSON-RPC error';
        pending.reject(new Error(msg));
      } else {
        pending.resolve(parsed.result);
      }
      return;
    }

    if (hasValidId && method) {
      this.handleIncomingRequest(id, method, parsed.params);
      return;
    }

    if (method) {
      this.handleNotification(method, parsed.params);
    }
  }

  private handleIncomingRequest(
    id: string | number,
    method: string,
    params: unknown,
  ): void {
    if (method === 'session/request_permission') {
      if (!isRecord(params) || params.sessionId !== this.sessionId || this.pendingPermissions.size >= 32 ||
          (this.readOnly && !isReadOnlyPermissionEligible(params))) {
        this.writeJsonLine({jsonrpc:'2.0', id, result:{outcome:{outcome:'cancelled'}}});
        return;
      }
      const choices = isRecord(params) && Array.isArray(params.options) ? params.options : [];
      const allowed = choices.find(option => isRecord(option) && option.kind === 'allow_once');
      this.pendingPermissions.set(id, typeof allowed?.optionId === 'string' ? allowed.optionId : undefined);
      this.setStatus('waiting_permission');
      this.emit({
        type: 'permission_prompt',
        agentName: this.agentName,
        prompt: extractPermissionPromptText(params),
        requestId: id,
        tool: extractPermissionToolInfo(params),
        permissions: this.readOnly ? 'read-only' : 'read-write',
        timestamp: nowIso(),
      });
      return;
    }

    this.writeJsonLine({
      jsonrpc: '2.0',
      id,
      error: {
        code: -32601,
        message: `Unsupported client method: ${method}`,
      },
    });
  }

  private handleNotification(method: string, params: unknown): void {
    if (method !== 'session/update' || !isRecord(params)) {
      return;
    }

    const update = isRecord(params.update) ? params.update : params;
    const updateKind = firstNonEmptyString(update.sessionUpdate, update.type);
    if (!updateKind) {
      return;
    }

    if (
      updateKind === 'agent_message_chunk' ||
      updateKind === 'agent_thought_chunk'
    ) {
      const text =
        extractTextContent(update.content) ||
        (typeof update.text === 'string' ? update.text : '');
      if (text.length > 0) {
        this.emit({
          type: 'output',
          agentName: this.agentName,
          stream: 'assistant',
          text,
          timestamp: nowIso(),
        });
      }
      return;
    }

    if (updateKind === 'tool_call' || updateKind === 'tool_call_update') {
      const name =
        firstNonEmptyString(
          update.title,
          update.name,
          update.toolName,
          update.toolCallId,
        ) ?? 'tool_call';
      const status = firstNonEmptyString(update.status) ?? 'running';
      const input =
        update.rawInput !== undefined ? update.rawInput : update.input;
      const toolCallId = firstNonEmptyString(update.toolCallId);
      this.emit({
        type: 'tool_call',
        agentName: this.agentName,
        name,
        status,
        ...(input !== undefined ? { input } : {}),
        ...(toolCallId ? { toolCallId } : {}),
        timestamp: nowIso(),
      });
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
      this.bufferedSize += JSON.stringify(event).length;
      if (this.bufferedSize > 1024 * 1024 || this.bufferedEvents.length >= 1024) {
        if (!this.stopping && !this.exited) {
          this.taskError = 'ACP event buffer exceeded its limit';
          void this.stop();
        }
        return;
      }
      this.bufferedEvents.push(event);
      return;
    }
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  private rejectAllPending(error: Error): void {
    for (const pending of this.pendingRequests.values()) {
      pending.reject(error);
    }
    this.pendingRequests.clear();
  }
}

/**
 * Driver communicating with ACP-compatible agents using newline-delimited
 * JSON-RPC 2.0 over stdio.
 */
export class AcpDriver implements AgentDriver {
  readonly kind = 'acp' as const;

  async launch(spec: AgentLaunchSpec): Promise<AgentSession> {
    const prepared = prepareMcpInjection({
      ...spec,
      driverMode: 'acp',
    });

    const child = spawn(prepared.command, prepared.args, {
      detached: true,
      cwd: spec.worktreePath,
      env: prepared.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const session = new AcpSession(spec.agentName, child, spec.permissions === 'read-only');
    const cancel = () => {void session.stop();};
    spec.signal?.addEventListener('abort',cancel,{once:true});
    if (spec.signal?.aborted) cancel();

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('ACP initialization timed out')), 15000);
    });
    try {
      await Promise.race([timeout, session.initialize(
        spec.worktreePath,
        prepared.mcpServerEntry.command,
        prepared.mcpServerEntry.args,
      )]);
      session.startInitialPrompt(prepared.fullPrompt, spec.singleTurn);
      return session;
    } catch (error) {
      await session.stop();
      throw error;
    } finally {
      spec.signal?.removeEventListener('abort',cancel);
      clearTimeout(timer);
    }
  }
}
