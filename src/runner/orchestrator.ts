import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkManagedPath } from '../config/managed-path.js';
import { executablePath } from '../config/launch-policy.js';
import { agentStage, type AgentConfig, type SwarmConfig } from '../config/schema.js';
import { BlackboardService, type BoardSnapshot } from '../db/blackboard.js';
import { openBlackboardDb, resolveDbPath } from '../db/client.js';
import { ProcessRegistry, readOsProcessIdentity, type AgentProcessRecord, type RunTerminationReason } from '../db/processes.js';
import { RecoveryControl } from '../doctor/recovery.js';
import { CrashSafeEventLogger, resolveAgentLogPath } from '../doctor/event-log.js';
import {
  createAgentDriver,
  planMcpInjection,
  resolveDriverKind,
  resolveMcpBinPath,
  type AgentEvent,
  type AgentExitResult,
  type AgentLaunchSpec,
  type AgentSession,
  type DriverKind,
  type DriverMode,
} from '../drivers/index.js';
import {
  GitWorktreeManager,
  sanitizeGitSlug,
  type WorktreeDiff,
  type WorktreeInfo,
} from '../git/worktree.js';
import {
  buildCheckpointRetryPrompt,
  buildUnifiedDiff,
  evaluateCheckpointGate,
  mergePolicyFromConfig,
  patchRevision,
  runWorktreeVerification,
  type CheckpointRoundRecord,
  type UnifiedDiffSummary,
  type WorktreeVerificationResult,
} from '../gates/index.js';

export interface SwarmRunnerOptions {
  repoRoot: string;
  config: SwarmConfig;
  dbPath?: string;
  runId?: string;
  worktreeRootDir?: string;
  mcpServerBinPath?: string;
}

export interface PlanRunOptions {
  prompt: string;
  attach?: string;
  agentNames?: string[];
  driverOverride?: DriverMode;
}

export interface PlannedAgentLaunch {
  stage: 'work' | 'review';
  executable: string;
  agentName: string;
  cli: string;
  model?: string;
  role: string;
  permissions: 'read-only' | 'read-write';
  driverKind: DriverKind;
  worktreePath: string;
  branch: string;
  mcpConfigPath: string;
  mcpServerBinPath: string;
  args: string[];
}

export interface SwarmRunPlan {
  runId: string;
  repoRoot: string;
  dbPath: string;
  baseBranch: string;
  wipStrategy: SwarmConfig['git']['wip_strategy'];
  prompt: string;
  agents: PlannedAgentLaunch[];
}

export interface RunSwarmOptions extends PlanRunOptions {
  signal?: AbortSignal;
  keepWorktrees?: boolean;
  deleteBranchesOnCleanup?: boolean;
  checkpointSync?: boolean;
  onSession?: (name: string, session: AgentSession) => void;
  onEvent?: (event: AgentEvent, session: AgentSession) => void;
}

export interface AgentRunResult {
  agentName: string;
  driverKind: DriverKind;
  worktree: WorktreeInfo;
  exit: AgentExitResult;
  output: string;
  diff: WorktreeDiff;
  verification?: WorktreeVerificationResult;
  /** Patch revision (SHA-256) that `verification` passed against. */
  verifiedRevision?: string;
  checkpoints?: CheckpointRoundRecord[];
  /** Reviews a review-stage agent was assigned, keyed to the worker that authored each patch. */
  reviewAssignments?: Array<{ reviewId: number; worker: string }>;
  error?: string;
}

export interface SwarmRunResult {
  runId: string;
  dbPath: string;
  agents: AgentRunResult[];
  board: BoardSnapshot;
  unifiedDiff?: UnifiedDiffSummary;
  worktreesCleaned: boolean;
}

function generateRunId(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return `run-${stamp}-${randomUUID().slice(0, 6)}`;
}

