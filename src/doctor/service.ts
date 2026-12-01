import { execFileSync } from 'node:child_process';
import { constants as fsConstants, accessSync, existsSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { executablePath } from '../config/launch-policy.js';
import { loadSwarmConfig } from '../config/schema.js';
import { BlackboardService, type BoardSnapshot } from '../db/blackboard.js';
import { openBlackboardDb, repositoryRoot, resolveDbPath } from '../db/client.js';
import {
  ProcessRegistry,
  isPidAlive,
  readOsProcessIdentity,
  type AgentProcessRecord,
  type OsProcessIdentity,
  type RunRecord,
} from '../db/processes.js';
import { resolveMcpBinPath } from '../drivers/mcp-inject.js';
import { GitWorktreeManager, sanitizeGitSlug } from '../git/worktree.js';
import { detectLogAnomalies, type DoctorAnomaly } from './analyzers.js';
import { RecoveryControl, repairLive, type LiveFixOptions, type LiveRepairReport } from './recovery.js';
import { readAgentLog } from './event-log.js';

export interface SwarmDoctorOptions {
  repoRoot?: string;
  dbPath?: string;
  configPath?: string;
  mcpServerBinPath?: string;
  stallThresholdMs?: number;
  readProcessIdentity?: (pid: number) => OsProcessIdentity;
}

export interface DoctorEnvironmentCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface DoctorProcessReport {
  process: AgentProcessRecord;
  os: OsProcessIdentity;
  identityMatches: boolean;
  survivingAfterRunEnd: boolean;
  anomalies: DoctorAnomaly[];
}

export interface DoctorWorktreeReport {
  path: string;
  branch: string | null;
  changedFiles: string[];
}

export interface DoctorStatusReport {
  healthy: boolean;
  repoRoot: string;
  dbPath: string;
  environment: DoctorEnvironmentCheck[];
  targetRun: RunRecord | null;
  processes: DoctorProcessReport[];
  board: BoardSnapshot | null;
  worktrees: DoctorWorktreeReport[];
  anomalies: DoctorAnomaly[];
}

export interface DoctorStopOptions {
  target: string;
  runId?: string;
  force?: boolean;
  releaseClaims?: boolean;
  graceMs?: number;
}

export type StopActionResult =
  | 'stopped'
  | 'force_killed'
  | 'already_dead'
  | 'refused_identity_mismatch';

export interface StopTargetResult {
  processId: number;
  runId: string;
  agentId: string;
  pid: number;
  pgid: number;
  action: StopActionResult;
  releasedClaims: string[];
  detail: string;
}

export interface DoctorFixOptions extends LiveFixOptions {
  runId?: string;
  dryRun?: boolean;
}

export interface FixRunResult {
  repairs: LiveRepairReport[];
  runId: string | null;
  dryRun: boolean;
  markedCrashedProcessIds: number[];
  markedCrashedRun: boolean;
  releasedClaimPaths: string[];
  prunedWorktrees: boolean;
  notes: string[];
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

function identitiesMatch(
  record: AgentProcessRecord,
  os: OsProcessIdentity,
): boolean {
  if (!os.alive) {
    return false;
  }
  if (record.processStartedMarker) {
    return os.lstart !== null && record.processStartedMarker === os.lstart;
  }
  if (record.command && os.command) {
    return os.command.includes(record.command);
  }
  return true;
}

function sendPosixSignal(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') {
      return false;
    }
    throw error;
  }
}

function signalProcessTree(
  record: AgentProcessRecord,
  signal: NodeJS.Signals,
): boolean {
  // For PTY sessions on POSIX, `record.pid` is the Python supervisor that owns
  // the inner `pty.fork()` process group and forwards SIGTERM/SIGUSR1 cleanly.
  if (record.driver === 'pty') {
    return sendPosixSignal(record.pid, signal);
  }

  // For ACP/solo sessions spawned detached, signal the negative PGID first.
  if (process.platform !== 'win32' && record.pgid > 0) {
    try {
      process.kill(-record.pgid, signal);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ESRCH' && code !== 'EPERM') {
        throw error;
      }
    }
  }
  return sendPosixSignal(record.pid, signal);
}

