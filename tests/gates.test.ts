import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseSwarmConfig } from '../src/config/schema.js';
import { GitWorktreeManager } from '../src/git/worktree.js';
import {
  applyMergeGate,
  buildUnifiedDiff,
  patchRevision,
  runWorktreeVerification,
  type MergeGatePolicy,
  type MergeGateState,
} from '../src/gates/index.js';
import type { ReviewRecord } from '../src/db/blackboard.js';
import { openBlackboardDb } from '../src/db/client.js';
import { ProcessRegistry, type AgentResultRecord } from '../src/db/processes.js';
import { SwarmRunner } from '../src/runner/orchestrator.js';

const tempDirs: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function createTempRepo(prefix = 'swarm-gates-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  git(dir, 'init');
  git(dir, 'config', 'user.name', 'Swarm Test');
  git(dir, 'config', 'user.email', 'swarm@example.com');
  writeFileSync(join(dir, 'app.txt'), 'initial\n', 'utf8');
  git(dir, 'add', 'app.txt');
  git(dir, 'commit', '-m', 'Initial commit');
  return dir;
}

const OPEN_POLICY: MergeGatePolicy = { requireApproval: false, requireVerification: false };

function okRecord(runId: string, agentId: string, extra: Partial<AgentResultRecord> = {}): AgentResultRecord {
  return {
    runId, agentId, stage: 'work', branch: null, exitCode: 0, error: null, patchSha256: null,
    verificationPassed: null, verificationSummary: null, verifiedSha256: null,
    updatedAt: new Date().toISOString(), ...extra,
  };
}

function gateFor(runId: string, agents: string[], overrides: Partial<MergeGateState> = {}): MergeGateState {
  return {
    policy: OPEN_POLICY,
    reviews: [],
    openEscalations: 0,
    recordedResults: agents.map((agent) => okRecord(runId, agent)),
    ...overrides,
  };
}

