import { execFile, spawn } from 'node:child_process';
import { isUtf8 } from 'node:buffer';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  realpathSync,
  rmSync,
  mkdtempSync, readdirSync, rmdirSync, readFileSync, writeFileSync,
} from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
export { sanitizeGitSlug } from '../config/managed-path.js';
import { checkManagedPath, sanitizeGitSlug } from '../config/managed-path.js';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';

export type WipStrategy = 'copy_to_worktree' | 'auto_commit' | 'require_clean';

export interface RepoStatus {
  isGitRepo: boolean;
  headSha: string;
  currentBranch: string;
  hasStagedChanges: boolean;
  hasUnstagedChanges: boolean;
  untrackedFiles: string[];
  isDirty: boolean;
}

export interface WorktreeInfo {
  runId: string;
  agentName: string;
  branch: string;
  path: string;
  baseSha: string;
  baselineTree: string;
  wipApplied: boolean;
}

export interface WorktreeDiff {
  stat: string;
  patch: string;
  patchEncoding?: 'base64';
  changedFiles: string[];
}

export interface GitWorktreeListItem {
  path: string;
  head: string;
  branch: string | null;
}

interface CleanupResult { removedPaths: string[]; keptPaths: string[] }

export interface GitWorktreeManagerOptions {
  repoRoot: string;
  baseBranch?: string;
  worktreeRootDir?: string;
  wipStrategy?: WipStrategy;
}

export interface WipSnapshot {
  headSha: string;
  tree: string;
  trackedPatch: Buffer;
  untrackedFiles: string[];
  isDirty: boolean;
}

const MAX_GIT_BUFFER_BYTES = 50 * 1024 * 1024;

class GitCommandError extends Error {
  readonly args: string[];
  readonly exitCode: number | null;
  readonly stderr: string;

  constructor(args: string[], exitCode: number | null, stderr: string, cause?: unknown) {
    const detail = stderr.trim() || 'unknown error';
    super(`git ${args.join(' ')} failed (exit ${exitCode ?? 'unknown'}): ${detail}`, { cause });
    this.name = 'GitCommandError';
    this.args = args;
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

function isSwarmMetadataPath(relPath: string): boolean {
  return relPath === '.swarm' || relPath.startsWith('.swarm/');
}

function parseNullSeparatedPaths(buf: Buffer): string[] {
  return buf
    .toString('utf8')
    .split('\0')
    .filter((entry) => entry.length > 0 && !isSwarmMetadataPath(entry));
}

/**
 * Resolves symlinks on the longest existing ancestor so path comparisons work across
 * platform aliases (e.g., macOS /var -> /private/var) even before a subdirectory exists.
 */
function safeRealpath(targetPath: string): string {
  const resolved = resolve(targetPath);
  const trailingSegments: string[] = [];
  let cursor = resolved;

  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) {
      return resolved;
    }
    trailingSegments.unshift(cursor.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
    cursor = parent;
  }

  const realBase = realpathSync(cursor);
  return trailingSegments.length > 0 ? join(realBase, ...trailingSegments) : realBase;
}

function execGit(args: string[], cwd: string, env = process.env): Promise<{ stdout: Buffer; stderr: Buffer }> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      'git',
      args,
      { cwd, env, encoding: 'buffer', maxBuffer: MAX_GIT_BUFFER_BYTES },
      (error, stdout, stderr) => {
        const stdoutBuf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? '');
        const stderrBuf = Buffer.isBuffer(stderr) ? stderr : Buffer.from(stderr ?? '');

        if (error) {
          const exitCode = typeof error.code === 'number' ? error.code : null;
          rejectPromise(new GitCommandError(args, exitCode, stderrBuf.toString('utf8'), error));
          return;
        }

        resolvePromise({ stdout: stdoutBuf, stderr: stderrBuf });
      },
    );
  });
}

function spawnGitWithStdin(
  args: string[],
  cwd: string,
  stdinData: Buffer,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ stdout: Buffer; stderr: Buffer }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('git', args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    // Ignore EPIPE when git terminates early before consuming all stdin bytes.
    child.stdin.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code !== 'EPIPE' && !settled) {
        settled = true;
        rejectPromise(err);
      }
    });

    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        rejectPromise(err);
      }
    });

    child.on('close', (code) => {
      if (settled) {
        return;
      }
      settled = true;
      const stdout = Buffer.concat(stdoutChunks);
      const stderr = Buffer.concat(stderrChunks);
      if (code !== 0) {
        rejectPromise(new GitCommandError(args, code, stderr.toString('utf8')));
        return;
      }
      resolvePromise({ stdout, stderr });
    });

    child.stdin.end(stdinData);
  });
}

