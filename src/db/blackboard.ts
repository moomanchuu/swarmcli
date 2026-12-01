import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { checkoutRoot } from './client.js';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type LearningCategory =
  | 'discovery'
  | 'dead_end'
  | 'schema_quirk'
  | 'decision'
  | 'warning';

export interface FileClaimRecord {
  id: number;
  runId: string;
  path: string;
  agentId: string;
  reason: string | null;
  status: 'active' | 'released';
  claimedAt: string;
  releasedAt: string | null;
}

export interface ClaimConflict {
  requestedPath: string;
  existingPath: string;
  ownerAgentId: string;
  reason: string | null;
  claimedAt: string;
}

export interface ClaimFilesInput {
  paths: string[];
  agentId: string;
  reason?: string;
  runId?: string;
}

export interface ClaimFilesResult {
  ok: boolean;
  runId: string;
  agentId: string;
  claimed: FileClaimRecord[];
  alreadyOwned: FileClaimRecord[];
  conflicts: ClaimConflict[];
}

export interface ReleaseFilesInput {
  paths?: string[];
  releaseAll?: boolean;
  agentId: string;
  runId?: string;
}

export interface ReleaseFilesResult {
  ok: boolean;
  runId: string;
  agentId: string;
  releasedCount: number;
  releasedPaths: string[];
}

export interface LearningRecord {
  id: number;
  runId: string;
  agentId: string;
  category: LearningCategory;
  note: string;
  files: string[];
  createdAt: string;
}

export interface PostLearningInput {
  note: string;
  category?: LearningCategory;
  files?: string[];
  agentId: string;
  runId?: string;
}

