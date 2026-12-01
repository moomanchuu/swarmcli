import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

export function checkoutRoot(cwd = process.cwd()): string {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch { return resolve(cwd); }
}

export function repositoryRoot(cwd = process.cwd()): string {
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (common.endsWith('/.git')) return dirname(realpathSync(common));
    return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' }).trim();
  } catch {
    return resolve(cwd);
  }
}

export function worktreeSession(cwd = process.cwd()): {runId?: string; dbPath?: string} {
  let admin: string;
  try {
    admin = execFileSync('git', ['rev-parse', '--absolute-git-dir'], {cwd, encoding: 'utf8', stdio: ['ignore','pipe','ignore']}).trim();
  } catch { return {}; }
  const path = resolve(admin, 'swarm-session.json');
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
}

export function resolveDbPath(explicitPath?: string, cwd = process.cwd()): string {
  if (explicitPath === ':memory:') return explicitPath;
  return explicitPath ? resolve(cwd, explicitPath) : worktreeSession(cwd).dbPath ?? resolve(repositoryRoot(cwd), '.swarm', 'blackboard.db');
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS file_claims (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  path TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'released')),
  claimed_at TEXT NOT NULL,
  released_at TEXT
);

CREATE TABLE IF NOT EXISTS claim_waiters (
  claim_id INTEGER NOT NULL REFERENCES file_claims(id) ON DELETE CASCADE,
  agent TEXT NOT NULL,
  path TEXT NOT NULL,
  PRIMARY KEY(claim_id, agent, path)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_active_claims
  ON file_claims(run_id, path)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_file_claims_run_status
  ON file_claims(run_id, status);

CREATE TABLE IF NOT EXISTS learnings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'discovery',
  note TEXT NOT NULL,
  files_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_learnings_run_id
  ON learnings(run_id, id);

CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  requester_agent TEXT NOT NULL,
  target_agent TEXT NOT NULL,
  branch TEXT NOT NULL,
  summary TEXT,
  round INTEGER NOT NULL,
  max_rounds INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'changes_requested')),
  feedback TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS review_patches (
  review_id INTEGER PRIMARY KEY REFERENCES reviews(id) ON DELETE CASCADE,
  patch TEXT NOT NULL,
  encoding TEXT,
  delivered INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_reviews_run_branch
  ON reviews(run_id, branch, target_agent);

CREATE TABLE IF NOT EXISTS escalations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  question TEXT NOT NULL,
  context TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  answer TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_escalations_run_status
  ON escalations(run_id, status);

CREATE TABLE IF NOT EXISTS decision_history (
  run_id TEXT NOT NULL, kind TEXT NOT NULL, record_id INTEGER NOT NULL, version INTEGER NOT NULL,
  status TEXT NOT NULL, text TEXT NOT NULL, decided_at TEXT NOT NULL,
  PRIMARY KEY(run_id, kind, record_id, version)
);
CREATE TABLE IF NOT EXISTS run_policy (
  run_id TEXT PRIMARY KEY, max_rounds INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  prompt TEXT NOT NULL,
  repo_root TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  termination_reason TEXT NOT NULL DEFAULT 'running'
    CHECK (termination_reason IN ('running', 'completed', 'sigint', 'sigterm', 'failed', 'crashed'))
);

CREATE INDEX IF NOT EXISTS idx_runs_started_at
  ON runs(started_at);

CREATE TABLE IF NOT EXISTS agent_processes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  driver TEXT NOT NULL CHECK (driver IN ('acp', 'pty', 'solo')),
  pid INTEGER NOT NULL,
  pgid INTEGER NOT NULL,
  command TEXT NOT NULL,
  process_started_marker TEXT,
  worktree_path TEXT NOT NULL,
  log_path TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'starting'
    CHECK (status IN ('starting', 'running', 'waiting_permission', 'completed', 'failed', 'stopped', 'crashed')),
  started_at TEXT NOT NULL,
  last_event_at TEXT NOT NULL,
  event_count INTEGER NOT NULL DEFAULT 0,
  tool_call_count INTEGER NOT NULL DEFAULT 0,
  output_bytes INTEGER NOT NULL DEFAULT 0,
  exited_at TEXT,
  exit_code INTEGER,
  exit_signal TEXT,
  error TEXT
);

CREATE INDEX IF NOT EXISTS idx_agent_processes_run_id
  ON agent_processes(run_id);

CREATE INDEX IF NOT EXISTS idx_agent_processes_status
  ON agent_processes(status);

CREATE TABLE IF NOT EXISTS agent_results (
  run_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  stage TEXT NOT NULL DEFAULT 'work' CHECK (stage IN ('work', 'review')),
  branch TEXT,
  exit_code INTEGER,
  error TEXT,
  patch_sha256 TEXT,
  verification_passed INTEGER,
  verification_summary TEXT,
  verified_sha256 TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (run_id, agent_id)
);
`;

// SQLite can return SQLITE_BUSY immediately while two connections switch journal modes.
function enableWal(db: DatabaseSync): void {
  const deadline = Date.now() + 5000;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  while (true) {
    try {
      db.exec('PRAGMA journal_mode = WAL');
      return;
    } catch (error) {
      if ((error as {errcode?: number}).errcode !== 5 || Date.now() >= deadline) throw error;
      Atomics.wait(pause, 0, 0, 20);
    }
  }
}

export function openBlackboardDb(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(resolve(dbPath)), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    if (dbPath !== ':memory:') enableWal(db);
    db.exec('BEGIN IMMEDIATE');
    db.exec(SCHEMA_SQL);
    // Legacy approvals remain visible, with a null revision indicating unpinned work.
    for (const [table, column] of [['reviews', 'revision'], ['escalations', 'cycle_key'], ['review_patches', 'encoding']]) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all();
      if (!columns.some(row => row.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
    }
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS escalation_cycle ON escalations(run_id, cycle_key); COMMIT');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