export class SwarmRunner {
  readonly repoRoot: string;
  readonly config: SwarmConfig;
  readonly dbPath: string;
  readonly runId: string;
  readonly worktreeRootDir: string;
  readonly mcpServerBinPath: string;
  readonly worktreeManager: GitWorktreeManager;

  constructor(options: SwarmRunnerOptions) {
    this.repoRoot = resolve(options.repoRoot);
    this.config = options.config;
    this.runId = options.runId?.trim() || generateRunId();
    this.dbPath = resolveDbPath(options.dbPath, this.repoRoot);
    this.worktreeRootDir = resolve(
      options.worktreeRootDir ?? join(this.repoRoot, '.swarm', 'worktrees'),
    );
    this.mcpServerBinPath = resolveMcpBinPath(options.mcpServerBinPath);
    this.worktreeManager = new GitWorktreeManager({
      repoRoot: this.repoRoot,
      baseBranch: this.config.git.base_branch,
      worktreeRootDir: this.worktreeRootDir,
      wipStrategy: this.config.git.wip_strategy,
    });
  }

  private selectAgents(
    agentNames?: string[],
  ): Array<{ name: string; config: AgentConfig }> {
    const configuredEntries = Object.entries(this.config.agents);
    if (configuredEntries.length === 0) {
      throw new Error('No agents are configured in swarm.yaml');
    }

    if (!agentNames || agentNames.length === 0) {
      return configuredEntries.map(([name, config]) => ({ name, config }));
    }

    const selected: Array<{ name: string; config: AgentConfig }> = [];
    for (const rawName of agentNames) {
      const name = rawName.trim();
      if (!name) {
        continue;
      }
      const agentConfig = this.config.agents[name];
      if (!agentConfig) {
        throw new Error(
          `Unknown agent "${name}". Available agents: ${Object.keys(this.config.agents).join(', ')}`,
        );
      }
      selected.push({ name, config: agentConfig });
    }

    if (selected.length === 0) {
      throw new Error('No valid agents selected for run');
    }
    return selected;
  }

  planRun(options: PlanRunOptions): SwarmRunPlan {
    const selected = this.selectAgents(options.agentNames);
    const runSlug = sanitizeGitSlug(this.runId);
    const slugs = selected.map(({name}) => sanitizeGitSlug(name));
    if (new Set(slugs).size !== slugs.length) throw new Error('Agent names must have distinct Git path identifiers');

    const agents: PlannedAgentLaunch[] = selected.map(({ name, config }) => {
      const agentSlug = sanitizeGitSlug(name);
      const worktreePath = join(this.worktreeRootDir, runSlug, agentSlug);
      const branch = `swarm/${runSlug}/${agentSlug}`;
      const driverMode = options.driverOverride ?? config.driver;
      const launchSpec: AgentLaunchSpec = {
        agentName: name,
        cli: config.cli,
        model: config.model,
        role: config.role,
        permissions: config.permissions,
        worktreePath,
        repoRoot: this.repoRoot,
        prompt: options.prompt,
        dbPath: this.dbPath,
        runId: this.runId,
        driverMode,
        mcpServerBinPath: this.mcpServerBinPath,
        extraArgs: config.args,
      };

      const driverKind = resolveDriverKind(launchSpec);
      const launch = planMcpInjection({...launchSpec, attached:options.attach === name, singleTurn:true, driverMode:driverKind});
      const stage = agentStage(name, config);
      if (stage === 'review' && config.permissions !== 'read-only') throw new Error('Review stages require read-only permissions');
      return {
        agentName:name, cli:config.cli, ...(config.model ? {model: config.model} : {}), role:config.role, permissions:config.permissions,
        driverKind, stage, executable:executablePath(config.cli,this.repoRoot),
        worktreePath,
        branch,
        mcpConfigPath: launch.configPath,
        mcpServerBinPath: this.mcpServerBinPath,
        args: launch.args,
      };
    });

    if (options.attach && !agents.some(agent => agent.agentName === options.attach && agent.driverKind === 'pty')) {
      throw new Error('--attach needs a selected PTY agent');
    }
    return {
      runId: this.runId,
      repoRoot: this.repoRoot,
      dbPath: this.dbPath,
      baseBranch: this.config.git.base_branch,
      wipStrategy: this.config.git.wip_strategy,
      prompt: options.prompt,
      agents,
    };
  }

