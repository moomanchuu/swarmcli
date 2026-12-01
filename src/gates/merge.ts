import { createHash } from 'node:crypto';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { agentStage, type SwarmConfig } from '../config/schema.js';
import { BlackboardService, type BoardSnapshot, type ReviewRecord } from '../db/blackboard.js';
import { ProcessRegistry, type AgentResultRecord } from '../db/processes.js';
import { GitWorktreeManager, sanitizeGitSlug } from '../git/worktree.js';
import type { AgentRunResult } from '../runner/orchestrator.js';
import type { WorktreeVerificationResult } from './verifier.js';

export interface AgentDiffEntry {
  agentName: string;
  branch: string;
  worktreePath: string;
  changedFiles: string[];
  stat: string;
  patch: string;
  patchEncoding?: 'utf8' | 'base64';
  /** SHA-256 of the patch bytes; the identity reviews and verification are pinned to. */
  revision: string;
  verificationPassed: boolean;
  reviewApproved: boolean;
  eligibleToMerge: boolean;
  blockReasons: string[];
  warnings: string[];
}

export interface FileOverlapConflict {
  file: string;
  agents: string[];
}

export interface UnifiedDiffSummary {
  runId: string;
  repoRoot: string;
  agents: AgentDiffEntry[];
  overlappingFiles: FileOverlapConflict[];
  combinedStat: string;
  combinedPatch: string;
  readyToMerge: boolean;
  blockReasons: string[];
  warnings: string[];
}

export interface MergeGatePolicy {
  /** Every non-empty patch needs an eligible approval pinned to its exact revision. */
  requireApproval: boolean;
  /** Every non-empty patch needs a passing verification pinned to its exact revision. */
  requireVerification: boolean;
  /** Agents whose decisions count. When empty, any agent except the author and the workers counts. */
  reviewerAgents?: string[];
  workerAgents?: string[];
}

export interface MergeGateState {
  policy: MergeGatePolicy;
  /** All reviews for the run (unpaginated). */
  reviews: ReviewRecord[];
  openEscalations: number;
  /**
   * Outcomes persisted by the runner and `swarm verify`. Used when live
   * `agentResults` are not supplied; an agent without a record is blocked.
   */
  recordedResults?: AgentResultRecord[];
}

export interface BuildUnifiedDiffOptions {
  repoRoot: string;
  runId: string;
  agentResults?: AgentRunResult[];
  verificationByAgent?: Map<string, WorktreeVerificationResult>;
  /** Legacy input; prefer `gate`. Only its reviews and escalations are used. */
  board?: BoardSnapshot | null;
  gate?: MergeGateState;
}

export interface MergeGateOptions {
  repoRoot: string;
  runId: string;
  summary: UnifiedDiffSummary;
  commit?: boolean;
  commitMessage?: string;
  dryRun?: boolean;
  force?: boolean;
  cleanupWorktrees?: boolean;
  deleteBranches?: boolean;
}

export interface MergeGateResult {
  runId: string;
  dryRun: boolean;
  blocked: boolean;
  blockReasons: string[];
  mergedAgents: string[];
  appliedFiles: string[];
  commitSha: string | null;
  cleanedWorktrees: string[];
  keptWorktrees: string[];
}

const DEFAULT_POLICY: MergeGatePolicy = { requireApproval: true, requireVerification: false };

// Paths whose modification can change how code is built, verified, launched or
// trusted. Merging them is allowed but always called out.
const SENSITIVE_PATH_PATTERNS: RegExp[] = [
  /^swarm\.ya?ml$/i,
  /^\.swarm\//i,
  /^\.github\//i,
  /^\.gitlab-ci\.ya?ml$/i,
  /^\.husky\//i,
  /^\.githooks\//i,
  /^\.gitattributes$/i,
  /^\.gitmodules$/i,
  /(^|\/)package\.json$/i,
  /(^|\/)\.npmrc$/i,
  /(^|\/)\.envrc$/i,
  /(^|\/)Makefile$/,
];

/** Revision identity for a patch: SHA-256 of its raw bytes. Matches runner review requests. */
export function patchRevision(patch: string, encoding?: 'utf8' | 'base64'): string {
  return createHash('sha256').update(patch, encoding ?? 'utf8').digest('hex');
}