function review(id: number, fields: Partial<ReviewRecord>): ReviewRecord {
  const now = new Date().toISOString();
  return {
    id, runId: 'r', requesterAgent: 'builder', targetAgent: 'auditor', branch: 'b', revision: null,
    summary: null, round: 1, maxRounds: 2, status: 'approved', feedback: 'ok', createdAt: now, updatedAt: now,
    ...fields,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('runWorktreeVerification', () => {
  it('runs sequential commands, captures failure output, and enforces timeouts', async () => {
    const repoRoot = createTempRepo();

    const passRes = await runWorktreeVerification({
      agentName: 'builder',
      worktreePath: repoRoot,
      repoRoot,
      commands: [
        { name: 'step-1', command: process.execPath, args: ['-e', 'console.log("OK_1")'] },
        { name: 'step-2', command: process.execPath, args: ['-e', 'console.log("OK_2")'] },
      ],
    });
    expect(passRes.passed).toBe(true);
    expect(passRes.steps).toHaveLength(2);
    expect(passRes.steps[0]?.stdout).toContain('OK_1');

    const failRes = await runWorktreeVerification({
      agentName: 'builder',
      worktreePath: repoRoot,
      repoRoot,
      commands: [
        { name: 'lint', command: process.execPath, args: ['-e', 'console.error("BAD_LINT");process.exit(2)'] },
        { name: 'test', command: process.execPath, args: ['-e', 'console.log("SHOULD_NOT_RUN")'] },
      ],
    });
    expect(failRes.passed).toBe(false);
    expect(failRes.steps).toHaveLength(1);
    expect(failRes.steps[0]?.stderr).toContain('BAD_LINT');

    const timeoutRes = await runWorktreeVerification({
      agentName: 'builder',
      worktreePath: repoRoot,
      repoRoot,
      timeoutMs: 150,
      commands: [
        { name: 'hang', command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] },
      ],
    });
    expect(timeoutRes.passed).toBe(false);
    expect(timeoutRes.steps[0]?.timedOut).toBe(true);
  });
});

describe('Checkpoint sync retries & convergence cap in SwarmRunner', () => {
  it('retries worker when verification fails and succeeds once fixed on round 2', async () => {
    const repoRoot = createTempRepo();
    const workerScript = `
      const fs = require('fs');
      const prompt = process.env.SWARM_PROMPT || '';
      if (prompt.includes('Retry Round 2')) {
        fs.writeFileSync('result.txt', 'GOOD');
      } else {
        fs.writeFileSync('result.txt', 'BROKEN');
      }
    `;
    const verifyScript = `
      const fs = require('fs');
      const val = fs.existsSync('result.txt') ? fs.readFileSync('result.txt', 'utf8') : '';
      if (val !== 'GOOD') {
        console.error('Expected GOOD in result.txt, got ' + val);
        process.exit(1);
      }
      console.log('VERIFIED_GOOD');
    `;

    const config = parseSwarmConfig(
      JSON.stringify({
        version: 1,
        default_agent: 'builder',
        triage: { mode: 'manual', max_review_rounds: 2 },
        agents: {
          builder: {
            cli: process.execPath,
            role: 'Build feature',
            permissions: 'read-write',
            driver: 'pty',
            args: ['-e', workerScript],
          },
        },
        verify: {
          require_approval_before_merge: false,
          commands: [{ name: 'check-result', command: process.execPath, args: ['-e', verifyScript] }],
        },
      }),
    );

    const runner = new SwarmRunner({ repoRoot, config, runId: 'cp-retry-pass' });
    const result = await runner.run({ prompt: 'Write GOOD to result.txt', keepWorktrees: true });

    const builder = result.agents[0]!;
    expect(builder.error).toBeUndefined();
    expect(builder.verification?.passed).toBe(true);
    expect(builder.checkpoints?.map((c) => c.decision)).toEqual(['retry', 'passed']);
    expect(result.unifiedDiff?.readyToMerge).toBe(true);
    expect(result.unifiedDiff?.agents[0]?.changedFiles).toEqual(['result.txt']);
  });

  it('escalates to user and preserves worktree when verification fails through max_review_rounds', async () => {
    const repoRoot = createTempRepo();
    const workerScript = `require('fs').writeFileSync('result.txt', 'STILL_BROKEN');`;
    const verifyScript = `console.error('ASSERT_FAIL'); process.exit(1);`;

    const config = parseSwarmConfig(
      JSON.stringify({
        version: 1,
        default_agent: 'builder',
        triage: { mode: 'manual', max_review_rounds: 2 },
        agents: {
          builder: {
            cli: process.execPath,
            role: 'Build feature',
            permissions: 'read-write',
            driver: 'pty',
            args: ['-e', workerScript],
          },
        },
        verify: {
          commands: [{ name: 'unit-test', command: process.execPath, args: ['-e', verifyScript] }],
        },
      }),
    );

    const runner = new SwarmRunner({ repoRoot, config, runId: 'cp-escalate' });
    const result = await runner.run({ prompt: 'Try task' });

    const builder = result.agents[0]!;
    expect(builder.error).toContain('escalated');
    expect(builder.checkpoints?.map((c) => c.decision)).toEqual(['retry', 'escalated']);
    expect(result.worktreesCleaned).toBe(false);
    expect(existsSync(builder.worktree.path)).toBe(true);
    expect(result.board.escalations.some((e) => e.status === 'open')).toBe(true);
  });
});

describe('Unified Diff & Merge Gate', () => {
  it('merges non-overlapping multi-agent diffs, commits, and cleans up worktrees/branches', async () => {
    const repoRoot = createTempRepo();
    const manager = new GitWorktreeManager({ repoRoot });
    const wtA = await manager.createWorktree({ runId: 'merge-ok', agentName: 'agent-a' });
    const wtB = await manager.createWorktree({ runId: 'merge-ok', agentName: 'agent-b' });

    writeFileSync(join(wtA.path, 'feature-a.txt'), 'from A\n', 'utf8');
    writeFileSync(join(wtB.path, 'feature-b.txt'), 'from B\n', 'utf8');
    // Unrelated local WIP in repoRoot must NOT be committed when merge commits appliedFiles
    writeFileSync(join(repoRoot, 'local-wip.txt'), 'keep untracked\n', 'utf8');

    const summary = await buildUnifiedDiff({ repoRoot, runId: 'merge-ok', gate: gateFor('merge-ok', ['agent-a', 'agent-b']) });
    expect(summary.readyToMerge).toBe(true);
    expect(summary.overlappingFiles).toEqual([]);
    expect(summary.combinedStat).toContain('feature-a.txt');
    expect(summary.combinedStat).toContain('feature-b.txt');

    const dry = await applyMergeGate({ repoRoot, runId: 'merge-ok', summary, dryRun: true });
    expect(dry.blocked).toBe(false);
    expect(dry.dryRun).toBe(true);
    expect(dry.appliedFiles).toEqual(['feature-a.txt', 'feature-b.txt']);
    expect(existsSync(join(repoRoot, 'feature-a.txt'))).toBe(false);

    const merged = await applyMergeGate({
      repoRoot,
      runId: 'merge-ok',
      summary,
      commit: true,
      commitMessage: 'feat: merge agent-a and agent-b',
      deleteBranches: true,
    });
    expect(merged.blocked).toBe(false);
    expect(merged.mergedAgents).toEqual(['agent-a', 'agent-b']);
    expect(merged.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(readFileSync(join(repoRoot, 'feature-a.txt'), 'utf8')).toBe('from A\n');
    expect(readFileSync(join(repoRoot, 'feature-b.txt'), 'utf8')).toBe('from B\n');
    expect(existsSync(wtA.path)).toBe(false);
    expect(existsSync(wtB.path)).toBe(false);
    expect(git(repoRoot, 'branch', '--list', 'swarm/merge-ok/*')).toBe('');
    expect(git(repoRoot, 'show', '--name-only', '--pretty=', 'HEAD').split('\n').sort()).toEqual([
      'feature-a.txt',
      'feature-b.txt',
    ]);
    expect(existsSync(join(repoRoot, 'local-wip.txt'))).toBe(true);
  });

  it('blocks overlapping agent file edits and conflicting active-branch patches without mutating repoRoot', async () => {
    const repoRoot = createTempRepo();
    const manager = new GitWorktreeManager({ repoRoot });
    const wt1 = await manager.createWorktree({ runId: 'overlap-run', agentName: 'one' });
    const wt2 = await manager.createWorktree({ runId: 'overlap-run', agentName: 'two' });

    writeFileSync(join(wt1.path, 'app.txt'), 'edit from one\n', 'utf8');
    writeFileSync(join(wt2.path, 'app.txt'), 'edit from two\n', 'utf8');

    const overlapSummary = await buildUnifiedDiff({ repoRoot, runId: 'overlap-run', gate: gateFor('overlap-run', ['one', 'two']) });
    expect(overlapSummary.readyToMerge).toBe(false);
    expect(overlapSummary.overlappingFiles).toEqual([{ file: 'app.txt', agents: ['one', 'two'] }]);

    const blockedOverlap = await applyMergeGate({
      repoRoot,
      runId: 'overlap-run',
      summary: overlapSummary,
    });
    expect(blockedOverlap.blocked).toBe(true);
    expect(readFileSync(join(repoRoot, 'app.txt'), 'utf8')).toBe('initial\n');

    // Now test git apply --check conflict against modified active branch
    const wt3 = await manager.createWorktree({ runId: 'conflict-run', agentName: 'solo' });
    writeFileSync(join(wt3.path, 'app.txt'), 'worktree change\n', 'utf8');
    writeFileSync(join(repoRoot, 'app.txt'), 'conflicting main change\n', 'utf8');

    const conflictSummary = await buildUnifiedDiff({ repoRoot, runId: 'conflict-run', gate: gateFor('conflict-run', ['solo']) });
    expect(conflictSummary.readyToMerge).toBe(true);
    const blockedApply = await applyMergeGate({
      repoRoot,
      runId: 'conflict-run',
      summary: conflictSummary,
    });
    expect(blockedApply.blocked).toBe(true);
    expect(blockedApply.blockReasons[0]).toContain('git apply --check');
    expect(readFileSync(join(repoRoot, 'app.txt'), 'utf8')).toBe('conflicting main change\n');
  });
});

describe('Phase 4 CLI commands (diff, merge)', () => {
  const cli = resolve('dist/cli.js');

  it('supports swarm diff, merge --dry-run, confirmation guardrail, and merge --yes --commit', async () => {
    const repoRoot = createTempRepo();
    const manager = new GitWorktreeManager({ repoRoot });
    const wt = await manager.createWorktree({ runId: 'cli-merge', agentName: 'builder' });
    writeFileSync(join(wt.path, 'cli-added.txt'), 'via cli\n', 'utf8');
    writeFileSync(join(repoRoot, 'swarm.yaml'), 'version: 1\nverify:\n  require_approval_before_merge: false\n', 'utf8');
    const db = openBlackboardDb(join(repoRoot, '.swarm', 'blackboard.db'));
    const registry = new ProcessRegistry(db);
    registry.startRun({ runId: 'cli-merge', prompt: 'p', repoRoot });
    registry.recordAgentResult({ runId: 'cli-merge', agentId: 'builder', stage: 'work', exitCode: 0 });
    registry.finishRun({ runId: 'cli-merge', terminationReason: 'completed' });
    db.close();

    const diffRes = spawnSync(
      process.execPath,
      [cli, 'diff', 'cli-merge', '--json'],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    expect(diffRes.status).toBe(0);
    const diffJson = JSON.parse(diffRes.stdout);
    expect(diffJson.readyToMerge).toBe(true);
    expect(diffJson.agents[0]?.changedFiles).toEqual(['cli-added.txt']);

    const dryMerge = spawnSync(
      process.execPath,
      [cli, 'merge', 'cli-merge', '--dry-run', '--json'],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    expect(dryMerge.status).toBe(0);
    expect(JSON.parse(dryMerge.stdout).dryRun).toBe(true);

    // Non-interactive merge without --yes must fail
    const blockedMerge = spawnSync(
      process.execPath,
      [cli, 'merge', 'cli-merge'],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    expect(blockedMerge.status).toBe(1);
    expect(blockedMerge.stderr).toContain('--yes');

    const okMerge = spawnSync(
      process.execPath,
      [cli, 'merge', 'cli-merge', '--yes', '--commit', '--delete-branches', '--json'],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    expect(okMerge.status).toBe(0);
    const mergeJson = JSON.parse(okMerge.stdout);
    expect(mergeJson.blocked).toBe(false);
    expect(mergeJson.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(readFileSync(join(repoRoot, 'cli-added.txt'), 'utf8')).toBe('via cli\n');
  });
});

describe('Merge gate hardening (audit regressions)', () => {
  async function singleAgentRun(runId: string, agent = 'builder', file = 'feature.txt') {
    const repoRoot = createTempRepo();
    const manager = new GitWorktreeManager({ repoRoot });
    const wt = await manager.createWorktree({ runId, agentName: agent });
    writeFileSync(join(wt.path, file), 'agent work\n', 'utf8');
    return { repoRoot, manager, wt };
  }

  it('blocks agents with no recorded outcome or a recorded failure, even without approval policy', async () => {
    const { repoRoot, wt } = await singleAgentRun('interrupted');
    const missing = await buildUnifiedDiff({ repoRoot, runId: 'interrupted', gate: gateFor('interrupted', []) });
    expect(missing.readyToMerge).toBe(false);
    expect(missing.blockReasons.join('\n')).toContain('No recorded outcome for "builder"');

    const failed = await buildUnifiedDiff({
      repoRoot, runId: 'interrupted',
      gate: gateFor('interrupted', [], { recordedResults: [okRecord('interrupted', 'builder', { error: 'Agent timed out after 10 ms' })] }),
    });
    expect(failed.readyToMerge).toBe(false);
    expect(failed.blockReasons.join('\n')).toContain('timed out');
    const merge = await applyMergeGate({ repoRoot, runId: 'interrupted', summary: failed });
    expect(merge.blocked).toBe(true);
    expect(existsSync(join(repoRoot, 'feature.txt'))).toBe(false);
    expect(existsSync(wt.path)).toBe(true);
  });

  it('defaults to strict policy when no gate state is supplied', async () => {
    const { repoRoot } = await singleAgentRun('no-gate');
    const summary = await buildUnifiedDiff({ repoRoot, runId: 'no-gate' });
    expect(summary.readyToMerge).toBe(false);
  });

  it('pins approvals to the exact patch revision and to eligible reviewers', async () => {
    const { repoRoot, wt } = await singleAgentRun('pinned');
    const branch = wt.branch;
    const policy: MergeGatePolicy = { requireApproval: true, requireVerification: false, reviewerAgents: ['auditor'], workerAgents: ['builder', 'helper'] };
    const current = (await new GitWorktreeManager({ repoRoot }).getWorktreeDiff(wt.path));
    const revision = patchRevision(current.patch, current.patchEncoding);
    const build = (reviews: ReviewRecord[]) =>
      buildUnifiedDiff({ repoRoot, runId: 'pinned', gate: gateFor('pinned', ['builder'], { policy, reviews }) });

    expect((await build([])).blockReasons.join('\n')).toContain('No approved review');
    // Approval for an older patch does not carry over.
    expect((await build([review(1, { branch, revision: 'a'.repeat(64) })])).readyToMerge).toBe(false);
    // A worker approving another worker's patch does not count.
    expect((await build([review(2, { branch, revision, targetAgent: 'helper' })])).readyToMerge).toBe(false);
    // A later friendly approval cannot override the configured reviewer's objection.
    expect((await build([
      review(3, { branch, revision, status: 'changes_requested' }),
      review(4, { branch, revision, targetAgent: 'helper' }),
    ])).readyToMerge).toBe(false);
    expect((await build([review(5, { branch, revision })])).readyToMerge).toBe(true);
  });

  it('requires verification pinned to the current patch when verify commands are configured', async () => {
    const { repoRoot, wt } = await singleAgentRun('verified');
    const diff = await new GitWorktreeManager({ repoRoot }).getWorktreeDiff(wt.path);
    const revision = patchRevision(diff.patch, diff.patchEncoding);
    const policy: MergeGatePolicy = { requireApproval: false, requireVerification: true };
    const build = (record: Partial<AgentResultRecord>) => buildUnifiedDiff({
      repoRoot, runId: 'verified',
      gate: gateFor('verified', [], { policy, recordedResults: [okRecord('verified', 'builder', record)] }),
    });
    expect((await build({})).blockReasons.join('\n')).toContain('Verification has not run');
    expect((await build({ verificationPassed: true, verifiedSha256: 'b'.repeat(64) })).blockReasons.join('\n'))
      .toContain('does not cover the current patch');
    expect((await build({ verificationPassed: false, verificationSummary: 'tests failed', verifiedSha256: revision })).readyToMerge).toBe(false);
    expect((await build({ verificationPassed: true, verifiedSha256: revision })).readyToMerge).toBe(true);
  });

  it('detects case-insensitive and file-versus-directory overlaps', async () => {
    const repoRoot = createTempRepo();
    const manager = new GitWorktreeManager({ repoRoot });
    const a = await manager.createWorktree({ runId: 'case-run', agentName: 'a' });
    const b = await manager.createWorktree({ runId: 'case-run', agentName: 'b' });
    writeFileSync(join(a.path, 'Notes.md'), 'A\n');
    writeFileSync(join(a.path, 'lib'), 'file\n');
    git(b.path, 'config', 'core.ignorecase', 'false');
    writeFileSync(join(b.path, 'notes.MD'), 'B\n');
    execFileSync('mkdir', ['-p', join(b.path, 'lib')]);
    writeFileSync(join(b.path, 'lib', 'index.ts'), 'B\n');
    const summary = await buildUnifiedDiff({ repoRoot, runId: 'case-run', gate: gateFor('case-run', ['a', 'b']) });
    const files = summary.overlappingFiles.map((c) => c.file.toLowerCase());
    expect(files).toEqual(expect.arrayContaining(['lib', 'notes.md']));
    expect(summary.readyToMerge).toBe(false);
  });

  it('applies all patches atomically: one conflicting patch leaves the checkout untouched', async () => {
    const repoRoot = createTempRepo();
    const manager = new GitWorktreeManager({ repoRoot });
    const good = await manager.createWorktree({ runId: 'atomic', agentName: 'good' });
    const bad = await manager.createWorktree({ runId: 'atomic', agentName: 'bad' });
    writeFileSync(join(good.path, 'new.txt'), 'new\n');
    writeFileSync(join(bad.path, 'app.txt'), 'agent edit\n');
    writeFileSync(join(repoRoot, 'app.txt'), 'operator edit\n');
    const summary = await buildUnifiedDiff({ repoRoot, runId: 'atomic', gate: gateFor('atomic', ['good', 'bad']) });
    const result = await applyMergeGate({ repoRoot, runId: 'atomic', summary });
    expect(result.blocked).toBe(true);
    expect(existsSync(join(repoRoot, 'new.txt'))).toBe(false);
  });

  it('refuses --commit when it would sweep in staged or uncommitted operator changes', async () => {
    const { repoRoot } = await singleAgentRun('index-run', 'builder', 'app.txt');
    const gate = gateFor('index-run', ['builder']);

    writeFileSync(join(repoRoot, 'staged.txt'), 'staged\n');
    git(repoRoot, 'add', 'staged.txt');
    let summary = await buildUnifiedDiff({ repoRoot, runId: 'index-run', gate });
    let result = await applyMergeGate({ repoRoot, runId: 'index-run', summary, commit: true });
    expect(result.blocked).toBe(true);
    expect(result.blockReasons[0]).toContain('staged');
    git(repoRoot, 'reset', '-q', 'staged.txt');

    // Uncommitted edit in a file the agent also touched (agent patch applies on top of the WIP baseline).
    summary = await buildUnifiedDiff({ repoRoot, runId: 'index-run', gate });
    writeFileSync(join(repoRoot, 'app.txt'), 'initial\n\n');
    result = await applyMergeGate({ repoRoot, runId: 'index-run', summary, commit: true, dryRun: true });
    expect(result.blocked).toBe(true);
    expect(git(repoRoot, 'log', '--oneline').split('\n')).toHaveLength(1);
  });

  it('refuses to merge while the run lock is held by an active run', async () => {
    const { repoRoot, manager } = await singleAgentRun('live-run');
    const summary = await buildUnifiedDiff({ repoRoot, runId: 'live-run', gate: gateFor('live-run', ['builder']) });
    await manager.withRunLock('live-run', async () => {
      await expect(applyMergeGate({ repoRoot, runId: 'live-run', summary })).rejects.toThrow(/active/);
    });
    expect(existsSync(join(repoRoot, 'feature.txt'))).toBe(false);
  });

  it('refuses to merge a worktree that changed after the summary was built', async () => {
    const { repoRoot, wt } = await singleAgentRun('drift');
    const summary = await buildUnifiedDiff({ repoRoot, runId: 'drift', gate: gateFor('drift', ['builder']) });
    writeFileSync(join(wt.path, 'sneaky.txt'), 'late edit\n');
    const result = await applyMergeGate({ repoRoot, runId: 'drift', summary });
    expect(result.blocked).toBe(true);
    expect(result.blockReasons[0]).toContain('changed after');
    expect(existsSync(join(repoRoot, 'sneaky.txt'))).toBe(false);
  });

  it('warns about sensitive paths', async () => {
    const { repoRoot } = await singleAgentRun('sensitive', 'builder', 'package.json');
    const summary = await buildUnifiedDiff({ repoRoot, runId: 'sensitive', gate: gateFor('sensitive', ['builder']) });
    expect(summary.warnings.join('\n')).toContain('package.json');
  });
});

describe('Verification isolation (audit regressions)', () => {
  it('withholds the operator environment unless listed in verify.env', async () => {
    const repoRoot = createTempRepo();
    process.env.SWARM_TEST_SECRET = 'top-secret';
    process.env.SWARM_TEST_ALLOWED = 'allowed';
    try {
      const result = await runWorktreeVerification({
        agentName: 'builder', worktreePath: repoRoot, repoRoot, passEnv: ['SWARM_TEST_ALLOWED'],
        commands: [{
          name: 'env', command: process.execPath,
          args: ['-e', 'console.log(JSON.stringify([process.env.SWARM_TEST_SECRET ?? null, process.env.SWARM_TEST_ALLOWED ?? null]))'],
        }],
      });
      expect(JSON.parse(result.steps[0]!.stdout.trim())).toEqual([null, 'allowed']);
    } finally {
      delete process.env.SWARM_TEST_SECRET;
      delete process.env.SWARM_TEST_ALLOWED;
    }
  });

  it('does not hang when an escaped grandchild keeps the output pipes open', async () => {
    const repoRoot = createTempRepo();
    const started = Date.now();
    const script = `require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], {detached: true, stdio: 'inherit'}).unref();`;
    const result = await runWorktreeVerification({
      agentName: 'builder', worktreePath: repoRoot, repoRoot,
      commands: [{ name: 'escape', command: process.execPath, args: ['-e', script] }],
    });
    expect(result.passed).toBe(true);
    expect(Date.now() - started).toBeLessThan(6000);
  });
});