  private async execute(
    agent: PlannedAgentLaunch,
    worktree: WorktreeInfo,
    prompt: string,
    options: RunSwarmOptions,
    registry: ProcessRegistry,
    control: RecoveryControl,
  ): Promise<AgentRunResult> {
    const result: AgentRunResult = {
      agentName: agent.agentName, driverKind:agent.driverKind, worktree, output:'',
      exit:{code:1, signal:null}, diff:{changedFiles:[], stat:'', patch:''},
    };
    const config = this.config.agents[agent.agentName];
    const timeout = AbortSignal.timeout(config.timeout_ms);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    let logger: CrashSafeEventLogger | undefined;
    let previous: string | null = null;
    try {
      const logPath = resolveAgentLogPath(this.repoRoot, this.runId, agent.agentName);
      logger = new CrashSafeEventLogger(logPath);
      do {
        signal.throwIfAborted();
        const session = await createAgentDriver(agent.driverKind).launch({
          agentName: agent.agentName, cli: agent.executable, model: config.model, role: agent.role, permissions: agent.permissions,
          repoRoot: this.repoRoot, worktreePath: worktree.path, runId: this.runId, dbPath: this.dbPath,
          mcpServerBinPath: this.mcpServerBinPath, extraArgs: config.args, signal,
          singleTurn: true, attached: options.attach === agent.agentName, driverMode: agent.driverKind,
          prompt: previous ? prompt + '\nContinue the original task from the existing edits in this worktree. Inspect them before making changes.' : prompt,
        });
        const stop = () => { void session.stop(); };
        signal.addEventListener('abort', stop, {once:true});
        let record: AgentProcessRecord | undefined;
        let live: ReturnType<RecoveryControl['bind']> | undefined;
        let unsubscribe: (() => void) | undefined;
        try {
          if (signal.aborted) stop();
          if (session.pid !== undefined) {
            record = registry.registerProcess({
              runId: this.runId, agentId: agent.agentName, driver: agent.driverKind,
              pid: session.pid, pgid: session.pgid ?? session.pid, command: agent.executable,
              processStartedMarker: readOsProcessIdentity(session.pid).lstart,
              worktreePath: worktree.path, logPath,
            });
          }
          live = control.bind(agent.agentName, session, previous, signal);
          const seenToolCalls = new Set<string>();
          const isNewToolCall = (event: AgentEvent) => {
            if (event.type !== 'tool_call') return false;
            if (!event.toolCallId) return true;
            if (seenToolCalls.has(event.toolCallId)) return false;
            seenToolCalls.add(event.toolCallId);
            return true;
          };
          unsubscribe = session.onEvent(event => {
            logger!.append(event);
            live!.observe(event);
            if (record) {
              try {
                registry.recordProcessEvent(record.id, {
                  timestamp: event.timestamp,
                  status: event.type === 'status' ? (event.status === 'killed' ? 'stopped' : event.status) : undefined,
                  toolCallDelta: isNewToolCall(event) ? 1 : 0,
                  outputBytesDelta: event.type === 'output' ? Buffer.byteLength(event.text) : 0,
                });
              } catch { /* Telemetry can be temporarily unavailable during a repair. */ }
            }
            if (event.type === 'output') result.output = (result.output + event.text).slice(-65536);
            options.onEvent?.(event,session);
          });
          options.onSession?.(agent.agentName, session);
          result.exit = await session.waitForExit();
          result.error = result.exit.taskError;
          signal.throwIfAborted();
        } finally {
          unsubscribe?.();
          signal.removeEventListener('abort',stop);
          await session.stop();
          const completed = result.exit.code === 0 && !result.error && !signal.aborted;
          live?.finish(completed);
          if (record) {
            registry.finishProcess(record.id, {
              status: live?.restarting || options.signal?.aborted ? 'stopped' : completed ? 'completed' : 'failed',
              exitCode: result.exit.code, exitSignal: result.exit.signal, error: result.error,
            });
          }
        }
        previous = live.restarting ? live.id : null;
        if (previous) {
          result.exit = {code:1,signal:null};
          result.error = undefined;
        }
      } while (previous);
    } catch (error) {
      result.error = timeout.aborted ? `Agent timed out after ${config.timeout_ms} ms` : error instanceof Error ? error.message : String(error);
    } finally { logger?.close(); }

    try {
      result.diff = await this.worktreeManager.getWorktreeDiff(worktree.path,worktree.baseSha,worktree.baselineTree);
      if (agent.permissions === 'read-only' && (result.diff.changedFiles.length || await this.worktreeManager.changedReadOnlyCheckout(worktree))) {
        result.error = [result.error, 'Read-only agent modified the worktree'].filter(Boolean).join('; ');
      }
    } catch (error) {
      result.error = [result.error, `Diff collection failed: ${error}`].filter(Boolean).join('; ');
    }
    return result;
  }