export function mergePolicyFromConfig(config: SwarmConfig): MergeGatePolicy {
  const entries = Object.entries(config.agents);
  return {
    requireApproval: config.verify.require_approval_before_merge,
    requireVerification: config.verify.commands.length > 0,
    reviewerAgents: entries.filter(([name, agent]) => agentStage(name, agent) === 'review').map(([name]) => name),
    workerAgents: entries.filter(([name, agent]) => agentStage(name, agent) === 'work').map(([name]) => name),
  };
}

/** Load everything the merge gate needs for a run from the blackboard database. */
export function loadMergeGateState(db: DatabaseSync, runId: string, config?: SwarmConfig): MergeGateState {
  const board = new BlackboardService(db, runId);
  return {
    policy: config ? mergePolicyFromConfig(config) : DEFAULT_POLICY,
    reviews: board.listAllReviews(runId),
    openEscalations: board.countOpenEscalations(runId),
    recordedResults: new ProcessRegistry(db).listAgentResults(runId),
  };
}

function execGit(args: string[], cwd: string): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      'git',
      args,
      { cwd, encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          rejectPromise(
            new Error(`git ${args.join(' ')} failed: ${stderr.trim() || error.message}`),
          );
          return;
        }
        resolvePromise(stdout);
      },
    );
  });
}

function runGitApply(
  args: string[],
  cwd: string,
  patchBuffer: Buffer,
): Promise<{ ok: boolean; stderr: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn('git', args, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const stderrChunks: Buffer[] = [];
    child.stderr.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    child.stdin.on('error', () => {
      // Ignore EPIPE if git fails early before consuming stdin.
    });

    child.once('error', (error) => {
      resolvePromise({ ok: false, stderr: error.message });
    });

    child.once('close', (code) => {
      resolvePromise({
        ok: code === 0,
        stderr: Buffer.concat(stderrChunks).toString('utf8').trim(),
      });
    });

    child.stdin.end(patchBuffer);
  });
}

function evaluateReviews(
  agentName: string,
  branch: string,
  revision: string,
  reviews: ReviewRecord[],
  policy: MergeGatePolicy,
): { approved: boolean; reason?: string } {
  const reviewers = policy.reviewerAgents ?? [];
  const workers = policy.workerAgents ?? [];
  const eligible = (review: ReviewRecord) =>
    review.targetAgent !== agentName &&
    (reviewers.length > 0 ? reviewers.includes(review.targetAgent) : !workers.includes(review.targetAgent));
  const branchReviews = reviews.filter((review) => review.branch === branch && eligible(review))
    .sort((a, b) => b.id - a.id);
  const current = branchReviews.filter((review) => review.revision === revision);

  const objection = current.find((review) => review.status !== 'approved');
  if (objection) {
    return { approved: false, reason: `Review #${objection.id} for ${branch} is "${objection.status}"` };
  }
  if (current.length > 0) {
    return { approved: true };
  }

  const latest = branchReviews[0];
  if (latest && latest.status !== 'approved') {
    return {
      approved: false,
      reason: `Review #${latest.id} for ${branch} is "${latest.status}" and the current patch has not been re-reviewed`,
    };
  }
  if (policy.requireApproval) {
    return {
      approved: false,
      reason: latest
        ? `Approval #${latest.id} for ${branch} covers an earlier patch; current patch ${revision.slice(0, 12)} is unreviewed`
        : `No approved review for ${branch} (patch ${revision.slice(0, 12)}); verify.require_approval_before_merge is enabled`,
    };
  }
  return { approved: true };
}

function readAgentNameFromWorktree(wtPath: string, fallbackBranch: string | null): string {
  try {
    const gitDir = execFileSyncSafeGitDir(wtPath);
    if (gitDir) {
      const metaPath = join(gitDir, 'swarm-session.json');
      if (existsSync(metaPath)) {
        const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as { agentName?: string };
        if (meta.agentName) {
          return meta.agentName;
        }
      }
    }
  } catch {
    // Fall back to branch slug below.
  }
  return fallbackBranch?.split('/').pop() || 'agent';
}