// Use a private index so generating a tree never stages the user's changes.
async function workingTree(cwd: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-index-'));
  try {
    const index = (await execGit(['rev-parse', '--path-format=absolute', '--git-path', 'index'], cwd)).stdout.toString().trim();
    const privateIndex = join(dir, 'index');
    const env = { ...process.env, GIT_INDEX_FILE: privateIndex };
    if (existsSync(index)) copyFileSync(index, privateIndex);
    // Stage modifications and deletions of tracked files (excluding .swarm).
    await execGit(['add', '-u', '--', '.', ':(exclude).swarm'], cwd, env);
    // Stage untracked non-ignored files outside .swarm/ without hitting gitignore pathspec errors.
    const untracked = (
      await execGit(
        ['ls-files', '--others', '--exclude-standard', '--exclude=/.swarm', '--exclude=/.swarm/**', '-z'],
        cwd,
        env,
      )
    ).stdout;
    if (untracked.length > 0) {
      await spawnGitWithStdin(
        ['add', '--pathspec-from-file=-', '--pathspec-file-nul'],
        cwd,
        untracked,
        env,
      );
    }
    return (await execGit(['write-tree'], cwd, env)).stdout.toString().trim();
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
}

async function metadataPath(cwd: string): Promise<string> {
  const admin = (await execGit(['rev-parse', '--absolute-git-dir'], cwd)).stdout.toString().trim();
  return join(admin, 'swarm-session.json');
}

/**
 * Manages isolated git worktrees, WIP snapshots, diffs, and lifecycle cleanup for SwarmCLI runs.
 */
export class GitWorktreeManager {
  readonly repoRoot: string;
  readonly baseBranch: string;
  readonly worktreeRootDir: string;
  readonly wipStrategy: WipStrategy;

  constructor(options: GitWorktreeManagerOptions) {
    this.repoRoot = resolve(options.repoRoot);
    this.baseBranch = options.baseBranch ?? 'HEAD';
    this.worktreeRootDir = options.worktreeRootDir
      ? resolve(options.worktreeRootDir)
      : join(this.repoRoot, '.swarm', 'worktrees');
    this.wipStrategy = options.wipStrategy ?? 'copy_to_worktree';
  }

  private async listUntrackedFiles(): Promise<string[]> {
    const { stdout } = await execGit(
      ['ls-files', '--others', '--exclude-standard', '-z'],
      this.repoRoot,
    );
    return parseNullSeparatedPaths(stdout);
  }

  async getRepoStatus(): Promise<RepoStatus> {
    if (!existsSync(this.repoRoot)) {
      throw new Error(`Repository root does not exist: ${this.repoRoot}`);
    }

    try {
      await execGit(['rev-parse', '--show-toplevel'], this.repoRoot);
    } catch (error) {
      throw new Error(`Path is not a git repository: ${this.repoRoot}`, { cause: error });
    }

    let headSha: string;
    try {
      const headRes = await execGit(['rev-parse', 'HEAD'], this.repoRoot);
      headSha = headRes.stdout.toString('utf8').trim();
    } catch (error) {
      throw new Error(
        `Git repository at "${this.repoRoot}" has no commits yet (HEAD is unborn). Create an initial commit before using worktrees.`,
        { cause: error },
      );
    }

    const branchRes = await execGit(['rev-parse', '--abbrev-ref', 'HEAD'], this.repoRoot);
    const currentBranch = branchRes.stdout.toString('utf8').trim();

    const [stagedRes, unstagedRes, untrackedFiles] = await Promise.all([
      execGit(['diff', '--cached', '--name-only'], this.repoRoot),
      execGit(['diff', '--name-only'], this.repoRoot),
      this.listUntrackedFiles(),
    ]);

    const hasStagedChanges = stagedRes.stdout.toString('utf8').trim().length > 0;
    const hasUnstagedChanges = unstagedRes.stdout.toString('utf8').trim().length > 0;
    const isDirty = hasStagedChanges || hasUnstagedChanges || untrackedFiles.length > 0;

    return {
      isGitRepo: true,
      headSha,
      currentBranch,
      hasStagedChanges,
      hasUnstagedChanges,
      untrackedFiles,
      isDirty,
    };
  }

  async captureWipSnapshot(): Promise<WipSnapshot> {
    const headSha = (await this.getRepoStatus()).headSha;
    const tree = await workingTree(this.repoRoot);
    const diff = await execGit(['diff', '--binary', '--no-ext-diff', '--no-textconv', '--no-color', '--full-index', headSha, tree], this.repoRoot);
    return {headSha, tree, trackedPatch: diff.stdout, untrackedFiles: await this.listUntrackedFiles(), isDirty: diff.stdout.length > 0};
  }

  async createWorktree(input: {
    runId: string;
    agentName: string;
    baseBranch?: string;
    snapshot?: WipSnapshot;
    dbPath?: string;
    preparedBaseSha?: string;
  }): Promise<WorktreeInfo> {
    const runSlug = sanitizeGitSlug(input.runId);
    const agentSlug = sanitizeGitSlug(input.agentName);
    const branch = `swarm/${runSlug}/${agentSlug}`;
    const worktreePath = join(this.worktreeRootDir, runSlug, agentSlug);
    if (!input.preparedBaseSha) await this.checkDestinations([{branch, worktreePath}]);
    const wipSnapshot = this.wipStrategy === 'copy_to_worktree'
      ? input.snapshot ?? await this.captureWipSnapshot() : undefined;
    const target = input.baseBranch ?? this.baseBranch;
    const baseSha = input.preparedBaseSha ?? await this.prepareBase(input.runId, target === 'HEAD' && wipSnapshot ? wipSnapshot.headSha : target);

    mkdirSync(dirname(worktreePath), { recursive: true });
    // Let Git finish checkout before publishing a branch. If checkout fails
    // (e.g. in a clean/smudge filter), there is no new branch to recover.
    await execGit(['worktree', 'add', '--detach', worktreePath, baseSha], this.repoRoot);
    const baselineRef = `refs/swarm/baselines/${runSlug}/${agentSlug}`;
    let createdBranch = false;
    let publishedTree: string | undefined;
    try {
      await execGit(['branch', branch, baseSha], worktreePath);
      createdBranch = true;
      await execGit(['symbolic-ref', 'HEAD', 'refs/heads/' + branch], worktreePath);
      if (wipSnapshot?.isDirty) {
        await spawnGitWithStdin(['apply', '--binary', '--whitespace=nowarn'], worktreePath, wipSnapshot.trackedPatch);
      }
      const baselineTree = wipSnapshot && wipSnapshot.headSha === baseSha ? wipSnapshot.tree : await workingTree(worktreePath);
      const info = {runId: input.runId, agentName: input.agentName, branch, path: worktreePath, baseSha, baselineTree, wipApplied: !!wipSnapshot?.isDirty};
      await execGit(['update-ref', baselineRef, baselineTree, ''], this.repoRoot);
      publishedTree = baselineTree;
      writeFileSync(await metadataPath(worktreePath), JSON.stringify({...info, dbPath: input.dbPath, baselineRef}));
      return info;
    } catch (error) {
      // The checkout is private and no agent has received it yet.
      await this.removeWorktree(worktreePath, {force: true});
      if (createdBranch) await execGit(['update-ref', '-d', 'refs/heads/' + branch, baseSha], this.repoRoot);
      if (publishedTree) await execGit(['update-ref', '-d', baselineRef, publishedTree], this.repoRoot);
      throw error;
    }
  }

  async checkDestinations(agents: {branch:string; worktreePath:string}[]): Promise<void> {
    const refs = (await execGit(['for-each-ref','--format=%(refname)','refs/heads/swarm','refs/swarm/baselines'], this.repoRoot)).stdout.toString().trim().split('\n').filter(Boolean);
    for (const {branch, worktreePath} of agents) {
      checkManagedPath(this.repoRoot, worktreePath);
      const targets = ['refs/heads/' + branch, 'refs/swarm/baselines/' + branch.slice('swarm/'.length)];
      if (existsSync(worktreePath) || targets.some(target => refs.some(ref =>
        ref === target || ref.startsWith(target + '/') || target.startsWith(ref + '/')))) {
        throw new Error(`Worktree or branch already exists for ${branch}`);
      }
    }
  }

  async prepareBase(runId: string, target = this.baseBranch): Promise<string> {
    const revision = () => execGit(['rev-parse','--verify','--end-of-options',target + '^{commit}'], this.repoRoot);
    const status = await this.getRepoStatus();
    let base = await revision();
    if (this.wipStrategy === 'require_clean' && status.isDirty) {
      throw new Error(`Working tree is dirty and wipStrategy is "require_clean". Commit or stash changes before creating worktrees.`);
    }
    if (this.wipStrategy === 'auto_commit' && status.isDirty) {
      await execGit(['add','-A','--','.',':!.swarm'], this.repoRoot);
      await execGit(['commit','-m',`chore(swarm): temporary WIP checkpoint for ${runId}`], this.repoRoot);
      base = await revision();
    }
    return base.stdout.toString().trim();
  }

  async getWorktreeDiff(worktreePath: string, baseSha?: string, baselineTree?: string): Promise<WorktreeDiff> {
    const metadata = await metadataPath(worktreePath);
    const baseline = baselineTree ?? (existsSync(metadata) ? JSON.parse(readFileSync(metadata, 'utf8')).baselineTree : baseSha ?? 'HEAD');
    const tree = await workingTree(worktreePath);
    const diffArgs = ['diff', '--no-ext-diff', '--no-textconv', '--no-color'];
    const [stat, patch, names] = await Promise.all([
      execGit([...diffArgs, '--stat', baseline, tree], worktreePath),
      execGit([...diffArgs, '--binary', '--full-index', baseline, tree], worktreePath),
      execGit([...diffArgs, '--name-only', '-z', baseline, tree], worktreePath),
    ]);
    const encoding = isUtf8(patch.stdout) ? 'utf8' : 'base64';
    return {
      stat: stat.stdout.toString().trimEnd(),
      patch: patch.stdout.toString(encoding),
      ...(encoding === 'base64' ? {patchEncoding: encoding} : {}),
      changedFiles: parseNullSeparatedPaths(names.stdout).sort(),
    };
  }

  async listWorktrees(): Promise<GitWorktreeListItem[]> {
    const { stdout } = await execGit(['worktree', 'list', '--porcelain'], this.repoRoot);
    const raw = stdout.toString('utf8').trim();
    if (!raw) {
      return [];
    }

    const blocks = raw.split(/\r?\n\r?\n+/);
    const items: GitWorktreeListItem[] = [];

    for (const block of blocks) {
      let wtPath = '';
      let head = '';
      let branch: string | null = null;

      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('worktree ')) {
          wtPath = line.slice('worktree '.length);
        } else if (line.startsWith('HEAD ')) {
          head = line.slice('HEAD '.length);
        } else if (line.startsWith('branch ')) {
          branch = line.slice('branch '.length).replace(/^refs\/heads\//, '');
        }
      }

      if (wtPath) {
        items.push({ path: wtPath, head, branch });
      }
    }

    return items;
  }

  async removeWorktree(
    worktreePath: string,
    options?: { deleteBranch?: boolean; branchName?: string; force?: boolean; forceWorktree?: boolean },
  ): Promise<void> {
    const forceWorktree = options?.forceWorktree ?? options?.force ?? false;
    const forceBranch = options?.force ?? false;
    const removeArgs = forceWorktree
      ? ['worktree', 'remove', '--force', worktreePath]
      : ['worktree', 'remove', worktreePath];

    await execGit(removeArgs, this.repoRoot);
    await execGit(['worktree', 'prune'], this.repoRoot);

    if (options?.deleteBranch && options.branchName) {
      try {
        await execGit(['branch', forceBranch ? '-D' : '-d', options.branchName], this.repoRoot);
      } catch (error) {
        if (error instanceof GitCommandError && error.stderr.toLowerCase().includes('not found')) {
          return;
        }
        throw error;
      }
    }
  }

  // Hold a kernel-backed SQLite exclusive lock for the whole run. A dead
  // process releases the lock; the operator can then inspect and clean its run.
  async withRunLock<T>(runId: string, fn: (cleanup: (deleteBranches: boolean) => Promise<CleanupResult>) => Promise<T>): Promise<T> {
    const common = (await execGit(['rev-parse', '--path-format=absolute', '--git-common-dir'], this.repoRoot)).stdout.toString().trim();
    const directory = join(common, 'swarm-locks');
    mkdirSync(directory, {recursive: true});
    const lock = new DatabaseSync(join(directory, sanitizeGitSlug(runId) + '.db'));
    try {
      try {
        lock.exec('BEGIN EXCLUSIVE');
      } catch (error) {
        if ((error as {errcode?: number}).errcode === 5) throw new Error(`Run "${runId}" is active or being cleaned`);
        throw error;
      }
      return await fn(deleteBranches => this.cleanupLocked(runId, deleteBranches));
    } finally { lock.close(); }
  }

  async rollbackSetup(wt: WorktreeInfo): Promise<void> {
    const head = (await execGit(['rev-parse', 'HEAD'], wt.path)).stdout.toString().trim();
    if (head !== wt.baseSha || await this.hasExtraChanges(wt.path) || await workingTree(wt.path) !== wt.baselineTree) return;
    await this.removeWorktree(wt.path, {force: true, deleteBranch: true, branchName: wt.branch});
    await execGit(['update-ref','-d', `refs/swarm/baselines/${sanitizeGitSlug(wt.runId)}/${sanitizeGitSlug(wt.agentName)}`,wt.baselineTree], this.repoRoot);
  }

  // These changes are not represented by a diff between two working trees.
  async hasExtraChanges(path: string): Promise<boolean> {
    const checks = await Promise.all([
      execGit(['diff','--cached','--name-only','-z'], path),
      execGit(['ls-files','--others','--ignored','--exclude-standard','-z'], path),
      execGit(['status','--porcelain','--untracked-files=all','--','.swarm'], path),
      execGit(['submodule','foreach','--quiet','git status --porcelain --ignored'], path),
    ]);
    return checks.some(check => check.stdout.length > 0);
  }

  async changedReadOnlyCheckout(wt: WorktreeInfo): Promise<boolean> {
    const head = await execGit(['rev-parse','HEAD'], wt.path);
    return head.stdout.toString().trim() !== wt.baseSha || this.hasExtraChanges(wt.path);
  }

  async cleanupRun(runId: string, options?: {deleteBranches?: boolean}): Promise<CleanupResult> {
    return this.withRunLock(runId, cleanup => cleanup(options?.deleteBranches ?? false));
  }

  private async cleanupLocked(runId: string, deleteBranches: boolean): Promise<CleanupResult> {
    const runDir = join(this.worktreeRootDir, sanitizeGitSlug(runId));
    checkManagedPath(this.repoRoot, runDir);
    const root = safeRealpath(runDir);
    const removedPaths: string[] = [];
    const keptPaths: string[] = [];
    for (const wt of await this.listWorktrees()) {
      if (!safeRealpath(wt.path).startsWith(root + sep)) continue;
      const metadata = await metadataPath(wt.path);
      const session = existsSync(metadata) ? JSON.parse(readFileSync(metadata, 'utf8')) : undefined;
      if (session?.runId !== runId || session.branch !== wt.branch) {
        keptPaths.push(wt.path);
        continue;
      }
      const currentTree = await workingTree(wt.path);
      const matchesBaseline =
        typeof session.baselineTree === 'string' && currentTree === session.baselineTree;
      const merged = await execGit(['merge-base', '--is-ancestor', wt.head, 'HEAD'], this.repoRoot)
        .then(() => true, (e: GitCommandError) => { if (e.exitCode === 1) return false; throw e; });
      if (!matchesBaseline || !merged || await this.hasExtraChanges(wt.path)) {
        keptPaths.push(wt.path);
        continue;
      }
      await this.removeWorktree(wt.path, {
        deleteBranch: deleteBranches,
        branchName: wt.branch ?? undefined,
        forceWorktree: Boolean(session.wipApplied),
      });
      await execGit(['update-ref', '-d', session.baselineRef, session.baselineTree], this.repoRoot);
      removedPaths.push(wt.path);
    }
    if (existsSync(runDir) && readdirSync(runDir).length === 0) rmdirSync(runDir);
    return {removedPaths, keptPaths};
  }
}