  private async executeReview(
    reviewer: PlannedAgentLaunch,
    worktree: WorktreeInfo,
    workers: AgentRunResult[],
    board: BlackboardService,
    options: RunSwarmOptions,
    registry: ProcessRegistry,
    control: RecoveryControl,
  ): Promise<AgentRunResult> {
    const assignments: Array<{ reviewId: number; worker: string }> = [];
    const pendingIds: number[] = [];
    const instructions = [options.prompt];
    const skipped = (error: unknown): AgentRunResult => ({
      agentName: reviewer.agentName,
      driverKind: reviewer.driverKind,
      worktree,
      exit: {code: 1, signal: null},
      diff: {patch: '', changedFiles: [], stat: ''},
      output: '',
      reviewAssignments: assignments,
      error: error instanceof Error ? error.message : String(error),
    });
    try {
      options.signal?.throwIfAborted();
      const failed = workers.find(worker => worker.error || worker.exit.code !== 0);
      if (failed) throw new Error(`Review skipped because worker "${failed.agentName}" failed`);
      const existing = board.listAllReviews();
      for (const worker of workers) {
        const {patch, patchEncoding} = worker.diff;
        if (!patch) continue;
        const revision = patchRevision(patch, patchEncoding);
        // A patch this reviewer already approved (e.g. an unchanged worker in a
        // later review round) does not need to be reviewed again.
        const approved = existing.find(review =>
          review.branch === worker.worktree.branch && review.requesterAgent === worker.agentName &&
          review.targetAgent === reviewer.agentName && review.revision === revision && review.status === 'approved');
        if (approved) {
          assignments.push({reviewId: approved.id, worker: worker.agentName});
          continue;
        }
        const request = board.requestReview({
          requesterAgent: worker.agentName,
          targetAgent: reviewer.agentName,
          branch: worker.worktree.branch,
          revision,
          patch,
          patchEncoding,
        });
        if (!request.review) throw new Error(request.error ?? 'Review could not be scheduled');
        const id = request.review.id;
        assignments.push({reviewId: id, worker: worker.agentName});
        pendingIds.push(id);
        instructions.push(`Read assigned patch #${id} (${revision}) with read_review_patch through its last page, then submit_review for that ID.`);
        if (patchEncoding) instructions.push('Decode the concatenated base64 pages to inspect the original Git patch bytes.');
      }
    } catch (error) {
      return skipped(error);
    }

    // Skip relaunching only when every assigned patch is already approved
    // (a later review round); a reviewer with no worker patches still runs.
    if (assignments.length > 0 && pendingIds.length === 0) {
      return {
        agentName: reviewer.agentName, driverKind: reviewer.driverKind, worktree, output: '',
        exit: {code: 0, signal: null}, diff: {patch: '', changedFiles: [], stat: ''}, reviewAssignments: assignments,
      };
    }

    const result = await this.execute(reviewer, worktree, instructions.join('\n'), options, registry, control);
    result.reviewAssignments = assignments;
    for (const id of pendingIds) {
      const status = board.reviewStatus(id);
      if (status !== 'approved') {
        result.error = [result.error, `Review #${id} is ${status ?? 'missing'}`].filter(Boolean).join('; ');
      }
    }
    return result;
  }