export interface ReviewRecord {
  id: number;
  runId: string;
  requesterAgent: string;
  targetAgent: string;
  branch: string;
  revision: string | null;
  summary: string | null;
  round: number;
  maxRounds: number;
  status: 'pending' | 'approved' | 'changes_requested';
  feedback: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EscalationRecord {
  id: number;
  runId: string;
  agentId: string;
  question: string;
  context: string | null;
  status: 'open' | 'resolved';
  answer: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface RequestReviewInput {
  branch: string;
  targetAgent: string;
  requesterAgent: string;
  summary?: string;
  revision: string;
  patch?: string;
  patchEncoding?: 'base64';
  runId?: string;
}

export interface RequestReviewResult {
  ok: boolean;
  convergenceCapReached: boolean;
  round: number;
  maxRounds: number;
  review?: ReviewRecord;
  escalation?: EscalationRecord;
  error?: string;
}

export interface SubmitReviewInput {
  reviewId: number;
  status: 'approved' | 'changes_requested';
  feedback: string;
  reviewerAgent: string;
  amendVersion?: number;
  runId?: string;
}

export interface EscalateToUserInput {
  question: string;
  context?: string;
  agentId: string;
  runId?: string;
}

export interface ResolveEscalationInput {
  escalationId: number;
  answer: string;
  amendVersion?: number;
  runId?: string;
}

export interface ReadBoardInput {
  runId?: string;
  sinceLearningId?: number;
  category?: LearningCategory;
  includeReleasedClaims?: boolean;
  limit?: number;
  offset?: number;
}

export interface DecisionHistory {
  kind: 'review' | 'escalation';
  recordId: number;
  version: number;
  status: string;
  text: string;
  decidedAt: string;
}

export interface BoardSnapshot {
  runId: string;
  amendments: DecisionHistory[];
  totals: { reviews: number; escalations: number };
  claims: FileClaimRecord[];
  learnings: LearningRecord[];
  reviews: ReviewRecord[];
  escalations: EscalationRecord[];
}

interface RawFileClaimRow {
  id: number;
  run_id: string;
  path: string;
  agent_id: string;
  reason: string | null;
  status: 'active' | 'released';
  claimed_at: string;
  released_at: string | null;
}

interface RawLearningRow {
  id: number;
  run_id: string;
  agent_id: string;
  category: LearningCategory;
  note: string;
  files_json: string;
  created_at: string;
}

interface RawReviewRow {
  id: number;
  run_id: string;
  requester_agent: string;
  target_agent: string;
  branch: string;
  revision: string | null;
  summary: string | null;
  round: number;
  max_rounds: number;
  status: 'pending' | 'approved' | 'changes_requested';
  feedback: string | null;
  created_at: string;
  updated_at: string;
}

interface RawEscalationRow {
  id: number;
  run_id: string;
  agent_id: string;
  question: string;
  context: string | null;
  status: 'open' | 'resolved';
  answer: string | null;
  created_at: string;
  resolved_at: string | null;
}

export function normalizeClaimPath(input: string, root = process.cwd()): string {
  const converted = input.trim().replaceAll('\\', '/').replace(/\/+/g, '/');
  if (/^(?:\/|[a-z]:)/i.test(converted) || converted.includes('\0')) throw new Error('Use a repository-relative path');
  const stripped = converted.replace(/^(?:\.\/)+/, '').replace(/^\/+/, '').replace(/\/+$/, '');

  if (!stripped || stripped === '.') {
    throw new Error(`Invalid claim path: "${input}"`);
  }

  const segments = stripped.split('/');
  if (segments.some((seg) => seg === '..' || seg === '.' || seg === '')) {
    throw new Error(`Invalid claim path (must not contain "." or ".." segments): "${input}"`);
  }

  let parent = root;
  for (const segment of segments) {
    parent = resolve(parent, segment);
    if (lstatSync(parent, {throwIfNoEntry: false})?.isSymbolicLink()) throw new Error('Use the real repository path instead of a symlink alias');
  }
  return stripped;
}

// Portable claim namespace also covers case and Unicode aliases on macOS.
function claimKey(path: string): string {
  return path.normalize('NFC').toLowerCase();
}

export function pathsOverlap(a: string, b: string): boolean {
  a = claimKey(a);
  b = claimKey(b);
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function mapFileClaim(row: RawFileClaimRow): FileClaimRecord {
  return {
    id: Number(row.id),
    runId: row.run_id,
    path: row.path,
    agentId: row.agent_id,
    reason: row.reason,
    status: row.status,
    claimedAt: row.claimed_at,
    releasedAt: row.released_at,
  };
}

function mapLearning(row: RawLearningRow): LearningRecord {
  let files: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.files_json);
    if (Array.isArray(parsed)) {
      files = parsed.filter((item): item is string => typeof item === 'string');
    }
  } catch {
    files = [];
  }

  return {
    id: Number(row.id),
    runId: row.run_id,
    agentId: row.agent_id,
    category: row.category,
    note: row.note,
    files,
    createdAt: row.created_at,
  };
}

function mapReview(row: RawReviewRow): ReviewRecord {
  return {
    id: Number(row.id),
    runId: row.run_id,
    requesterAgent: row.requester_agent,
    targetAgent: row.target_agent,
    branch: row.branch,
    revision: row.revision,
    summary: row.summary,
    round: Number(row.round),
    maxRounds: Number(row.max_rounds),
    status: row.status,
    feedback: row.feedback,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapEscalation(row: RawEscalationRow): EscalationRecord {
  return {
    id: Number(row.id),
    runId: row.run_id,
    agentId: row.agent_id,
    question: row.question,
    context: row.context,
    status: row.status,
    answer: row.answer,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  };
}

function requireNonEmpty(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${fieldName} must not be empty`);
  }
  return trimmed;
}

export class BlackboardService {
  private readonly db: DatabaseSync;
  private readonly defaultRunId: string;
  private readonly root = checkoutRoot();

  constructor(db: DatabaseSync, defaultRunId = 'default') {
    this.db = db;
    this.defaultRunId = requireNonEmpty(defaultRunId, 'defaultRunId');
  }

  private resolveRunId(runId?: string): string {
    return runId ? requireNonEmpty(runId, 'runId') : this.defaultRunId;
  }

  private inTransaction<T>(fn: () => T, mode: 'IMMEDIATE' | 'DEFERRED' = 'IMMEDIATE'): T {
    this.db.exec(`BEGIN ${mode}`);
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback errors if transaction was already closed.
      }
      throw error;
    }
  }

  configureRun(maxRounds: number): void {
    if (!Number.isSafeInteger(maxRounds) || maxRounds < 1) throw new Error('Invalid review limit');
    this.db.prepare('INSERT OR IGNORE INTO run_policy VALUES (?,?)').run(this.defaultRunId, maxRounds);
    const policy = this.db.prepare('SELECT max_rounds FROM run_policy WHERE run_id=?').get(this.defaultRunId);
    if (policy?.max_rounds !== maxRounds) throw new Error('Existing run has a different review limit');
  }

  hasRunPolicy(): boolean {
    return !!this.db.prepare('SELECT 1 FROM run_policy WHERE run_id=?').get(this.defaultRunId);
  }

  recoverClaim(id: number): void {
    const changed = this.db.prepare("UPDATE file_claims SET status='released', released_at=? WHERE run_id=? AND id=? AND status='active'")
      .run(new Date().toISOString(), this.defaultRunId, id);
    if (!changed.changes) throw new Error('Active claim not found in run');
  }

  claimFiles(input: ClaimFilesInput): ClaimFilesResult {
    const runId = this.resolveRunId(input.runId);
    const agentId = requireNonEmpty(input.agentId, 'agentId');
    const reason = input.reason?.trim() || null;

    if (!Array.isArray(input.paths) || input.paths.length === 0) {
      throw new Error('paths must contain at least one file or directory path');
    }

    const pathsByKey = new Map<string, string>();
    for (const item of input.paths) {
      const path = normalizeClaimPath(item, this.root);
      pathsByKey.set(claimKey(path), path);
    }
    const normalizedPaths = [...pathsByKey.values()];

    return this.inTransaction(() => {
      const activeRows = this.db
        .prepare(
          `SELECT id, run_id, path, agent_id, reason, status, claimed_at, released_at
           FROM file_claims
           WHERE run_id = ? AND status = 'active'`,
        )
        .all(runId) as unknown as RawFileClaimRow[];

      // Keep the latest claim attempt for each participant. A later request
      // supersedes an earlier conflict, including when the new request succeeds.
      this.db.prepare('DELETE FROM claim_waiters WHERE agent=? AND claim_id IN (SELECT id FROM file_claims WHERE run_id=?)')
        .run(agentId,runId);
      const conflicts: ClaimConflict[] = [];
      for (const reqPath of normalizedPaths) {
        for (const existing of activeRows) {
          if (existing.agent_id !== agentId && pathsOverlap(reqPath, existing.path)) {
            this.db.prepare('INSERT OR IGNORE INTO claim_waiters(claim_id,agent,path) VALUES(?,?,?)')
              .run(existing.id,agentId,reqPath);
            conflicts.push({
              requestedPath: reqPath,
              existingPath: existing.path,
              ownerAgentId: existing.agent_id,
              reason: existing.reason,
              claimedAt: existing.claimed_at,
            });
          }
        }
      }

      if (conflicts.length > 0) {
        return {
          ok: false,
          runId,
          agentId,
          claimed: [],
          alreadyOwned: [],
          conflicts,
        };
      }

      const now = new Date().toISOString();
      const ownByPath = new Map(
        activeRows
          .filter((row) => row.agent_id === agentId)
          .map((row) => [claimKey(row.path), row]),
      );

      const claimed: FileClaimRecord[] = [];
      const alreadyOwned: FileClaimRecord[] = [];

      const updateReasonStmt = this.db.prepare(
        `UPDATE file_claims SET reason = ? WHERE id = ?`,
      );
      const insertStmt = this.db.prepare(
        `INSERT INTO file_claims (run_id, path, agent_id, reason, status, claimed_at)
         VALUES (?, ?, ?, ?, 'active', ?)`,
      );
      const selectByIdStmt = this.db.prepare(
        `SELECT id, run_id, path, agent_id, reason, status, claimed_at, released_at
         FROM file_claims WHERE id = ?`,
      );

      for (const reqPath of normalizedPaths) {
        const existingOwn = ownByPath.get(claimKey(reqPath));
        if (existingOwn) {
          if (reason !== null && reason !== existingOwn.reason) {
            updateReasonStmt.run(reason, existingOwn.id);
            const updated = selectByIdStmt.get(existingOwn.id) as unknown as RawFileClaimRow;
            alreadyOwned.push(mapFileClaim(updated));
          } else {
            alreadyOwned.push(mapFileClaim(existingOwn));
          }
          continue;
        }

        const insertResult = insertStmt.run(runId, reqPath, agentId, reason, now);
        const created = selectByIdStmt.get(
          Number(insertResult.lastInsertRowid),
        ) as unknown as RawFileClaimRow;
        claimed.push(mapFileClaim(created));
      }

      return {
        ok: true,
        runId,
        agentId,
        claimed,
        alreadyOwned,
        conflicts: [],
      };
    });
  }

  releaseFiles(input: ReleaseFilesInput): ReleaseFilesResult {
    const runId = this.resolveRunId(input.runId);
    const agentId = requireNonEmpty(input.agentId, 'agentId');
    const releaseAll = input.releaseAll ?? false;

    if (!releaseAll && (!input.paths || input.paths.length === 0)) {
      throw new Error('Provide paths to release or set releaseAll = true');
    }

    const normalizedTargets = releaseAll
      ? null
      : new Set(input.paths!.map(item => claimKey(normalizeClaimPath(item, this.root))));

    return this.inTransaction(() => {
      const ownActive = this.db
        .prepare(
          `SELECT id, path FROM file_claims
           WHERE run_id = ? AND agent_id = ? AND status = 'active'`,
        )
        .all(runId, agentId) as unknown as Array<{ id: number; path: string }>;

      const toRelease = normalizedTargets
        ? ownActive.filter((row) => normalizedTargets.has(claimKey(row.path)))
        : ownActive;

      if (toRelease.length === 0) {
        return {
          ok: true,
          runId,
          agentId,
          releasedCount: 0,
          releasedPaths: [],
        };
      }

      const now = new Date().toISOString();
      const releaseStmt = this.db.prepare(
        `UPDATE file_claims
         SET status = 'released', released_at = ?
         WHERE id = ?`,
      );

      for (const row of toRelease) {
        releaseStmt.run(now, row.id);
      }

      return {
        ok: true,
        runId,
        agentId,
        releasedCount: toRelease.length,
        releasedPaths: toRelease.map((row) => row.path),
      };
    });
  }

  postLearning(input: PostLearningInput): LearningRecord {
    const runId = this.resolveRunId(input.runId);
    const agentId = requireNonEmpty(input.agentId, 'agentId');
    const note = requireNonEmpty(input.note, 'note');
    const category: LearningCategory = input.category ?? 'discovery';
    const files = (input.files ?? []).map((item) => normalizeClaimPath(item, this.root));
    const now = new Date().toISOString();

    const result = this.db
      .prepare(
        `INSERT INTO learnings (run_id, agent_id, category, note, files_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(runId, agentId, category, note, JSON.stringify(files), now);

    const row = this.db
      .prepare(
        `SELECT id, run_id, agent_id, category, note, files_json, created_at
         FROM learnings WHERE id = ?`,
      )
      .get(Number(result.lastInsertRowid)) as unknown as RawLearningRow;

    return mapLearning(row);
  }

  readBoard(input: ReadBoardInput = {}): BoardSnapshot {
    const runId = this.resolveRunId(input.runId);
    return this.inTransaction(() => this.boardSnapshot(runId, input), 'DEFERRED');
  }

  private boardSnapshot(runId: string, input: ReadBoardInput): BoardSnapshot {
    const includeReleasedClaims = input.includeReleasedClaims ?? false;
    const limit = input.limit ?? 100;

    const claimsSql = includeReleasedClaims
      ? `SELECT id, run_id, path, agent_id, reason, status, claimed_at, released_at
         FROM file_claims WHERE run_id = ? ORDER BY id ASC`
      : `SELECT id, run_id, path, agent_id, reason, status, claimed_at, released_at
         FROM file_claims WHERE run_id = ? AND status = 'active' ORDER BY id ASC`;

    const claimRows = this.db.prepare(claimsSql).all(runId) as unknown as RawFileClaimRow[];

    const learningConditions = ['run_id = ?'];
    const learningParams: Array<string | number> = [runId];
    if (input.sinceLearningId !== undefined) {
      learningConditions.push('id > ?');
      learningParams.push(input.sinceLearningId);
    }
    if (input.category !== undefined) {
      learningConditions.push('category = ?');
      learningParams.push(input.category);
    }
    learningParams.push(limit);

    const learningRows = this.db
      .prepare(
        `SELECT id, run_id, agent_id, category, note, files_json, created_at
         FROM learnings
         WHERE ${learningConditions.join(' AND ')}
         ORDER BY id ASC
         LIMIT ?`,
      )
      .all(...learningParams) as unknown as RawLearningRow[];

    const reviewRows = this.db
      .prepare(
        `SELECT id, run_id, requester_agent, target_agent, branch, revision, summary, round, max_rounds, status, feedback, created_at, updated_at
         FROM reviews WHERE run_id = ? ORDER BY (status = 'pending') DESC, id DESC LIMIT ? OFFSET ?`,
      )
      .all(runId, limit, input.offset ?? 0) as unknown as RawReviewRow[];

    const escalationRows = this.db
      .prepare(
        `SELECT id, run_id, agent_id, question, context, status, answer, created_at, resolved_at
         FROM escalations WHERE run_id = ? ORDER BY (status = 'open') DESC, id DESC LIMIT ? OFFSET ?`,
      )
      .all(runId, limit, input.offset ?? 0) as unknown as RawEscalationRow[];

    return {
      runId,
      amendments: this.db.prepare(`
        SELECT kind, record_id AS recordId, version, status, text, decided_at AS decidedAt
        FROM decision_history WHERE run_id = ? AND (
          (kind = 'review' AND record_id IN (SELECT value FROM json_each(?))) OR
          (kind = 'escalation' AND record_id IN (SELECT value FROM json_each(?)))
        ) ORDER BY kind, record_id, version
      `).all(runId, JSON.stringify(reviewRows.map(row => row.id)), JSON.stringify(escalationRows.map(row => row.id))) as unknown as DecisionHistory[],
      totals: {
        reviews: Number(this.db.prepare('SELECT count(*) AS n FROM reviews WHERE run_id=?').get(runId)?.n),
        escalations: Number(this.db.prepare('SELECT count(*) AS n FROM escalations WHERE run_id=?').get(runId)?.n),
      },
      claims: claimRows.map(mapFileClaim),
      learnings: learningRows.map(mapLearning),
      reviews: reviewRows.map(mapReview),
      escalations: escalationRows.map(mapEscalation),
    };
  }

  readReviewPatch(reviewId: number, agent: string, offset = 0, runId = this.defaultRunId) {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid patch offset');
    return this.inTransaction(() => {
      const row = this.db.prepare(`SELECT r.revision, p.encoding, length(CAST(p.patch AS BLOB)) AS size, p.delivered,
        substr(CAST(p.patch AS BLOB), ?, 16385) AS chunk FROM review_patches p JOIN reviews r ON r.id=p.review_id
        WHERE r.run_id=? AND r.id=? AND r.target_agent=?`).get(offset + 1, runId, reviewId, agent);
      if (!row) throw new Error('Assigned review patch not found');
      if (offset > Number(row.delivered)) throw new Error('Fetch the patch in order');
      const bytes = row.chunk as Uint8Array;
      let count = Math.min(bytes.length, 16384);
      // Return complete UTF-8 characters, including any embedded NUL bytes.
      while (count > 0 && count < bytes.length && (bytes[count] & 0xc0) === 0x80) count--;
      const patch = new TextDecoder('utf-8', {fatal:true, ignoreBOM:true}).decode(bytes.subarray(0,count));
      const next = offset + count;
      this.db.prepare('UPDATE review_patches SET delivered=max(delivered,?) WHERE review_id=?').run(next, reviewId);
      return {revision:String(row.revision), encoding:row.encoding ?? 'utf8', patch, nextOffset:next < Number(row.size) ? next : null};
    });
  }

  /** Every review in the run, unpaginated, newest first. Used by merge gates. */
  listAllReviews(runId?: string): ReviewRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, run_id, requester_agent, target_agent, branch, revision, summary, round, max_rounds, status, feedback, created_at, updated_at
         FROM reviews WHERE run_id = ? ORDER BY id DESC`,
      )
      .all(this.resolveRunId(runId)) as unknown as RawReviewRow[];
    return rows.map(mapReview);
  }

  countOpenEscalations(runId?: string): number {
    return Number(
      this.db.prepare(`SELECT count(*) AS n FROM escalations WHERE run_id = ? AND status = 'open'`)
        .get(this.resolveRunId(runId))?.n ?? 0,
    );
  }

  getReview(reviewId: number, runId?: string): ReviewRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, run_id, requester_agent, target_agent, branch, revision, summary, round, max_rounds, status, feedback, created_at, updated_at
         FROM reviews WHERE id = ? AND run_id = ?`,
      )
      .get(reviewId, this.resolveRunId(runId)) as unknown as RawReviewRow | undefined;
    return row ? mapReview(row) : null;
  }

  reviewStatus(reviewId: number) {
    return this.db.prepare('SELECT status FROM reviews WHERE id=? AND run_id=?').get(reviewId, this.defaultRunId)?.status;
  }

  requestReview(input: RequestReviewInput): RequestReviewResult {
    const runId = this.resolveRunId(input.runId);
    const branch = requireNonEmpty(input.branch, 'branch');
    const targetAgent = requireNonEmpty(input.targetAgent, 'targetAgent');
    const requesterAgent = requireNonEmpty(input.requesterAgent, 'requesterAgent');
    const summary = input.summary?.trim() || null;
    const policy = this.db.prepare('SELECT max_rounds FROM run_policy WHERE run_id=?').get(runId);
    const maxRounds = Number(policy?.max_rounds ?? 2);
    if (requesterAgent === targetAgent) {
      return { ok: false, convergenceCapReached: false, round: 0, maxRounds, error: 'Cross-model QA requires another agent' };
    }
    const revision = requireNonEmpty(input.revision, 'revision').toLowerCase();
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision)) throw new Error('Provide a full commit or diff hash');
    if (input.patch !== undefined && createHash('sha256').update(input.patch, input.patchEncoding ?? 'utf8').digest('hex') !== revision) {
      throw new Error('Patch does not match the review revision');
    }
    return this.inTransaction(() => {
      const history = this.db.prepare('SELECT * FROM reviews WHERE run_id=? AND branch=? AND requester_agent=? AND target_agent=? ORDER BY id DESC')
        .all(runId, branch, requesterAgent, targetAgent) as unknown as RawReviewRow[];
      const same = history.find(row => row.revision === revision);
      if (same) {
        if (input.patch !== undefined) {
          if (same.status !== 'pending') throw new Error('Revision already has a finalized review');
          this.db.prepare('INSERT OR IGNORE INTO review_patches(review_id,patch,encoding) VALUES(?,?,?)')
            .run(same.id,input.patch,input.patchEncoding ?? 'utf8');
        }
        return {ok: true, convergenceCapReached: false, round: same.round, maxRounds, review: mapReview(same)};
      }
      const last = history[0];
      if (last?.status === 'pending' && last.revision) throw new Error('A different revision is still pending');
      let round = last?.status === 'changes_requested' ? last.round + 1 : 1;
      const now = new Date().toISOString();

      if (round > maxRounds) {
        const question = `Review convergence cap (${maxRounds} rounds) reached for branch "${branch}" between "${requesterAgent}" and "${targetAgent}". Human decision required.`;
        const cycleKey = `review:${last.id}`;
        this.db.prepare(`INSERT OR IGNORE INTO escalations (run_id, agent_id, question, context, status, created_at, cycle_key)
          VALUES (?, ?, ?, ?, 'open', ?, ?)`).run(runId, requesterAgent, question, summary, now, cycleKey);
        const escalationRow = this.db.prepare('SELECT * FROM escalations WHERE run_id=? AND cycle_key=?')
          .get(runId, cycleKey) as unknown as RawEscalationRow;
        if (escalationRow.status !== 'resolved' || escalationRow.answer !== 'resume') {
          return {
            ok: false,
            convergenceCapReached: true,
            round,
            maxRounds,
            escalation: mapEscalation(escalationRow),
            error: question,
          };
        }
        round = 1;
      }

      const insertResult = this.db
        .prepare(
          `INSERT INTO reviews (
             run_id, requester_agent, target_agent, branch, revision, summary,
             round, max_rounds, status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        )
        .run(runId, requesterAgent, targetAgent, branch, revision, summary, round, maxRounds, now, now);

      if (input.patch !== undefined) {
        this.db.prepare('INSERT INTO review_patches(review_id,patch,encoding) VALUES(?,?,?)')
          .run(insertResult.lastInsertRowid, input.patch,input.patchEncoding ?? 'utf8');
      }

      const reviewRow = this.db
        .prepare(
          `SELECT id, run_id, requester_agent, target_agent, branch, revision, summary, round, max_rounds, status, feedback, created_at, updated_at
           FROM reviews WHERE id = ?`,
        )
        .get(Number(insertResult.lastInsertRowid)) as unknown as RawReviewRow;

      return {
        ok: true,
        convergenceCapReached: false,
        round,
        maxRounds,
        review: mapReview(reviewRow),
      };
    });
  }

  private preserveDecision(run: string, previous: Omit<DecisionHistory, 'version'>, expected?: number): void {
    if (expected === undefined) throw new Error('Decision already finalized');
    const args = [run, previous.kind, previous.recordId];
    const count = this.db.prepare('SELECT count(*) AS n FROM decision_history WHERE run_id=? AND kind=? AND record_id=?').get(...args);
    if (expected !== count?.n) throw new Error('Decision has a newer version');
    this.db.prepare('INSERT INTO decision_history VALUES(?,?,?,?,?,?,?)')
      .run(...args, expected, previous.status, previous.text, previous.decidedAt);
  }

  submitReview(input: SubmitReviewInput): ReviewRecord {
    const runId = this.resolveRunId(input.runId);
    const feedback = requireNonEmpty(input.feedback, 'feedback');
    const reviewerAgent = requireNonEmpty(input.reviewerAgent, 'reviewerAgent');

    return this.inTransaction(() => {
      const existing = this.db
        .prepare(
          `SELECT id, run_id, requester_agent, target_agent, branch, revision, summary, round, max_rounds, status, feedback, created_at, updated_at
           FROM reviews WHERE id = ? AND run_id = ?`,
        )
        .get(input.reviewId, runId) as unknown as RawReviewRow | undefined;

      if (!existing) {
        throw new Error(`Review #${input.reviewId} not found in run "${runId}"`);
      }

      if (existing.target_agent !== reviewerAgent) {
        throw new Error(
          `Review #${input.reviewId} is assigned to "${existing.target_agent}", not "${reviewerAgent}"`,
        );
      }

      if (this.db.prepare('SELECT 1 FROM review_patches WHERE review_id=? AND delivered<length(CAST(patch AS BLOB))').get(input.reviewId)) {
        throw new Error('Read the complete assigned patch before submitting a decision');
      }
      if (existing.status !== 'pending') {
        if (existing.status === input.status && existing.feedback === feedback) return mapReview(existing);
        this.preserveDecision(runId, {kind:'review', recordId:existing.id, status:existing.status, text:existing.feedback ?? '',
          decidedAt:existing.updated_at}, input.amendVersion);
      }
      if (!existing.revision) throw new Error('Request a revision-pinned review for this legacy entry');
      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE reviews SET status = ?, feedback = ?, updated_at = ? WHERE id = ?`,
        )
        .run(input.status, feedback, now, input.reviewId);

      const updated = this.db
        .prepare(
          `SELECT id, run_id, requester_agent, target_agent, branch, revision, summary, round, max_rounds, status, feedback, created_at, updated_at
           FROM reviews WHERE id = ?`,
        )
        .get(input.reviewId) as unknown as RawReviewRow;

      return mapReview(updated);
    });
  }

  escalateToUser(input: EscalateToUserInput): EscalationRecord {
    const runId = this.resolveRunId(input.runId);
    const agentId = requireNonEmpty(input.agentId, 'agentId');
    const question = requireNonEmpty(input.question, 'question');
    const context = input.context?.trim() || null;
    const now = new Date().toISOString();

    const result = this.db
      .prepare(
        `INSERT INTO escalations (run_id, agent_id, question, context, status, created_at)
         VALUES (?, ?, ?, ?, 'open', ?)`,
      )
      .run(runId, agentId, question, context, now);

    const row = this.db
      .prepare(
        `SELECT id, run_id, agent_id, question, context, status, answer, created_at, resolved_at
         FROM escalations WHERE id = ?`,
      )
      .get(Number(result.lastInsertRowid)) as unknown as RawEscalationRow;

    return mapEscalation(row);
  }

  resolveEscalation(input: ResolveEscalationInput): EscalationRecord {
    const runId = this.resolveRunId(input.runId);
    const answer = requireNonEmpty(input.answer, 'answer');

    return this.inTransaction(() => {
      const existing = this.db
        .prepare(
          `SELECT * FROM escalations WHERE id = ? AND run_id = ?`,
        )
        .get(input.escalationId, runId) as unknown as RawEscalationRow | undefined;

      if (!existing) {
        throw new Error(`Escalation #${input.escalationId} not found in run "${runId}"`);
      }

      if (existing.status === 'resolved') {
        if (existing.answer === answer) return mapEscalation(existing);
        this.preserveDecision(runId, {kind:'escalation', recordId:existing.id, status:existing.status, text:existing.answer ?? '',
          decidedAt:existing.resolved_at!}, input.amendVersion);
      }
      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE escalations
           SET status = 'resolved', answer = ?, resolved_at = ?
           WHERE id = ?`,
        )
        .run(answer, now, input.escalationId);

      const row = this.db
        .prepare(
          `SELECT id, run_id, agent_id, question, context, status, answer, created_at, resolved_at
           FROM escalations WHERE id = ?`,
        )
        .get(input.escalationId) as unknown as RawEscalationRow;

      return mapEscalation(row);
    });
  }

  resetRun(runId?: string): void {
    const targetRunId = this.resolveRunId(runId);
    this.inTransaction(() => {
      this.db.prepare('DELETE FROM decision_history WHERE run_id = ?').run(targetRunId);
      this.db.prepare('DELETE FROM run_policy WHERE run_id = ?').run(targetRunId);
      this.db.prepare('DELETE FROM file_claims WHERE run_id = ?').run(targetRunId);
      this.db.prepare('DELETE FROM learnings WHERE run_id = ?').run(targetRunId);
      this.db.prepare('DELETE FROM reviews WHERE run_id = ?').run(targetRunId);
      this.db.prepare('DELETE FROM escalations WHERE run_id = ?').run(targetRunId);
      this.db.prepare('DELETE FROM agent_results WHERE run_id = ?').run(targetRunId);
    });
  }

  close(): void {
    this.db.close();
  }
}
