import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

export type RunTerminationReason =
  | 'running'
  | 'completed'
  | 'sigint'
  | 'sigterm'
  | 'failed'
  | 'crashed';

export type AgentProcessStatus =
  | 'starting'
  | 'running'
  | 'waiting_permission'
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'crashed';

export type ProcessDriverType = 'acp' | 'pty' | 'solo';

export interface RunRecord {
  runId: string;
  prompt: string;
  repoRoot: string;
  startedAt: string;
  endedAt: string | null;
  terminationReason: RunTerminationReason;
}

export interface AgentProcessRecord {
  id: number;
  runId: string;
  agentId: string;
  driver: ProcessDriverType;
  pid: number;
  pgid: number;
  command: string;
  processStartedMarker: string | null;
  worktreePath: string;
  logPath: string;
  status: AgentProcessStatus;
  startedAt: string;
  lastEventAt: string;
  eventCount: number;
  toolCallCount: number;
  outputBytes: number;
  exitedAt: string | null;
  exitCode: number | null;
  exitSignal: string | null;
  error: string | null;
}

export interface OsProcessIdentity {
  alive: boolean;
  lstart: string | null;
  command: string | null;
}

export interface StartRunInput {
  runId: string;
  prompt: string;
  repoRoot: string;
}

export interface FinishRunInput {
  runId: string;
  terminationReason: Exclude<RunTerminationReason, 'running'>;
}

export interface RegisterProcessInput {
  runId: string;
  agentId: string;
  driver: ProcessDriverType;
  pid: number;
  pgid?: number;
  command: string;
  processStartedMarker?: string | null;
  worktreePath: string;
  logPath: string;
}

export interface RecordEventMetricsInput {
  timestamp?: string;
  status?: AgentProcessStatus;
  toolCallDelta?: number;
  outputBytesDelta?: number;
}

export interface FinishProcessInput {
  status: Extract<AgentProcessStatus, 'completed' | 'failed' | 'stopped' | 'crashed'>;
  exitCode?: number | null;
  exitSignal?: string | null;
  error?: string | null;
}

export interface AgentResultRecord {
  runId: string;
  agentId: string;
  stage: 'work' | 'review';
  branch: string | null;
  /** Null when the agent never reported completion (e.g. the run was interrupted). */
  exitCode: number | null;
  error: string | null;
  patchSha256: string | null;
  /** Null when verification never ran for this agent. */
  verificationPassed: boolean | null;
  verificationSummary: string | null;
  /** Patch revision the verification result applies to. */
  verifiedSha256: string | null;
  updatedAt: string;
}

export interface RecordAgentResultInput {
  runId: string;
  agentId: string;
  stage: 'work' | 'review';
  branch?: string | null;
  exitCode: number | null;
  error?: string | null;
  patchSha256?: string | null;
  verificationPassed?: boolean | null;
  verificationSummary?: string | null;
  verifiedSha256?: string | null;
}

export interface RecordVerificationInput {
  runId: string;
  agentId: string;
  branch?: string | null;
  passed: boolean;
  summary: string;
  verifiedSha256: string;
}

interface RawAgentResultRow {
  run_id: string;
  agent_id: string;
  stage: 'work' | 'review';
  branch: string | null;
  exit_code: number | null;
  error: string | null;
  patch_sha256: string | null;
  verification_passed: number | null;
  verification_summary: string | null;
  verified_sha256: string | null;
  updated_at: string;
}

function mapAgentResultRow(row: RawAgentResultRow): AgentResultRecord {
  return {
    runId: row.run_id,
    agentId: row.agent_id,
    stage: row.stage,
    branch: row.branch,
    exitCode: row.exit_code === null ? null : Number(row.exit_code),
    error: row.error,
    patchSha256: row.patch_sha256,
    verificationPassed: row.verification_passed === null ? null : Number(row.verification_passed) === 1,
    verificationSummary: row.verification_summary,
    verifiedSha256: row.verified_sha256,
    updatedAt: row.updated_at,
  };
}

interface RawRunRow {
  run_id: string;
  prompt: string;
  repo_root: string;
  started_at: string;
  ended_at: string | null;
  termination_reason: RunTerminationReason;
}