  /**
   * Run one worker to completion, then gate it on `verify.commands`, feeding
   * failures back as checkpoint retries up to `triage.max_review_rounds`.
   * After verification the diff is re-collected so the recorded patch is the
   * exact tree that was verified.
   */
  private async runWorker(
    workerPlan: PlannedAgentLaunch,
    wt: WorktreeInfo,
    prompt: string,
    options: RunSwarmOptions,
    registry: ProcessRegistry,
    control: RecoveryControl,
    blackboard: BlackboardService,
  ): Promise<AgentRunResult> {
    let workerResult = await this.execute(workerPlan, wt, prompt, options, registry, control);

    const shouldVerify =
      options.checkpointSync !== false &&
      this.config.verify.commands.length > 0 &&
      !options.signal?.aborted &&
      !workerResult.error &&
      workerResult.exit.code === 0;
    if (!shouldVerify) {
      return workerResult;
    }

    const checkpoints: CheckpointRoundRecord[] = [];
    const maxRounds = this.config.triage.max_review_rounds;
    let round = 1;

    while (true) {
      const verification = await runWorktreeVerification({
        agentName: workerPlan.agentName,
        worktreePath: wt.path,
        repoRoot: this.repoRoot,
        commands: this.config.verify.commands,
        timeoutMs: this.config.verify.timeout_ms,
        passEnv: this.config.verify.env,
        signal: options.signal,
      });

      const checkpoint = evaluateCheckpointGate({
        agentName: workerPlan.agentName,
        branch: wt.branch,
        verification,
        reviewStatus: 'skipped',
        round,
        maxRounds,
        blackboard,
      });
      checkpoints.push(checkpoint);
      workerResult.verification = verification;
      workerResult.checkpoints = checkpoints;

      if (checkpoint.decision === 'passed') {
        try {
          workerResult.diff = await this.worktreeManager.getWorktreeDiff(wt.path, wt.baseSha, wt.baselineTree);
          workerResult.verifiedRevision = patchRevision(workerResult.diff.patch, workerResult.diff.patchEncoding);
        } catch (error) {
          workerResult.error = [workerResult.error, `Diff collection failed: ${error}`].filter(Boolean).join('; ');
        }
        break;
      }

      if (checkpoint.decision === 'retry' && !options.signal?.aborted) {
        const retryPrompt = buildCheckpointRetryPrompt(prompt, checkpoint);
        workerResult = await this.execute(workerPlan, wt, retryPrompt, options, registry, control);
        workerResult.verification = verification;
        workerResult.checkpoints = checkpoints;
        if (workerResult.error || workerResult.exit.code !== 0 || options.signal?.aborted) {
          break;
        }
        round += 1;
        continue;
      }

      workerResult.error = [workerResult.error, checkpoint.summary].filter(Boolean).join('; ');
      break;
    }

    return workerResult;
  }

  private persistResults(registry: ProcessRegistry, plan: SwarmRunPlan, results: AgentRunResult[]): void {
    for (const result of results) {
      const stage = plan.agents.find(agent => agent.agentName === result.agentName)?.stage ?? 'work';
      const revision = result.diff.patch ? patchRevision(result.diff.patch, result.diff.patchEncoding) : null;
      try {
        registry.recordAgentResult({
          runId: this.runId,
          agentId: result.agentName,
          stage,
          branch: result.worktree.branch,
          exitCode: result.exit.code,
          error: result.error ?? null,
          patchSha256: revision,
          verificationPassed: result.verification ? result.verification.passed : null,
          verificationSummary: result.verification?.summary ?? null,
          verifiedSha256: result.verifiedRevision ?? null,
        });
      } catch {
        // Best effort: a missing record blocks merge rather than permitting it.
      }
    }
  }

