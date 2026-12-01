import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GitWorktreeManager, sanitizeGitSlug } from '../src/git/worktree.js';

const tempDirs: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function createTempGitRepo(): string {
  const repoDir = mkdtempSync(join(tmpdir(), 'swarm-worktree-test-'));
  tempDirs.push(repoDir);

  git(repoDir, 'init', '-b', 'main');
  git(repoDir, 'config', 'user.name', 'Swarm Test');
  git(repoDir, 'config', 'user.email', 'swarm-test@example.com');

  mkdirSync(join(repoDir, 'src'), { recursive: true });
  writeFileSync(join(repoDir, 'README.md'), '# Initial Repo\n', 'utf8');
  writeFileSync(join(repoDir, 'src', 'app.ts'), 'export const version = 1;\n', 'utf8');
  writeFileSync(join(repoDir, 'src', 'helper.ts'), 'export function greet(): string { return "hi"; }\n', 'utf8');

  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'chore: initial commit');

  return repoDir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('sanitizeGitSlug', () => {
  it('normalizes unsafe characters, strips edge dashes, and falls back to agent', () => {
    expect(sanitizeGitSlug('Claude 3.7 Sonnet!')).toBe('claude-3-7-sonnet');
    expect(sanitizeGitSlug('---Run_01/Beta---')).toBe('run_01-beta');
    expect(sanitizeGitSlug('///...///')).toBe('agent');
    expect(sanitizeGitSlug('')).toBe('agent');
  });
});