interface RawAgentProcessRow {
  id: number;
  run_id: string;
  agent_id: string;
  driver: ProcessDriverType;
  pid: number;
  pgid: number;
  command: string;
  process_started_marker: string | null;
  worktree_path: string;
  log_path: string;
  status: AgentProcessStatus;
  started_at: string;
  last_event_at: string;
  event_count: number;
  tool_call_count: number;
  output_bytes: number;
  exited_at: string | null;
  exit_code: number | null;
  exit_signal: string | null;
  error: string | null;
}

function mapRunRow(row: RawRunRow): RunRecord {
  return {
    runId: row.run_id,
    prompt: row.prompt,
    repoRoot: row.repo_root,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    terminationReason: row.termination_reason,
  };
}

function mapProcessRow(row: RawAgentProcessRow): AgentProcessRecord {
  return {
    id: Number(row.id),
    runId: row.run_id,
    agentId: row.agent_id,
    driver: row.driver,
    pid: Number(row.pid),
    pgid: Number(row.pgid),
    command: row.command,
    processStartedMarker: row.process_started_marker,
    worktreePath: row.worktree_path,
    logPath: row.log_path,
    status: row.status,
    startedAt: row.started_at,
    lastEventAt: row.last_event_at,
    eventCount: Number(row.event_count),
    toolCallCount: Number(row.tool_call_count),
    outputBytes: Number(row.output_bytes),
    exitedAt: row.exited_at,
    exitCode: row.exit_code === null ? null : Number(row.exit_code),
    exitSignal: row.exit_signal,
    error: row.error,
  };
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

/**
 * Probes OS process liveness and reads the POSIX `lstart` + `command`
 * identity markers to detect PID reuse before signaling a tracked process.
 */
export function readOsProcessIdentity(pid: number): OsProcessIdentity {
  if (!isPidAlive(pid)) {
    return { alive: false, lstart: null, command: null };
  }

  if (process.platform === 'win32') {
    return { alive: true, lstart: null, command: null };
  }

  try {
    const raw = execFileSync('ps', ['-o', 'lstart=,command=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();

    if (!raw) {
      return { alive: isPidAlive(pid), lstart: null, command: null };
    }

    // POSIX `lstart` outputs 5 whitespace-separated tokens: e.g. "Mon Dec  1 00:25:10 2026"
    const match = raw.match(/^(\S+\s+\S+\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/);
    if (match) {
      return {
        alive: true,
        lstart: match[1]!.replace(/\s+/g, ' ').trim(),
        command: match[2]!.trim(),
      };
    }

    return { alive: true, lstart: null, command: raw };
  } catch {
    return { alive: isPidAlive(pid), lstart: null, command: null };
  }
}

/**
 * SQLite-backed registry tracking Swarm runs and spawned agent processes.
 */
export class ProcessRegistry {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  startRun(input: StartRunInput): RunRecord {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO runs (run_id, prompt, repo_root, started_at, ended_at, termination_reason)
         VALUES (?, ?, ?, ?, NULL, 'running')
         ON CONFLICT(run_id) DO UPDATE SET
           prompt = excluded.prompt,
           repo_root = excluded.repo_root,
           started_at = excluded.started_at,
           ended_at = NULL,
           termination_reason = 'running'`,
      )
      .run(input.runId, input.prompt, input.repoRoot, now);
    // A reused run id must not inherit outcomes recorded by an earlier attempt.
    this.db.prepare('DELETE FROM agent_results WHERE run_id = ?').run(input.runId);

    return this.getRun(input.runId)!;
  }

  finishRun(input: FinishRunInput): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE runs
         SET ended_at = COALESCE(ended_at, ?),
             termination_reason = ?
         WHERE run_id = ?`,
      )
      .run(now, input.terminationReason, input.runId);
  }

  getRun(runId: string): RunRecord | null {
    const row = this.db
      .prepare(
        `SELECT run_id, prompt, repo_root, started_at, ended_at, termination_reason
         FROM runs WHERE run_id = ?`,
      )
      .get(runId) as unknown as RawRunRow | undefined;

    return row ? mapRunRow(row) : null;
  }

  getLatestRun(options?: { preferProblematic?: boolean }): RunRecord | null {
    if (options?.preferProblematic) {
      const problematic = this.db
        .prepare(
          `SELECT run_id, prompt, repo_root, started_at, ended_at, termination_reason
           FROM runs
           WHERE termination_reason IN ('running', 'sigint', 'sigterm', 'failed', 'crashed')
           ORDER BY started_at DESC, rowid DESC
           LIMIT 1`,
        )
        .get() as unknown as RawRunRow | undefined;
      if (problematic) {
        return mapRunRow(problematic);
      }
    }

    const latest = this.db
      .prepare(
        `SELECT run_id, prompt, repo_root, started_at, ended_at, termination_reason
         FROM runs
         ORDER BY started_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get() as unknown as RawRunRow | undefined;

    return latest ? mapRunRow(latest) : null;
  }

  listRuns(limit = 20): RunRecord[] {
    const rows = this.db
      .prepare(
        `SELECT run_id, prompt, repo_root, started_at, ended_at, termination_reason
         FROM runs
         ORDER BY started_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(limit) as unknown as RawRunRow[];

    return rows.map(mapRunRow);
  }

  registerProcess(input: RegisterProcessInput): AgentProcessRecord {
    const now = new Date().toISOString();
    const pgid = input.pgid ?? input.pid;
    const result = this.db
      .prepare(
        `INSERT INTO agent_processes (
           run_id, agent_id, driver, pid, pgid, command, process_started_marker,
           worktree_path, log_path, status, started_at, last_event_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'starting', ?, ?)`,
      )
      .run(
        input.runId,
        input.agentId,
        input.driver,
        input.pid,
        pgid,
        input.command,
        input.processStartedMarker ?? null,
        input.worktreePath,
        input.logPath,
        now,
        now,
      );

    return this.getProcess(Number(result.lastInsertRowid))!;
  }

  recordProcessEvent(processId: number, input: RecordEventMetricsInput): void {
    const timestamp = input.timestamp ?? new Date().toISOString();
    const toolDelta = input.toolCallDelta ?? 0;
    const outputDelta = input.outputBytesDelta ?? 0;

    if (input.status) {
      this.db
        .prepare(
          `UPDATE agent_processes
           SET status = CASE
                 WHEN status IN ('completed', 'failed', 'stopped', 'crashed') THEN status
                 ELSE ?
               END,
               last_event_at = ?,
               event_count = event_count + 1,
               tool_call_count = tool_call_count + ?,
               output_bytes = output_bytes + ?
           WHERE id = ?`,
        )
        .run(input.status, timestamp, toolDelta, outputDelta, processId);
      return;
    }

    this.db
      .prepare(
        `UPDATE agent_processes
         SET last_event_at = ?,
             event_count = event_count + 1,
             tool_call_count = tool_call_count + ?,
             output_bytes = output_bytes + ?
         WHERE id = ?`,
      )
      .run(timestamp, toolDelta, outputDelta, processId);
  }

  finishProcess(processId: number, input: FinishProcessInput): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE agent_processes
         SET status = CASE WHEN status = 'stopped' THEN 'stopped' ELSE ? END,
             exited_at = COALESCE(exited_at, ?),
             exit_code = COALESCE(exit_code, ?),
             exit_signal = COALESCE(exit_signal, ?),
             error = COALESCE(?, error)
         WHERE id = ?`,
      )
      .run(
        input.status,
        now,
        input.exitCode ?? null,
        input.exitSignal ?? null,
        input.error ?? null,
        processId,
      );
  }

  markProcessStatus(
    processId: number,
    status: AgentProcessStatus,
    error?: string,
  ): void {
    const terminal =
      status === 'completed' ||
      status === 'failed' ||
      status === 'stopped' ||
      status === 'crashed';
    const now = terminal ? new Date().toISOString() : null;

    this.db
      .prepare(
        `UPDATE agent_processes
         SET status = ?,
             exited_at = COALESCE(exited_at, ?),
             error = COALESCE(?, error)
         WHERE id = ?`,
      )
      .run(status, now, error ?? null, processId);
  }

  getProcess(processId: number): AgentProcessRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, run_id, agent_id, driver, pid, pgid, command, process_started_marker,
                worktree_path, log_path, status, started_at, last_event_at,
                event_count, tool_call_count, output_bytes, exited_at, exit_code, exit_signal, error
         FROM agent_processes WHERE id = ?`,
      )
      .get(processId) as unknown as RawAgentProcessRow | undefined;

    return row ? mapProcessRow(row) : null;
  }

  listProcesses(runId?: string): AgentProcessRecord[] {
    const sql = runId
      ? `SELECT id, run_id, agent_id, driver, pid, pgid, command, process_started_marker,
                worktree_path, log_path, status, started_at, last_event_at,
                event_count, tool_call_count, output_bytes, exited_at, exit_code, exit_signal, error
         FROM agent_processes WHERE run_id = ? ORDER BY id ASC`
      : `SELECT id, run_id, agent_id, driver, pid, pgid, command, process_started_marker,
                worktree_path, log_path, status, started_at, last_event_at,
                event_count, tool_call_count, output_bytes, exited_at, exit_code, exit_signal, error
         FROM agent_processes ORDER BY id DESC`;

    const rows = (
      runId ? this.db.prepare(sql).all(runId) : this.db.prepare(sql).all()
    ) as unknown as RawAgentProcessRow[];

    return rows.map(mapProcessRow);
  }

  listActiveProcesses(runId?: string): AgentProcessRecord[] {
    const sql = runId
      ? `SELECT id, run_id, agent_id, driver, pid, pgid, command, process_started_marker,
                worktree_path, log_path, status, started_at, last_event_at,
                event_count, tool_call_count, output_bytes, exited_at, exit_code, exit_signal, error
         FROM agent_processes
         WHERE run_id = ? AND status IN ('starting', 'running', 'waiting_permission')
         ORDER BY id ASC`
      : `SELECT id, run_id, agent_id, driver, pid, pgid, command, process_started_marker,
                worktree_path, log_path, status, started_at, last_event_at,
                event_count, tool_call_count, output_bytes, exited_at, exit_code, exit_signal, error
         FROM agent_processes
         WHERE status IN ('starting', 'running', 'waiting_permission')
         ORDER BY id DESC`;

    const rows = (
      runId ? this.db.prepare(sql).all(runId) : this.db.prepare(sql).all()
    ) as unknown as RawAgentProcessRow[];

    return rows.map(mapProcessRow);
  }

  recordAgentResult(input: RecordAgentResultInput): void {
    const verificationPassed =
      input.verificationPassed === undefined || input.verificationPassed === null
        ? null
        : input.verificationPassed ? 1 : 0;
    this.db
      .prepare(
        `INSERT INTO agent_results (
           run_id, agent_id, stage, branch, exit_code, error, patch_sha256,
           verification_passed, verification_summary, verified_sha256, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id, agent_id) DO UPDATE SET
           stage = excluded.stage,
           branch = excluded.branch,
           exit_code = excluded.exit_code,
           error = excluded.error,
           patch_sha256 = excluded.patch_sha256,
           verification_passed = excluded.verification_passed,
           verification_summary = excluded.verification_summary,
           verified_sha256 = excluded.verified_sha256,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.runId,
        input.agentId,
        input.stage,
        input.branch ?? null,
        input.exitCode,
        input.error ?? null,
        input.patchSha256 ?? null,
        verificationPassed,
        input.verificationSummary ?? null,
        input.verifiedSha256 ?? null,
        new Date().toISOString(),
      );
  }

  /**
   * Record a (re-)verification for an agent's current patch. Agent completion
   * fields are left untouched; an agent with no recorded completion stays that way.
   */
  recordVerification(input: RecordVerificationInput): void {
    this.db
      .prepare(
        `INSERT INTO agent_results (
           run_id, agent_id, stage, branch, exit_code, error, patch_sha256,
           verification_passed, verification_summary, verified_sha256, updated_at
         ) VALUES (?, ?, 'work', ?, NULL, NULL, NULL, ?, ?, ?, ?)
         ON CONFLICT(run_id, agent_id) DO UPDATE SET
           verification_passed = excluded.verification_passed,
           verification_summary = excluded.verification_summary,
           verified_sha256 = excluded.verified_sha256,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.runId,
        input.agentId,
        input.branch ?? null,
        input.passed ? 1 : 0,
        input.summary,
        input.verifiedSha256,
        new Date().toISOString(),
      );
  }

  listAgentResults(runId: string): AgentResultRecord[] {
    const rows = this.db
      .prepare(
        `SELECT run_id, agent_id, stage, branch, exit_code, error, patch_sha256,
                verification_passed, verification_summary, verified_sha256, updated_at
         FROM agent_results WHERE run_id = ? ORDER BY agent_id ASC`,
      )
      .all(runId) as unknown as RawAgentResultRow[];
    return rows.map(mapAgentResultRow);
  }
}