  async run(options: RunSwarmOptions): Promise<SwarmRunResult> {
    options.signal?.throwIfAborted();
    const plan = this.planRun(options);
    if (this.dbPath === ':memory:') throw new Error('Swarm agents need a shared blackboard file');
    if (process.platform === 'win32') throw new Error('Swarm process groups require POSIX');
    for (const agent of plan.agents) {
      agent.executable = executablePath(agent.cli,this.repoRoot,true);
      checkManagedPath(this.repoRoot, agent.mcpConfigPath);
      if (agent.driverKind === 'pty') executablePath(existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3',this.repoRoot,true);
    }
    accessSync(this.mcpServerBinPath, constants.R_OK);
    for (const suffix of ['', '-wal', '-shm', '-journal']) checkManagedPath(this.repoRoot, this.dbPath + suffix);
    return this.worktreeManager.withRunLock(this.runId, async cleanup => {
      await this.worktreeManager.checkDestinations(plan.agents);
      const snapshot = this.config.git.wip_strategy === 'copy_to_worktree' ? await this.worktreeManager.captureWipSnapshot() : undefined;
      options.signal?.throwIfAborted();
      const base = await this.worktreeManager.prepareBase(this.runId, this.config.git.base_branch === 'HEAD' ? snapshot?.headSha : this.config.git.base_branch);
      const db = openBlackboardDb(this.dbPath);
      const blackboard = new BlackboardService(db, this.runId);
      const registry = new ProcessRegistry(db);
      const worktrees = new Map<string,WorktreeInfo>();
      let runAgents: AgentRunResult[] = [];
      let runFailed = false;
      let recovery: RecoveryControl | undefined;
      try {
        blackboard.configureRun(this.config.triage.max_review_rounds);
        registry.startRun({ runId: this.runId, prompt: options.prompt, repoRoot: this.repoRoot });
        try {
          for (const agent of plan.agents) {
            options.signal?.throwIfAborted();
            const worktree = await this.worktreeManager.createWorktree({
              runId:this.runId, agentName:agent.agentName, snapshot, dbPath:this.dbPath, preparedBaseSha:base,
            });
            worktrees.set(agent.agentName,worktree);
          }
        } catch (error) {
          const rollbackErrors: string[] = [];
          for (const wt of worktrees.values()) {
            try { await this.worktreeManager.rollbackSetup(wt); }
            catch (failure) { rollbackErrors.push(`${wt.path}: ${failure}`); }
          }
          if (rollbackErrors.length) throw new Error(`${error}. Setup rollback: ${rollbackErrors.join('; ')}`, {cause:error});
          throw error;
        }

        const control = RecoveryControl.open(this.repoRoot, this.dbPath, this.runId, true)!;
        recovery = control;
        const workers = plan.agents.filter(a => a.stage === 'work');
        const reviewers = plan.agents.filter(a => a.stage === 'review');
        let completed = await Promise.all(workers.map(workerPlan =>
          this.runWorker(workerPlan, worktrees.get(workerPlan.agentName)!, options.prompt, options, registry, control, blackboard)
        ));
        const runReviews = () => Promise.all(reviewers.map(reviewer =>
          this.executeReview(reviewer, worktrees.get(reviewer.agentName)!, completed, blackboard, options, registry, control)
        ));
        let reviews = await runReviews();

        // Review checkpoint sync: send requested changes back to the authoring
        // worker, then re-verify and re-review, up to triage.max_review_rounds.
        const maxRounds = this.config.triage.max_review_rounds;
        for (let round = 1; reviewers.length > 0 && !options.signal?.aborted; round += 1) {
          const feedback = new Map<string, string[]>();
          for (const review of reviews) {
            for (const {reviewId, worker} of review.reviewAssignments ?? []) {
              const record = blackboard.getReview(reviewId);
              if (record?.status === 'changes_requested') {
                feedback.set(worker, [...(feedback.get(worker) ?? []), `${review.agentName}: ${record.feedback ?? ''}`.trim()]);
              }
            }
          }
          if (feedback.size === 0) break;

          completed = await Promise.all(completed.map(async worker => {
            const notes = feedback.get(worker.agentName);
            if (!notes) return worker;
            const checkpoint = evaluateCheckpointGate({
              agentName: worker.agentName,
              branch: worker.worktree.branch,
              verification: null,
              reviewStatus: 'changes_requested',
              reviewFeedback: notes.join('\n\n'),
              round,
              maxRounds,
              blackboard,
            });
            const checkpoints = [...(worker.checkpoints ?? []), checkpoint];
            if (checkpoint.decision !== 'retry') {
              return {...worker, checkpoints, error: [worker.error, checkpoint.summary].filter(Boolean).join('; ')};
            }
            const previous = worker.diff.patch ? patchRevision(worker.diff.patch, worker.diff.patchEncoding) : '';
            const workerPlan = workers.find(plan => plan.agentName === worker.agentName)!;
            const next = await this.runWorker(
              workerPlan, worker.worktree, buildCheckpointRetryPrompt(options.prompt, checkpoint),
              options, registry, control, blackboard,
            );
            next.checkpoints = [...checkpoints, ...(next.checkpoints ?? [])];
            const revised = next.diff.patch ? patchRevision(next.diff.patch, next.diff.patchEncoding) : '';
            if (!next.error && revised === previous) {
              next.error = 'Worker made no changes in response to review feedback';
            }
            return next;
          }));
          // Re-review only when some worker actually produced a revision; otherwise
          // keep this round's review results as the final word.
          const revised = completed.some(worker => feedback.has(worker.agentName) && !worker.error && worker.exit.code === 0);
          if (!revised) break;
          reviews = await runReviews();
        }
        runAgents = [...completed,...reviews];
        this.persistResults(registry, plan, runAgents);
        const board = blackboard.readBoard();
        const unifiedDiff = await buildUnifiedDiff({
          repoRoot: this.repoRoot,
          runId: this.runId,
          agentResults: runAgents,
          gate: {
            policy: mergePolicyFromConfig(this.config),
            reviews: blackboard.listAllReviews(),
            openEscalations: blackboard.countOpenEscalations(),
          },
        });
        let worktreesCleaned = false;
        if (!options.signal?.aborted && this.config.git.auto_cleanup_worktrees && !options.keepWorktrees &&
            runAgents.every(agent => !agent.error && agent.exit.code === 0)) {
          worktreesCleaned = (await cleanup(options.deleteBranchesOnCleanup ?? true)).keptPaths.length === 0;
        }
        return {runId:this.runId,dbPath:this.dbPath,agents:runAgents,board,unifiedDiff,worktreesCleaned};
      } catch (error) {
        runFailed = true;
        throw error;
      } finally {
        const terminationReason: Exclude<RunTerminationReason, 'running'> = options.signal?.aborted
          ? (options.signal.reason === 'sigterm' ? 'sigterm' : 'sigint')
          : runFailed || runAgents.some(agent => agent.error || agent.exit.code !== 0)
            ? 'failed'
            : 'completed';
        try {
          registry.finishRun({ runId: this.runId, terminationReason });
        } catch {
          // Ignore registry finish errors during teardown.
        }
        recovery?.close();
        blackboard.close();
      }
    });
  }

  async cleanupRun(options?: {
    deleteBranches?: boolean;
  }): Promise<{ removedPaths: string[]; keptPaths: string[] }> {
    return this.worktreeManager.cleanupRun(this.runId, options);
  }
}
