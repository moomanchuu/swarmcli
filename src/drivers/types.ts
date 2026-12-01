/**
 * Supported underlying transport/execution drivers for agent CLIs.
 */
export type DriverKind = 'acp' | 'pty';

/**
 * Configured driver selection mode. `'auto'` selects `'acp'` for CLIs with
 * native ACP support (such as `gemini`) and `'pty'` otherwise.
 */
export type DriverMode = 'auto' | 'acp' | 'pty';

/**
 * Lifecycle status of a launched agent session.
 */
export type AgentStatus =
  | 'starting'
  | 'running'
  | 'waiting_permission'
  | 'completed'
  | 'failed'
  | 'killed';

/**
 * Structured description of the tool call behind a permission request.
 * Every field originates from the agent and must be treated as untrusted.
 */
export interface PermissionToolInfo {
  kind?: string;
  title?: string;
  toolCallId?: string;
  /** Bounded JSON summary of the raw tool input. */
  input?: string;
  /** File locations the tool call declares it will touch. */
  locations?: string[];
}

/**
 * Normalized event stream emitted by both ACP and PTY agent sessions.
 */
export type AgentEvent =
  | {
      type: 'status';
      agentName: string;
      status: AgentStatus;
      timestamp: string;
    }
  | {
      type: 'output';
      agentName: string;
      stream: 'stdout' | 'stderr' | 'assistant';
      text: string;
      timestamp: string;
    }
  | {
      type: 'tool_call';
      agentName: string;
      name: string;
      status: string;
      input?: unknown;
      /** Stable tool-call identifier (ACP); updates for the same call share it. */
      toolCallId?: string;
      timestamp: string;
    }
  | {
      type: 'permission_prompt';
      agentName: string;
      /** Agent-supplied prompt text. Untrusted: display only as secondary context. */
      prompt: string;
      requestId?: string | number;
      /** Structured tool details extracted from the request (also agent-supplied). */
      tool?: PermissionToolInfo;
      /** Permissions configured for this agent by the operator (trusted). */
      permissions?: 'read-only' | 'read-write';
      timestamp: string;
    }
  | {
      type: 'permission_resolved';
      agentName: string;
      requestId: string | number;
      timestamp: string;
    }
  | {
      type: 'exit';
      agentName: string;
      code: number | null;
      signal: string | null;
      timestamp: string;
    };

/**
 * Specification required to launch an agent CLI inside a worktree with
 * Swarm Blackboard MCP injection.
 */
export interface AgentLaunchSpec {
  agentName: string;
  cli: string;
  model?: string;
  role: string;
  permissions: 'read-only' | 'read-write';
  worktreePath: string;
  repoRoot: string;
  prompt: string;
  dbPath: string;
  runId: string;
  driverMode?: DriverMode;
  mcpServerBinPath?: string;
  extraArgs?: string[];
  env?: Record<string, string>;
  signal?: AbortSignal;
  singleTurn?: boolean;
  attached?: boolean;
  autoApproveReadOnlySafe?: boolean;
}

/**
 * Exit status returned by {@link AgentSession.waitForExit}.
 */
export interface AgentExitResult {
  taskError?: string;
  code: number | null;
  signal: string | null;
}

/**
 * Live handle to a spawned agent session.
 */
export interface AgentSession {
  readonly agentName: string;
  readonly driverKind: DriverKind;
  readonly pid: number | undefined;
  readonly pgid?: number;
  readonly status: AgentStatus;

  /**
   * Subscribe to normalized agent events. Returns an unsubscribe function.
   */
  onEvent(listener: (event: AgentEvent) => void): () => void;

  /**
   * Send user/follow-up input to the running agent.
   */
  sendInput(text: string): Promise<void>;

  /**
   * Respond to a pending permission prompt.
   */
  respondPermission(requestId: string | number | undefined, allow: boolean): Promise<void>;

  /**
   * Resolves when the underlying process exits and its output streams close.
   */
  waitForExit(): Promise<AgentExitResult>;

  /**
   * Gracefully cancel and terminate the agent session (with SIGKILL fallback).
   */
  stop(): Promise<void>;
}

/**
 * Driver abstraction capable of launching agent sessions.
 */
export interface AgentDriver {
  readonly kind: DriverKind;
  launch(spec: AgentLaunchSpec): Promise<AgentSession>;
}