function checkRunLockHeld(repoRoot: string, runId: string): boolean {
  try {
    const common = execFileSync(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    const lockFile = join(common, 'swarm-locks', `${sanitizeGitSlug(runId)}.db`);
    if (!existsSync(lockFile)) {
      return false;
    }
    const db = new DatabaseSync(lockFile);
    try {
      db.exec('BEGIN IMMEDIATE');
      db.exec('ROLLBACK');
      return false;
    } catch (error) {
      return (error as { errcode?: number }).errcode === 5;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

/**
 * Out-of-band Swarm Doctor providing zero-token post-`Ctrl+C` status
 * inspection, loop/stall detection, safe PID-verified process termination, and cleanup.
 */
export class SwarmDoctor {
  readonly repoRoot: string;
  readonly dbPath: string;
  readonly configPath?: string;
  readonly mcpServerBinPath: string;
  readonly stallThresholdMs: number;
  private readonly readProcessIdentity: (pid: number) => OsProcessIdentity;

  constructor(options: SwarmDoctorOptions = {}) {
    this.repoRoot = resolve(options.repoRoot ?? repositoryRoot());
    this.dbPath = resolveDbPath(options.dbPath, this.repoRoot);
    this.configPath = options.configPath;
    this.mcpServerBinPath = resolveMcpBinPath(options.mcpServerBinPath);
    this.stallThresholdMs = options.stallThresholdMs ?? 60_000;
    this.readProcessIdentity = options.readProcessIdentity ?? readOsProcessIdentity;
  }

  private checkEnvironment(): DoctorEnvironmentCheck[] {
    const checks: DoctorEnvironmentCheck[] = [];

    const [major, minor] = process.versions.node.split('.').map(Number);
    const nodeOk = (major ?? 0) > 24 || ((major ?? 0) === 24 && (minor ?? 0) >= 1);
    checks.push({
      name: 'node',
      ok: nodeOk,
      detail: `v${process.versions.node} (requires >=24.1.0)`,
    });

    try {
      const gitVersion = execFileSync('git', ['--version'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      checks.push({ name: 'git', ok: true, detail: gitVersion });
    } catch {
      checks.push({ name: 'git', ok: false, detail: 'git executable not found' });
    }

    let mcpReadable = false;
    try {
      accessSync(this.mcpServerBinPath, fsConstants.R_OK);
      mcpReadable = true;
    } catch {
      mcpReadable = false;
    }
    checks.push({
      name: 'mcp-bin',
      ok: mcpReadable,
      detail: mcpReadable
        ? this.mcpServerBinPath
        : `Missing ${this.mcpServerBinPath} (run npm run build)`,
    });

    const cfgPath = this.configPath
      ? resolve(this.repoRoot, this.configPath)
      : join(this.repoRoot, 'swarm.yaml');
    if (existsSync(cfgPath)) {
      try {
        const config = loadSwarmConfig(cfgPath);
        for (const [agentName, agent] of Object.entries(config.agents)) {
          try {
            const resolvedBin = executablePath(agent.cli, this.repoRoot, true);
            checks.push({
              name: `agent:${agentName}`,
              ok: true,
              detail: `${agent.cli} -> ${resolvedBin}`,
            });
          } catch (error) {
            checks.push({
              name: `agent:${agentName}`,
              ok: false,
              detail: error instanceof Error ? error.message : String(error),
            });
          }
        }
      } catch (error) {
        checks.push({
          name: 'swarm.yaml',
          ok: false,
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return checks;
  }

  private openExistingDb(): DatabaseSync | null {
    if (this.dbPath !== ':memory:' && !existsSync(this.dbPath)) {
      return null;
    }
    return openBlackboardDb(this.dbPath);
  }

  async status(options: { runId?: string; nowMs?: number } = {}): Promise<DoctorStatusReport> {
    const environment = this.checkEnvironment();
    const db = this.openExistingDb();
    const anomalies: DoctorAnomaly[] = [];

    if (!db) {
      return {
        healthy: environment.every((item) => item.ok),
        repoRoot: this.repoRoot,
        dbPath: this.dbPath,
        environment,
        targetRun: null,
        processes: [],
        board: null,
        worktrees: [],
        anomalies,
      };
    }

    try {
      const registry = new ProcessRegistry(db);
      const targetRun = options.runId
        ? registry.getRun(options.runId)
        : registry.getLatestRun({ preferProblematic: true });

      const targetRunId = options.runId ?? targetRun?.runId;
      const blackboard = targetRunId ? new BlackboardService(db, targetRunId) : null;
      const board = blackboard ? blackboard.readBoard() : null;
      const records = targetRunId ? registry.listProcesses(targetRunId) : [];

      // Inspect worktrees for the target run if this is a git repo.
      const worktreeReports: DoctorWorktreeReport[] = [];
      const changedFilesByAgent = new Map<string, number>();
      if (targetRunId) {
        try {
          const manager = new GitWorktreeManager({ repoRoot: this.repoRoot });
          const runSlug = sanitizeGitSlug(targetRunId);
          const allWts = await manager.listWorktrees();
          const runDirPrefix = `${resolve(manager.worktreeRootDir, runSlug)}/`;

          for (const wt of allWts) {
            const matchesSlug =
              wt.branch?.startsWith(`swarm/${runSlug}/`) ||
              wt.path.includes(`/${runSlug}/`) ||
              wt.path.startsWith(runDirPrefix);
            if (!matchesSlug) {
              continue;
            }
            let changedFiles: string[] = [];
            try {
              const diff = await manager.getWorktreeDiff(wt.path);
              changedFiles = diff.changedFiles;
            } catch {
              changedFiles = [];
            }
            const agentSlug = wt.branch?.split('/').pop();
            if (agentSlug) {
              changedFilesByAgent.set(agentSlug, changedFiles.length);
            }
            worktreeReports.push({
              path: wt.path,
              branch: wt.branch,
              changedFiles,
            });
            if (changedFiles.length > 0 && targetRun && targetRun.terminationReason !== 'running') {
              anomalies.push({
                kind: 'unmerged_worktree',
                severity: 'info',
                summary: `Preserved worktree ${wt.branch ?? wt.path} has ${changedFiles.length} unmerged changed file(s)`,
                detail: changedFiles.join(', '),
              });
            }
          }
        } catch {
          // Not a git repository or git unavailable; skip worktree checks.
        }
      }

      const processReports: DoctorProcessReport[] = [];
      const aliveByAgent = new Map<string, boolean>();

      for (const record of records) {
        const os = this.readProcessIdentity(record.pid);
        const identityMatches = identitiesMatch(record, os);
        const isAlive = os.alive && identityMatches;

        if (isAlive) {
          aliveByAgent.set(record.agentId, true);
        } else if (!aliveByAgent.has(record.agentId)) {
          aliveByAgent.set(record.agentId, false);
        }

        const survivingAfterRunEnd =
          isAlive &&
          targetRun !== null &&
          targetRun.terminationReason !== 'running';

        const events = readAgentLog(record.logPath);
        const changedFilesCount = changedFilesByAgent.get(sanitizeGitSlug(record.agentId));
        const procAnomalies = detectLogAnomalies(events, {
          agentId: record.agentId,
          processId: record.id,
          pid: record.pid,
          status: record.status,
          alive: isAlive,
          lastEventAt: record.lastEventAt,
          nowMs: options.nowMs,
          stallThresholdMs: this.stallThresholdMs,
          outputBytes: record.outputBytes,
          toolCallCount: record.toolCallCount,
          worktreeChangedFilesCount: changedFilesCount,
        });

        if (survivingAfterRunEnd) {
          procAnomalies.unshift({
            kind: 'surviving_process',
            severity: 'critical',
            agentId: record.agentId,
            processId: record.id,
            pid: record.pid,
            summary: `Agent "${record.agentId}" (PID ${record.pid}) survived run termination (${targetRun.terminationReason})`,
            suggestedAction: `Run "swarm doctor stop ${record.agentId} --run ${record.runId}"`,
          });
        } else if (
          !isAlive &&
          (record.status === 'starting' ||
            record.status === 'running' ||
            record.status === 'waiting_permission')
        ) {
          procAnomalies.unshift({
            kind: 'dead_process',
            severity: 'warning',
            agentId: record.agentId,
            processId: record.id,
            pid: record.pid,
            summary: `Process #${record.id} (${record.agentId}) is marked ${record.status} in DB but PID ${record.pid} is no longer alive`,
            suggestedAction: `Run "swarm doctor fix --run ${record.runId}"`,
          });
        }

        anomalies.push(...procAnomalies);
        processReports.push({
          process: record,
          os,
          identityMatches,
          survivingAfterRunEnd,
          anomalies: procAnomalies,
        });
      }

      // Blackboard anomalies
      if (board && targetRunId) {
        const runEnded = !targetRun || targetRun.terminationReason !== 'running';

        for (const claim of board.claims) {
          const agentAlive = aliveByAgent.get(claim.agentId) ?? false;
          const hasDeadTrackedAgent =
            aliveByAgent.has(claim.agentId) && aliveByAgent.get(claim.agentId) === false;
          if (!agentAlive && (hasDeadTrackedAgent || runEnded)) {
            anomalies.push({
              kind: 'stale_claim',
              severity: 'warning',
              agentId: claim.agentId,
              summary: `Stale file claim #${claim.id} on "${claim.path}" held by inactive agent "${claim.agentId}"`,
              suggestedAction: `Run "swarm doctor fix --run ${targetRunId}" or "swarm recover ${claim.id}"`,
            });
          }
        }

        for (const esc of board.escalations) {
          if (esc.status === 'open') {
            const isConvergence = esc.question.toLowerCase().includes('convergence cap');
            anomalies.push({
              kind: isConvergence ? 'blackboard_thrashing' : 'open_escalation',
              severity: isConvergence ? 'warning' : 'info',
              agentId: esc.agentId,
              summary: `Open escalation #${esc.id} (${esc.agentId}): ${esc.question}`,
              suggestedAction: `Run "swarm resolve ${esc.id} <answer> --run ${targetRunId}"`,
            });
          }
        }

        for (const rev of board.reviews) {
          if (rev.status === 'pending') {
            const reviewerAlive = aliveByAgent.get(rev.targetAgent) ?? false;
            const hasDeadTrackedReviewer =
              aliveByAgent.has(rev.targetAgent) && aliveByAgent.get(rev.targetAgent) === false;
            if (!reviewerAlive && (hasDeadTrackedReviewer || runEnded)) {
              anomalies.push({
                kind: 'stuck_review',
                severity: 'warning',
                agentId: rev.targetAgent,
                summary: `Pending review #${rev.id} (${rev.branch}) awaiting inactive reviewer "${rev.targetAgent}"`,
              });
            }
          }
        }

        if (targetRun && targetRun.terminationReason !== 'running' && checkRunLockHeld(this.repoRoot, targetRunId)) {
          anomalies.push({
            kind: 'locked_run_orphan',
            severity: 'warning',
            summary: `Run lock for "${targetRunId}" is still held after termination (${targetRun.terminationReason})`,
          });
        }
      }

      const hasCriticalOrWarning = anomalies.some(
        (item) => item.severity === 'critical' || item.severity === 'warning',
      );
      const envOk = environment.every((item) => item.ok);

      return {
        healthy: envOk && !hasCriticalOrWarning,
        repoRoot: this.repoRoot,
        dbPath: this.dbPath,
        environment,
        targetRun,
        processes: processReports,
        board,
        worktrees: worktreeReports,
        anomalies,
      };
    } finally {
      db.close();
    }
  }

  async stop(options: DoctorStopOptions): Promise<StopTargetResult[]> {
    const db = this.openExistingDb();
    if (!db) {
      throw new Error(`No blackboard database found at ${this.dbPath}`);
    }

    try {
      const registry = new ProcessRegistry(db);
      const targetRunId =
        options.runId ??
        registry.getLatestRun({ preferProblematic: true })?.runId;
      if (!targetRunId) {
        throw new Error('No recorded runs found to stop.');
      }

      const runProcesses = registry.listProcesses(targetRunId);
      const trimmedTarget = options.target.trim();
      if (!trimmedTarget) {
        throw new Error('Specify an agent name, tracked PID, or "all".');
      }

      const isNumericTarget = /^\d+$/.test(trimmedTarget);
      let matched: AgentProcessRecord[];

      if (trimmedTarget === 'all') {
        matched = runProcesses.filter(
          (proc) =>
            proc.status === 'starting' ||
            proc.status === 'running' ||
            proc.status === 'waiting_permission' ||
            isPidAlive(proc.pid),
        );
      } else if (isNumericTarget) {
        const numeric = Number(trimmedTarget);
        matched = runProcesses.filter(
          (proc) => proc.pid === numeric || proc.id === numeric,
        );
        if (matched.length === 0) {
          throw new Error(
            `PID/process "${trimmedTarget}" is not registered in Swarm run "${targetRunId}". Refusing to signal an untracked host PID.`,
          );
        }
      } else {
        matched = runProcesses.filter((proc) => proc.agentId === trimmedTarget);
        if (matched.length === 0) {
          throw new Error(
            `No tracked process for agent "${trimmedTarget}" in run "${targetRunId}".`,
          );
        }
      }

      const blackboard = new BlackboardService(db, targetRunId);
      const graceMs = options.graceMs ?? 1500;
      const results: StopTargetResult[] = [];

      for (const proc of matched) {
        const os = this.readProcessIdentity(proc.pid);
        if (!os.alive) {
          if (
            proc.status === 'starting' ||
            proc.status === 'running' ||
            proc.status === 'waiting_permission'
          ) {
            registry.markProcessStatus(proc.id, 'stopped', 'Already exited before doctor stop');
          }
          const releasedClaims = options.releaseClaims
            ? blackboard.releaseFiles({ releaseAll: true, agentId: proc.agentId }).releasedPaths
            : [];
          results.push({
            processId: proc.id,
            runId: proc.runId,
            agentId: proc.agentId,
            pid: proc.pid,
            pgid: proc.pgid,
            action: 'already_dead',
            releasedClaims,
            detail: `PID ${proc.pid} was already dead.`,
          });
          continue;
        }

        if (!identitiesMatch(proc, os)) {
          results.push({
            processId: proc.id,
            runId: proc.runId,
            agentId: proc.agentId,
            pid: proc.pid,
            pgid: proc.pgid,
            action: 'refused_identity_mismatch',
            releasedClaims: [],
            detail: `Refused to signal PID ${proc.pid}: OS process identity (${os.lstart ?? os.command ?? 'unknown'}) does not match tracked marker (${proc.processStartedMarker ?? proc.command}).`,
          });
          continue;
        }

        signalProcessTree(proc, 'SIGTERM');

        const deadline = Date.now() + graceMs;
        while (isPidAlive(proc.pid) && Date.now() < deadline) {
          await sleepMs(50);
        }

        let action: StopActionResult = 'stopped';
        if (isPidAlive(proc.pid)) {
          if (options.force) {
            if (proc.driver === 'pty') {
              sendPosixSignal(proc.pid, 'SIGUSR1');
              await sleepMs(250);
            }
            if (isPidAlive(proc.pid)) {
              signalProcessTree(proc, 'SIGKILL');
              await sleepMs(150);
            }
            action = 'force_killed';
          } else {
            throw new Error(
              `Process ${proc.pid} (${proc.agentId}) did not exit within ${graceMs}ms after SIGTERM. Re-run with --force.`,
            );
          }
        }

        registry.markProcessStatus(proc.id, 'stopped', `Stopped by swarm doctor (${action})`);
        const releasedClaims = options.releaseClaims
          ? blackboard.releaseFiles({ releaseAll: true, agentId: proc.agentId }).releasedPaths
          : [];

        results.push({
          processId: proc.id,
          runId: proc.runId,
          agentId: proc.agentId,
          pid: proc.pid,
          pgid: proc.pgid,
          action,
          releasedClaims,
          detail: `Sent ${action === 'force_killed' ? 'SIGTERM -> SIGKILL' : 'SIGTERM'} to ${proc.agentId} (PID ${proc.pid}).`,
        });
      }

      return results;
    } finally {
      db.close();
    }
  }

  async fix(options: DoctorFixOptions = {}): Promise<FixRunResult> {
    const dryRun = options.dryRun ?? false;
    const result: FixRunResult = {
      repairs:[], runId: options.runId ?? null, dryRun, markedCrashedProcessIds: [], markedCrashedRun:false,
      releasedClaimPaths:[], prunedWorktrees:false, notes:[],
    };
    if (!existsSync(this.dbPath)) {
      result.notes.push('No recorded swarm database for this checkout.');
      return result;
    }
    const db = new DatabaseSync(this.dbPath, {readOnly:dryRun});
    let control: RecoveryControl | undefined;
    try {
      db.exec('PRAGMA busy_timeout=3000');
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runs'").get()) {
        result.notes.push('This database contains no recorded swarm runs.');
        return result;
      }
      const registry = new ProcessRegistry(db);
      const run = options.runId ? registry.getRun(options.runId) : registry.getLatestRun({preferProblematic:true});
      if (!run || !existsSync(run.repoRoot) || realpathSync(repositoryRoot(run.repoRoot)) !== realpathSync(repositoryRoot(this.repoRoot))) {
        result.notes.push('No matching managed run in this checkout. Manual claims are preserved.');
        return result;
      }
      result.runId = run.runId;
      const locked = checkRunLockHeld(run.repoRoot,run.runId);
      if (locked) control = RecoveryControl.open(run.repoRoot,this.dbPath,run.runId,false,dryRun);
      const waiters: {agent:string; path:string; afterId:number}[] = [];
      const repairClaims = (live: boolean) => {
        // Pin both the ownership checks and the exact releases to one database snapshot.
        db.exec(dryRun ? 'BEGIN' : 'BEGIN IMMEDIATE');
        try {
          const current = registry.getRun(run.runId);
          if (current?.startedAt !== run.startedAt) throw new Error('Run changed; inspect again');
          const records = registry.listProcesses(run.runId).filter(p => p.startedAt >= run.startedAt);
          const byAgent = new Map(records.map(p => [p.agentId,p]));
          const sessions = control?.list() ?? [];
          const dead = new Set<string>();
          for (const proc of byAgent.values()) {
            if (this.readProcessIdentity(proc.pid).alive) continue;
            if (proc.pgid <= 1 || (proc.driver === 'pty' && proc.pgid === proc.pid)) {
              result.notes.push(`${proc.agentId}: worker group unavailable in the recorded attempt; ownership cannot be verified.`);
              continue;
            }
            {
              try { process.kill(-proc.pgid,0); continue; }
              catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue; }
            }
            // While the coordinator owns the run, trust its terminal attempt only.
            if (live && sessions.filter(s => s.agent === proc.agentId).at(-1)?.state !== 'failed') continue;
            dead.add(proc.agentId);
            if (['starting','running','waiting_permission'].includes(proc.status)) {
              result.markedCrashedProcessIds.push(proc.id);
              if (!dryRun) registry.markProcessStatus(proc.id,'crashed','Tracked process exited');
            }
          }
          if (!live && current.terminationReason === 'running' && dead.size === byAgent.size) {
            result.markedCrashedRun = true;
            if (!dryRun) registry.finishRun({runId:run.runId,terminationReason:'crashed'});
          }
          const hasWaiters = !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='claim_waiters'").get();
          const claims = db.prepare("SELECT * FROM file_claims WHERE run_id=? AND status='active'").all(run.runId);
          for (const claim of claims) {
            const owner = byAgent.get(String(claim.agent_id));
            if (!owner || !dead.has(owner.agentId) || String(claim.claimed_at) < owner.startedAt ||
                (owner.exitedAt && String(claim.claimed_at) > owner.exitedAt)) continue;
            const blocked = hasWaiters ? db.prepare('SELECT agent,path FROM claim_waiters WHERE claim_id=?')
              .all(claim.id).filter(row => sessions.some(s => s.agent === row.agent && s.state === 'active')) : [];
            if (live && !blocked.length) continue;
            result.releasedClaimPaths.push(String(claim.path));
            for (const row of blocked) {
              const last = db.prepare('SELECT max(id) AS id FROM file_claims WHERE run_id=?').get(run.runId);
              waiters.push({agent:String(row.agent), path:String(row.path), afterId:Number(last?.id ?? 0)});
              result.notes.push(`${row.agent} was blocked on ${row.path} by ${owner.agentId}.`);
            }
            if (!dryRun) db.prepare("UPDATE file_claims SET status='released', released_at=? WHERE run_id=? AND id=? AND status='active'")
              .run(new Date().toISOString(),run.runId,claim.id);
          }
          db.exec('COMMIT');
        } catch (error) { db.exec('ROLLBACK'); throw error; }
      };
      // Explicit live actions are limited to the chosen session.
      if (!options.restart && !options.answer) {
        if (!locked && !dryRun) {
          await new GitWorktreeManager({repoRoot:run.repoRoot}).withRunLock(run.runId,async () => repairClaims(false));
        } else if (!locked || control) repairClaims(locked);
      }
      if (!dryRun && waiters.length) {
        const deadline = Date.now() + 3000;
        while (waiters.length && Date.now() < deadline) {
          await sleepMs(100);
          for (let i = waiters.length - 1; i >= 0; i--) {
            const w = waiters[i];
            const acquired = db.prepare('SELECT 1 FROM file_claims WHERE run_id=? AND agent_id=? AND path=? AND id>?')
              .get(run.runId,w.agent,w.path,w.afterId);
            if (acquired) {
              result.notes.push(`${w.agent} acquired ${w.path} after release.`);
              waiters.splice(i,1);
            }
          }
        }
        for (const w of waiters) result.notes.push(`${w.agent}: claim released; retry of ${w.path} still unverified.`);
      }
      if (control) result.repairs = await repairLive(control,options,dryRun,this.stallThresholdMs,result.notes);
      else result.notes.push(locked ? 'Coordinator is busy or lacks live recovery support.' : 'No live coordinator to answer or restart an agent.');
      if (!result.notes.length) result.notes.push('No actionable blocker observed.');
      return result;
    } finally { control?.close(); db.close(); }
  }
}