function execFileSyncSafeGitDir(wtPath: string): string | null {
  try {
    return execFileSync('git', ['rev-parse', '--absolute-git-dir'], {
      cwd: wtPath,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

/**
 * Overlaps across agents, treating paths case-insensitively (macOS/Windows
 * checkouts) and treating a file in one patch as conflicting with a directory
 * of the same name in another.
 */
function detectOverlaps(entries: Array<{ agentName: string; changedFiles: string[] }>): FileOverlapConflict[] {
  const key = (path: string) => path.normalize('NFC').toLowerCase();
  const files = new Map<string, { file: string; agents: Set<string> }>();
  const directories = new Map<string, Set<string>>();
  for (const entry of entries) {
    for (const file of entry.changedFiles) {
      const fileKey = key(file);
      const record = files.get(fileKey) ?? { file, agents: new Set<string>() };
      record.agents.add(entry.agentName);
      files.set(fileKey, record);
      const parts = fileKey.split('/');
      for (let depth = 1; depth < parts.length; depth += 1) {
        const dir = parts.slice(0, depth).join('/');
        const owners = directories.get(dir) ?? new Set<string>();
        owners.add(entry.agentName);
        directories.set(dir, owners);
      }
    }
  }

  const conflicts: FileOverlapConflict[] = [];
  for (const [fileKey, record] of files) {
    const agents = new Set(record.agents);
    for (const owner of directories.get(fileKey) ?? []) agents.add(owner);
    if (agents.size > 1) {
      conflicts.push({ file: record.file, agents: [...agents].sort() });
    }
  }
  return conflicts.sort((a, b) => a.file.localeCompare(b.file));
}

function sensitiveWarnings(changedFiles: string[]): string[] {
  return changedFiles
    .filter((file) => SENSITIVE_PATH_PATTERNS.some((pattern) => pattern.test(file)))
    .map((file) => `modifies sensitive path ${file}`);
}

/**
 * Build a unified multi-agent diff summary, detecting cross-agent file overlaps
 * and checking per-agent outcome, verification and review eligibility before merging.
 */
export async function buildUnifiedDiff(
  options: BuildUnifiedDiffOptions,
): Promise<UnifiedDiffSummary> {
  const repoRoot = resolve(options.repoRoot);
  const gate: MergeGateState = options.gate ?? {
    policy: DEFAULT_POLICY,
    reviews: options.board?.reviews ?? [],
    openEscalations: options.board?.escalations.filter((e) => e.status === 'open').length ?? 0,
  };
  const rawEntries: Array<{
    agentName: string;
    branch: string;
    worktreePath: string;
    changedFiles: string[];
    stat: string;
    patch: string;
    patchEncoding?: 'utf8' | 'base64';
    failure?: string;
    verification?: { passed: boolean; summary: string; revision?: string };
    warnings: string[];
  }> = [];

  if (options.agentResults) {
    for (const res of options.agentResults) {
      const verification = options.verificationByAgent?.get(res.agentName) ?? res.verification;
      rawEntries.push({
        agentName: res.agentName,
        branch: res.worktree.branch,
        worktreePath: res.worktree.path,
        changedFiles: res.diff.changedFiles,
        stat: res.diff.stat,
        patch: res.diff.patch,
        patchEncoding: res.diff.patchEncoding,
        failure: res.error
          ? `Agent failed: ${res.error}`
          : res.exit.code !== 0 ? `Agent failed: exit ${res.exit.code}` : undefined,
        verification: verification
          ? { passed: verification.passed, summary: verification.summary, revision: res.verifiedRevision }
          : undefined,
        warnings: [],
      });
    }
  } else {
    const manager = new GitWorktreeManager({ repoRoot });
    const runSlug = sanitizeGitSlug(options.runId);
    const runPrefix = `${resolve(manager.worktreeRootDir, runSlug)}/`;
    const worktrees = await manager.listWorktrees();
    const recorded = new Map((gate.recordedResults ?? []).map((record) => [record.agentId, record]));

    for (const wt of worktrees) {
      const matchesRun =
        wt.branch?.startsWith(`swarm/${runSlug}/`) || wt.path.startsWith(runPrefix);
      if (!matchesRun) {
        continue;
      }
      const agentName = readAgentNameFromWorktree(wt.path, wt.branch);
      const diff = await manager.getWorktreeDiff(wt.path);
      const record = recorded.get(agentName);
      const revision = patchRevision(diff.patch, diff.patchEncoding);
      let failure: string | undefined;
      if (!record || record.exitCode === null) {
        failure = `No recorded outcome for "${agentName}" (run interrupted or never finished)`;
      } else if (record.error) {
        failure = `Agent failed: ${record.error}`;
      } else if (record.exitCode !== 0) {
        failure = `Agent failed: exit ${record.exitCode}`;
      }
      const live = options.verificationByAgent?.get(agentName);
      const verification = live
        ? { passed: live.passed, summary: live.summary, revision }
        : record && record.verificationPassed !== null
          ? {
              passed: record.verificationPassed,
              summary: record.verificationSummary ?? '',
              revision: record.verifiedSha256 ?? undefined,
            }
          : undefined;
      const warnings: string[] = [];
      if (record?.patchSha256 && diff.patch && record.patchSha256 !== revision) {
        warnings.push('worktree changed after the run recorded its patch');
      }
      rawEntries.push({
        agentName,
        branch: wt.branch ?? `swarm/${runSlug}/${sanitizeGitSlug(agentName)}`,
        worktreePath: wt.path,
        changedFiles: diff.changedFiles,
        stat: diff.stat,
        patch: diff.patch,
        patchEncoding: diff.patchEncoding,
        failure,
        verification,
        warnings,
      });
    }
  }

  const overlappingFiles = detectOverlaps(rawEntries);
  const { policy } = gate;

  const agents: AgentDiffEntry[] = rawEntries.map((entry) => {
    const revision = patchRevision(entry.patch, entry.patchEncoding);
    const blockReasons: string[] = [];
    const warnings = [...entry.warnings, ...sensitiveWarnings(entry.changedFiles)];
    if (entry.failure) {
      blockReasons.push(entry.failure);
    }

    let verificationPassed = true;
    const verification = entry.verification;
    if (verification && !verification.passed) {
      verificationPassed = false;
      blockReasons.push(verification.summary || `Verification failed for ${entry.agentName}`);
    } else if (policy.requireVerification && entry.patch.length > 0) {
      if (!verification) {
        verificationPassed = false;
        blockReasons.push(`Verification has not run for ${entry.agentName}; run \`swarm verify ${options.runId}\``);
      } else if (verification.revision !== revision) {
        verificationPassed = false;
        blockReasons.push(
          `Verification for ${entry.agentName} does not cover the current patch; run \`swarm verify ${options.runId}\``,
        );
      }
    }

    const reviewCheck = entry.patch.length > 0
      ? evaluateReviews(entry.agentName, entry.branch, revision, gate.reviews, policy)
      : { approved: true };
    if (!reviewCheck.approved && reviewCheck.reason) {
      blockReasons.push(reviewCheck.reason);
    }

    return {
      agentName: entry.agentName,
      branch: entry.branch,
      worktreePath: entry.worktreePath,
      changedFiles: entry.changedFiles,
      stat: entry.stat,
      patch: entry.patch,
      ...(entry.patchEncoding ? { patchEncoding: entry.patchEncoding } : {}),
      revision,
      verificationPassed,
      reviewApproved: reviewCheck.approved,
      eligibleToMerge: blockReasons.length === 0,
      blockReasons,
      warnings,
    };
  });

  const statSections: string[] = [];
  const patchSections: string[] = [];
  for (const agent of agents) {
    if (agent.changedFiles.length === 0) {
      continue;
    }
    statSections.push(`--- ${agent.agentName} (${agent.branch}) ---\n${agent.stat}`);
    const printablePatch =
      agent.patchEncoding === 'base64'
        ? `[base64-encoded binary patch: ${agent.patch.length} chars]`
        : agent.patch.trimEnd();
    patchSections.push(`=== ${agent.agentName} (${agent.branch}) ===\n${printablePatch}`);
  }

  const summaryBlockReasons: string[] = [];
  if (overlappingFiles.length > 0) {
    summaryBlockReasons.push(
      `Overlapping modified files across agents: ${overlappingFiles
        .map((c) => `${c.file} (${c.agents.join(', ')})`)
        .join('; ')}`,
    );
  }

  const nonEmptyEntries = agents.filter((a) => a.patch.length > 0);
  if (nonEmptyEntries.length === 0) {
    summaryBlockReasons.push('No non-empty agent diffs available to merge.');
  }

  for (const agent of nonEmptyEntries) {
    if (!agent.eligibleToMerge) {
      summaryBlockReasons.push(...agent.blockReasons);
    }
  }

  if (gate.openEscalations > 0) {
    summaryBlockReasons.push(
      `${gate.openEscalations} open escalation(s) require resolution before merge.`,
    );
  }

  return {
    runId: options.runId,
    repoRoot,
    agents,
    overlappingFiles,
    combinedStat: statSections.join('\n\n'),
    combinedPatch: patchSections.join('\n\n'),
    readyToMerge: summaryBlockReasons.length === 0,
    blockReasons: summaryBlockReasons,
    warnings: nonEmptyEntries.flatMap((agent) => agent.warnings.map((warning) => `${agent.agentName}: ${warning}`)),
  };
}

export function formatUnifiedDiffReport(
  summary: UnifiedDiffSummary,
  options: { includePatch?: boolean } = {},
): string {
  const lines: string[] = [];
  lines.push(`=== Unified Diff (run: ${summary.runId}) ===`);
  lines.push(`Ready To Merge: ${summary.readyToMerge ? 'yes' : 'no'}`);

  if (summary.blockReasons.length > 0) {
    lines.push('Block Reasons:');
    for (const reason of summary.blockReasons) {
      lines.push(`  - ${reason}`);
    }
  }

  if (summary.warnings.length > 0) {
    lines.push('Warnings (inspect before merging):');
    for (const warning of summary.warnings) {
      lines.push(`  - ${warning}`);
    }
  }

  lines.push('');
  lines.push(`Agent Diffs (${summary.agents.length}):`);
  for (const agent of summary.agents) {
    const filesLabel =
      agent.changedFiles.length > 0 ? agent.changedFiles.join(', ') : '(no changes)';
    lines.push(
      `  - ${agent.agentName} [${agent.branch}] verify=${agent.verificationPassed ? 'ok' : 'fail'} review=${agent.reviewApproved ? 'ok' : 'blocked'}: ${filesLabel}`,
    );
  }

  if (summary.combinedStat) {
    lines.push('');
    lines.push(summary.combinedStat);
  }

  if (options.includePatch && summary.combinedPatch) {
    lines.push('');
    lines.push(summary.combinedPatch);
  }

  return lines.join('\n') + '\n';
}

function patchBytes(agent: AgentDiffEntry): Buffer {
  const bytes = Buffer.from(agent.patch, agent.patchEncoding ?? 'utf8');
  return bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a ? Buffer.concat([bytes, Buffer.from('\n')]) : bytes;
}

/**
 * Safely pre-validate and apply eligible agent diffs back into `repoRoot`,
 * optionally committing them and cleaning up merged worktrees.
 *
 * Holds the run lock for the whole operation (so an active run cannot be
 * merged or have its worktrees removed), re-checks that every worktree still
 * matches the summary, and applies all patches in one atomic `git apply`.
 */
export async function applyMergeGate(
  options: MergeGateOptions,
): Promise<MergeGateResult> {
  const repoRoot = resolve(options.repoRoot);
  const { summary } = options;
  const dryRun = Boolean(options.dryRun);
  const blocked = (blockReasons: string[]): MergeGateResult => ({
    runId: options.runId,
    dryRun,
    blocked: true,
    blockReasons,
    mergedAgents: [],
    appliedFiles: [],
    commitSha: null,
    cleanedWorktrees: [],
    keptWorktrees: summary.agents.map((a) => a.worktreePath),
  });

  if (summary.overlappingFiles.length > 0) {
    return blocked([
      `Refusing merge due to overlapping file edits: ${summary.overlappingFiles
        .map((item) => `${item.file} (${item.agents.join(', ')})`)
        .join('; ')}`,
    ]);
  }

  if (!summary.readyToMerge && !options.force) {
    return blocked([...summary.blockReasons]);
  }

  const candidates = summary.agents.filter(
    (agent) => agent.patch.length > 0 && (agent.eligibleToMerge || options.force),
  );
  if (candidates.length === 0) {
    return blocked(['No eligible non-empty agent patches to apply.']);
  }

  const manager = new GitWorktreeManager({ repoRoot });
  return manager.withRunLock(options.runId, async () => {
    // The summary was computed before the lock; make sure nothing changed since.
    for (const agent of candidates) {
      if (!existsSync(agent.worktreePath)) continue;
      const current = await manager.getWorktreeDiff(agent.worktreePath);
      if (patchRevision(current.patch, current.patchEncoding) !== agent.revision) {
        return blocked([`Worktree for "${agent.agentName}" changed after the diff was summarized; re-run swarm diff`]);
      }
    }

    // One combined patch: checked and applied atomically, including cross-patch conflicts.
    const combined = Buffer.concat(candidates.map(patchBytes));
    const check = await runGitApply(['apply', '--check', '--binary', '--whitespace=nowarn'], repoRoot, combined);
    if (!check.ok) {
      return blocked([`Combined patch (${candidates.map((a) => a.agentName).join(', ')}) failed git apply --check: ${check.stderr}`]);
    }

    const mergedAgents = candidates.map((a) => a.agentName);
    const appliedFiles = Array.from(new Set(candidates.flatMap((a) => a.changedFiles))).sort();

    if (options.commit) {
      const staged = await execGit(['diff', '--cached', '--name-only'], repoRoot);
      if (staged.trim()) {
        return blocked(['The index has staged changes that --commit would include; commit or unstage them first']);
      }
      const dirty = await execGit(
        ['--literal-pathspecs', 'status', '--porcelain', '--untracked-files=all', '--', ...appliedFiles],
        repoRoot,
      );
      if (dirty.trim()) {
        return blocked([
          `Local uncommitted changes in files the merge touches would be committed with it: ${dirty
            .trim().split('\n').map((line) => line.slice(3)).join(', ')}. Merge without --commit or commit them first`,
        ]);
      }
    }

    if (dryRun) {
      return {
        runId: options.runId,
        dryRun: true,
        blocked: false,
        blockReasons: [],
        mergedAgents,
        appliedFiles,
        commitSha: null,
        cleanedWorktrees: [],
        keptWorktrees: summary.agents.map((a) => a.worktreePath),
      };
    }

    const applied = await runGitApply(['apply', '--binary', '--whitespace=nowarn'], repoRoot, combined);
    if (!applied.ok) {
      // git apply is all-or-nothing, so the checkout is unchanged.
      throw new Error(`Failed applying combined patch: ${applied.stderr}`);
    }

    let commitSha: string | null = null;
    if (options.commit && appliedFiles.length > 0) {
      await execGit(['--literal-pathspecs', 'add', '--', ...appliedFiles], repoRoot);
      const message =
        options.commitMessage?.trim() ||
        `swarm: merge verified run ${options.runId} (${mergedAgents.join(', ')})`;
      await execGit(['commit', '-m', message], repoRoot);
      commitSha = (await execGit(['rev-parse', 'HEAD'], repoRoot)).trim();
    }

    const cleanedWorktrees: string[] = [];
    const keptWorktrees: string[] = [];
    const mergedSet = new Set(mergedAgents);
    const runSlug = sanitizeGitSlug(options.runId);

    if (options.cleanupWorktrees !== false) {
      for (const agent of summary.agents) {
        if (!mergedSet.has(agent.agentName) && agent.changedFiles.length > 0) {
          keptWorktrees.push(agent.worktreePath);
          continue;
        }
        if (existsSync(agent.worktreePath)) {
          await manager.removeWorktree(agent.worktreePath, {
            force: true,
            deleteBranch: Boolean(options.deleteBranches),
            branchName: agent.branch,
          });
          const baselineRef = `refs/swarm/baselines/${runSlug}/${sanitizeGitSlug(agent.agentName)}`;
          try {
            await execGit(['update-ref', '-d', baselineRef], repoRoot);
          } catch {
            // Ignore if baseline ref was already removed.
          }
          cleanedWorktrees.push(agent.worktreePath);
        }
      }

      const runDir = join(manager.worktreeRootDir, runSlug);
      if (existsSync(runDir) && readdirSync(runDir).length === 0) {
        rmdirSync(runDir);
      }
    } else {
      keptWorktrees.push(...summary.agents.map((a) => a.worktreePath));
    }

    return {
      runId: options.runId,
      dryRun: false,
      blocked: false,
      blockReasons: [],
      mergedAgents,
      appliedFiles,
      commitSha,
      cleanedWorktrees,
      keptWorktrees,
    };
  });
}