describe('GitWorktreeManager', () => {
  it('copies tracked unstaged edits, staged edits, and untracked files into isolated worktrees without mutating main repo', async () => {
    const repoRoot = createTempGitRepo();
    const initialHead = git(repoRoot, 'rev-parse', 'HEAD');
    const initialBranch = git(repoRoot, 'rev-parse', '--abbrev-ref', 'HEAD');

    // 1. Tracked staged edit + staged new file
    writeFileSync(join(repoRoot, 'src', 'helper.ts'), 'export function greet(): string { return "hello staged"; }\n', 'utf8');
    writeFileSync(join(repoRoot, 'staged-new.txt'), 'staged content\n', 'utf8');
    git(repoRoot, 'add', 'src/helper.ts', 'staged-new.txt');

    // 2. Tracked unstaged edit
    writeFileSync(join(repoRoot, 'src', 'app.ts'), 'export const version = 2;\n', 'utf8');

    // 3. Untracked file (with nested dir + executable bit)
    mkdirSync(join(repoRoot, 'scripts'), { recursive: true });
    const scriptPath = join(repoRoot, 'scripts', 'run.sh');
    writeFileSync(scriptPath, '#!/bin/sh\necho ok\n', 'utf8');
    chmodSync(scriptPath, 0o755);

    // 4. .swarm metadata should not count as dirty WIP
    mkdirSync(join(repoRoot, '.swarm'), { recursive: true });
    writeFileSync(join(repoRoot, '.swarm', 'state.json'), '{"ok":true}\n', 'utf8');

    const mainStatusBefore = git(repoRoot, 'status', '--porcelain');
    const manager = new GitWorktreeManager({ repoRoot, wipStrategy: 'copy_to_worktree' });

    const repoStatus = await manager.getRepoStatus();
    expect(repoStatus.isGitRepo).toBe(true);
    expect(repoStatus.headSha).toBe(initialHead);
    expect(repoStatus.currentBranch).toBe(initialBranch);
    expect(repoStatus.hasStagedChanges).toBe(true);
    expect(repoStatus.hasUnstagedChanges).toBe(true);
    expect(repoStatus.untrackedFiles).toEqual(['scripts/run.sh']);
    expect(repoStatus.isDirty).toBe(true);

    const claudeWt = await manager.createWorktree({ runId: 'Run 01', agentName: 'claude' });
    const codexWt = await manager.createWorktree({ runId: 'Run 01', agentName: 'codex' });

    expect(claudeWt.branch).toBe('swarm/run-01/claude');
    expect(codexWt.branch).toBe('swarm/run-01/codex');
    expect(claudeWt.baseSha).toBe(initialHead);
    expect(codexWt.baseSha).toBe(initialHead);
    expect(claudeWt.wipApplied).toBe(true);
    expect(codexWt.wipApplied).toBe(true);

    // Main repo HEAD, branch, and dirty working tree remain completely untouched
    expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(initialHead);
    expect(git(repoRoot, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(initialBranch);
    expect(git(repoRoot, 'status', '--porcelain')).toBe(mainStatusBefore);

    // Both worktrees received all staged, unstaged, and untracked WIP
    for (const wt of [claudeWt, codexWt]) {
      expect(readFileSync(join(wt.path, 'src', 'helper.ts'), 'utf8')).toContain('hello staged');
      expect(readFileSync(join(wt.path, 'staged-new.txt'), 'utf8')).toBe('staged content\n');
      expect(readFileSync(join(wt.path, 'src', 'app.ts'), 'utf8')).toBe('export const version = 2;\n');
      expect(readFileSync(join(wt.path, 'scripts', 'run.sh'), 'utf8')).toBe('#!/bin/sh\necho ok\n');
      expect(statSync(join(wt.path, 'scripts', 'run.sh')).mode & 0o111).toBe(0o111);
    }
  });

  it('keeps edits inside each worktree isolated from other worktrees and the main repo', async () => {
    const repoRoot = createTempGitRepo();
    const manager = new GitWorktreeManager({ repoRoot });

    const claudeWt = await manager.createWorktree({ runId: 'iso-run', agentName: 'claude' });
    const codexWt = await manager.createWorktree({ runId: 'iso-run', agentName: 'codex' });

    writeFileSync(join(claudeWt.path, 'src', 'app.ts'), 'export const version = 100;\n', 'utf8');
    writeFileSync(join(claudeWt.path, 'claude-only.txt'), 'from claude\n', 'utf8');

    writeFileSync(join(codexWt.path, 'src', 'app.ts'), 'export const version = 200;\n', 'utf8');
    writeFileSync(join(codexWt.path, 'codex-only.txt'), 'from codex\n', 'utf8');

    expect(readFileSync(join(repoRoot, 'src', 'app.ts'), 'utf8')).toBe('export const version = 1;\n');
    expect(existsSync(join(repoRoot, 'claude-only.txt'))).toBe(false);
    expect(existsSync(join(repoRoot, 'codex-only.txt'))).toBe(false);

    expect(readFileSync(join(claudeWt.path, 'src', 'app.ts'), 'utf8')).toBe('export const version = 100;\n');
    expect(existsSync(join(claudeWt.path, 'codex-only.txt'))).toBe(false);

    expect(readFileSync(join(codexWt.path, 'src', 'app.ts'), 'utf8')).toBe('export const version = 200;\n');
    expect(existsSync(join(codexWt.path, 'claude-only.txt'))).toBe(false);
  });

  it('reports changedFiles, diff stat, and patch accurately via getWorktreeDiff()', async () => {
    const repoRoot = createTempGitRepo();
    const manager = new GitWorktreeManager({ repoRoot });
    const wt = await manager.createWorktree({ runId: 'diff-run', agentName: 'claude' });

    writeFileSync(join(wt.path, 'src', 'app.ts'), 'export const version = 42;\n', 'utf8');
    mkdirSync(join(wt.path, 'notes'), { recursive: true });
    writeFileSync(join(wt.path, 'notes', 'plan.md'), '# Plan\n', 'utf8');

    const diff = await manager.getWorktreeDiff(wt.path, wt.baseSha);

    expect(diff.changedFiles).toEqual(['notes/plan.md', 'src/app.ts']);
    expect(diff.stat).toContain('src/app.ts');
    expect(diff.patch).toContain('-export const version = 1;');
    expect(diff.patch).toContain('+export const version = 42;');
  });

  it('removes worktrees, deletes temporary branches, and prunes worktree list in cleanupRun()', async () => {
    const repoRoot = createTempGitRepo();
    const manager = new GitWorktreeManager({ repoRoot });

    const wt1 = await manager.createWorktree({ runId: 'cleanup-run', agentName: 'claude' });
    const wt2 = await manager.createWorktree({ runId: 'cleanup-run', agentName: 'codex' });
    const otherWt = await manager.createWorktree({ runId: 'other-run', agentName: 'gemini' });

    const beforeList = await manager.listWorktrees();
    expect(beforeList).toHaveLength(4); // main + 3 worktrees

    const result = await manager.cleanupRun('cleanup-run', { deleteBranches: true });
    expect(result.removedPaths).toHaveLength(2);

    expect(existsSync(wt1.path)).toBe(false);
    expect(existsSync(wt2.path)).toBe(false);
    expect(existsSync(join(manager.worktreeRootDir, 'cleanup-run'))).toBe(false);

    // Other run's worktree remains intact
    expect(existsSync(otherWt.path)).toBe(true);

    const afterList = await manager.listWorktrees();
    expect(afterList).toHaveLength(2); // main + other-run/gemini
    expect(afterList.map((item) => item.branch)).not.toContain(wt1.branch);
    expect(afterList.map((item) => item.branch)).not.toContain(wt2.branch);
    expect(afterList.map((item) => item.branch)).toContain(otherWt.branch);

    const branches = git(repoRoot, 'branch', '--list', 'swarm/cleanup-run/*');
    expect(branches).toBe('');
  });

  it('rejects dirty repos and succeeds on clean repos when wipStrategy is require_clean', async () => {
    const repoRoot = createTempGitRepo();
    const manager = new GitWorktreeManager({ repoRoot, wipStrategy: 'require_clean' });

    // Clean repo succeeds
    const cleanWt = await manager.createWorktree({ runId: 'clean-check', agentName: 'claude' });
    expect(cleanWt.wipApplied).toBe(false);
    expect(existsSync(cleanWt.path)).toBe(true);

    // Dirty repo fails (note: .swarm/worktrees is ignored in status)
    writeFileSync(join(repoRoot, 'dirty.txt'), 'uncommitted\n', 'utf8');
    await expect(
      manager.createWorktree({ runId: 'dirty-check', agentName: 'codex' }),
    ).rejects.toThrow(/dirty/i);
  });

  it('commits WIP checkpoints in auto_commit mode and rejects empty repos with a helpful error', async () => {
    const repoRoot = createTempGitRepo();
    writeFileSync(join(repoRoot, 'wip.txt'), 'checkpoint me\n', 'utf8');

    const autoManager = new GitWorktreeManager({ repoRoot, wipStrategy: 'auto_commit' });
    const wt = await autoManager.createWorktree({ runId: 'auto-run', agentName: 'claude' });

    expect(wt.wipApplied).toBe(false);
    expect(git(repoRoot, 'log', '-1', '--pretty=%s')).toBe(
      'chore(swarm): temporary WIP checkpoint for auto-run',
    );
    expect(readFileSync(join(wt.path, 'wip.txt'), 'utf8')).toBe('checkpoint me\n');

    const emptyRepoDir = mkdtempSync(join(tmpdir(), 'swarm-empty-repo-'));
    tempDirs.push(emptyRepoDir);
    git(emptyRepoDir, 'init', '-b', 'main');

    const emptyManager = new GitWorktreeManager({ repoRoot: emptyRepoDir });
    await expect(emptyManager.getRepoStatus()).rejects.toThrow(/no commits/i);
  });
});

it('reuses the exact captured files even if the developer edits between worktree launches', async () => {
  const repoRoot = createTempGitRepo();
  const manager = new GitWorktreeManager({repoRoot});
  writeFileSync(join(repoRoot,'wip.txt'),'original');
  const snapshot = await manager.captureWipSnapshot();
  const first = await manager.createWorktree({runId:'frozen',agentName:'one',snapshot});
  writeFileSync(join(repoRoot,'wip.txt'),'changed later');
  const second = await manager.createWorktree({runId:'frozen',agentName:'two',snapshot});
  for (const checkout of [first, second]) {
    expect(readFileSync(join(checkout.path,'wip.txt'),'utf8')).toBe('original');
    expect((await manager.getWorktreeDiff(checkout.path)).changedFiles).toEqual([]);
  }
});

it('keeps a clean worktree whose only agent changes live in an unmerged commit', async () => {
  const repoRoot = createTempGitRepo();
  const manager = new GitWorktreeManager({repoRoot});
  const checkout = await manager.createWorktree({runId:'unmerged',agentName:'one'});
  writeFileSync(join(checkout.path,'new.txt'),'recoverable');
  git(checkout.path,'add','new.txt');
  git(checkout.path,'commit','-m','agent work');
  const result = await manager.cleanupRun('unmerged',{deleteBranches:true});
  expect(result.removedPaths).toEqual([]);
  expect(result.keptPaths).toHaveLength(1);
  expect(git(repoRoot,'show',checkout.branch + ':new.txt')).toBe('recoverable');
});

it('cleans up untouched copy_to_worktree WIP worktrees while keeping modified ones', async () => {
  const repoRoot = createTempGitRepo();
  writeFileSync(join(repoRoot, 'README.md'), '# Initial Repo\nlocal wip\n', 'utf8');
  writeFileSync(join(repoRoot, 'wip.txt'), 'untracked wip\n', 'utf8');

  const manager = new GitWorktreeManager({ repoRoot, wipStrategy: 'copy_to_worktree' });
  const snapshot = await manager.captureWipSnapshot();
  const readonlyWt = await manager.createWorktree({ runId: 'wip-clean', agentName: 'readonly-agent', snapshot });
  const writerWt = await manager.createWorktree({ runId: 'wip-clean', agentName: 'writer-agent', snapshot });

  const readonlyRealPath = realpathSync(readonlyWt.path);
  const writerRealPath = realpathSync(writerWt.path);

  // Modify a file ONLY in writer-agent
  writeFileSync(join(writerWt.path, 'agent-edit.txt'), 'new change\n', 'utf8');

  const cleanup = await manager.cleanupRun('wip-clean', { deleteBranches: true });
  expect(cleanup.removedPaths).toEqual([readonlyRealPath]);
  expect(cleanup.keptPaths).toEqual([writerRealPath]);
  expect(existsSync(readonlyWt.path)).toBe(false);
  expect(existsSync(writerWt.path)).toBe(true);

  // Main repo WIP remains untouched
  expect(readFileSync(join(repoRoot, 'README.md'), 'utf8')).toContain('local wip');
  expect(readFileSync(join(repoRoot, 'wip.txt'), 'utf8')).toBe('untracked wip\n');
});

it('preserves a Git-clean worktree when an agent undoes inherited WIP', async () => {
  const repoRoot = createTempGitRepo();
  writeFileSync(join(repoRoot, 'README.md'), 'developer WIP\n');
  const manager = new GitWorktreeManager({repoRoot});
  const wt = await manager.createWorktree({runId:'revert',agentName:'worker'});
  git(wt.path, 'restore', 'README.md');
  expect(git(wt.path, 'status','--porcelain')).toBe('');
  expect((await manager.cleanupRun('revert', {deleteBranches:true})).keptPaths).toEqual([realpathSync(wt.path)]);
  expect((await manager.getWorktreeDiff(wt.path)).changedFiles).toEqual(['README.md']);
});

it('rejects competing cleanup while a run holds its lock and allows cleanup after release', async () => {
  const repoRoot = createTempGitRepo();
  const manager = new GitWorktreeManager({repoRoot});
  const other = new GitWorktreeManager({repoRoot});
  const wt = await manager.createWorktree({runId:'locked',agentName:'worker'});
  await manager.withRunLock('locked', async () => {
    await expect(other.cleanupRun('locked')).rejects.toThrow(/active/);
    expect(existsSync(wt.path)).toBe(true);
  });
  expect((await other.cleanupRun('locked')).removedPaths).toHaveLength(1);
});

it('preserves non-UTF-8 Git patch bytes through a managed review', async () => {
  const {createHash} = await import('node:crypto');
  const {BlackboardService} = await import('../src/db/blackboard.js');
  const {openBlackboardDb} = await import('../src/db/client.js');
  const repoRoot = createTempGitRepo();
  const manager = new GitWorktreeManager({repoRoot});
  const wt = await manager.createWorktree({runId:'encoded',agentName:'worker'});
  const bytes = Buffer.from([0x2b,0x63,0x61,0x66,0xe9,0x0a]);
  writeFileSync(join(wt.path,'note.txt'), bytes.subarray(1));
  const diff = await manager.getWorktreeDiff(wt.path);
  expect(diff.patchEncoding).toBe('base64');
  const original = Buffer.from(diff.patch, 'base64');
  expect(original.includes(bytes)).toBe(true);
  const revision = createHash('sha256').update(original).digest('hex');
  const board = new BlackboardService(openBlackboardDb(':memory:'));
  try {
    const {review} = board.requestReview({branch:wt.branch,requesterAgent:'worker',targetAgent:'reviewer',
      patch:diff.patch,patchEncoding:diff.patchEncoding,revision});
    const page = board.readReviewPatch(review!.id,'reviewer');
    expect(page.encoding).toBe('base64');
    expect(Buffer.from(page.patch,'base64')).toEqual(original);
    expect(page.revision).toBe(revision);
  } finally { board.close(); }
});

it('captures WIP and creates worktrees when .gitignore ignores .swarm/ and .swarm/ files exist on disk', async () => {
  const repoRoot = createTempGitRepo();
  writeFileSync(join(repoRoot, '.gitignore'), '.swarm/\n', 'utf8');
  git(repoRoot, 'add', '.gitignore');
  git(repoRoot, 'commit', '-m', 'chore: ignore .swarm');

  mkdirSync(join(repoRoot, '.swarm'), { recursive: true });
  writeFileSync(join(repoRoot, '.swarm', 'blackboard.db'), 'sqlite-placeholder\n', 'utf8');
  writeFileSync(join(repoRoot, 'src', 'app.ts'), 'export const version = 99;\n', 'utf8');
  writeFileSync(join(repoRoot, 'notes.txt'), 'untracked note\n', 'utf8');

  const manager = new GitWorktreeManager({ repoRoot, wipStrategy: 'copy_to_worktree' });
  const snapshot = await manager.captureWipSnapshot();
  expect(snapshot.isDirty).toBe(true);
  expect(snapshot.untrackedFiles).toEqual(['notes.txt']);

  const wt = await manager.createWorktree({ runId: 'ignored-swarm', agentName: 'worker', snapshot });
  expect(readFileSync(join(wt.path, 'src', 'app.ts'), 'utf8')).toBe('export const version = 99;\n');
  expect(readFileSync(join(wt.path, 'notes.txt'), 'utf8')).toBe('untracked note\n');
  expect(existsSync(join(wt.path, '.swarm'))).toBe(false);
});
