import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseSwarmConfig } from '../src/config/schema.js';
import {
  BlackboardService,
  normalizeClaimPath,
  pathsOverlap,
} from '../src/db/blackboard.js';
import { openBlackboardDb } from '../src/db/client.js';

const tempDirs: string[] = [];

function createTempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-bb-test-'));
  tempDirs.push(dir);
  return join(dir, 'blackboard.db');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('normalizeClaimPath & pathsOverlap', () => {
  it('normalizes slashes, dot-slash prefixes, and trailing slashes', () => {
    expect(normalizeClaimPath('./src//auth/login.ts')).toBe('src/auth/login.ts');
    expect(() => normalizeClaimPath('/src/auth/')).toThrow();
    expect(normalizeClaimPath('src\\auth\\login.ts')).toBe('src/auth/login.ts');
  });

  it('rejects empty paths and traversal segments', () => {
    expect(() => normalizeClaimPath('')).toThrow();
    expect(() => normalizeClaimPath('.')).toThrow();
    expect(() => normalizeClaimPath('../secret.ts')).toThrow();
    expect(() => normalizeClaimPath('src/../secret.ts')).toThrow();
  });

  it('detects exact and ancestor/descendant overlaps without false prefix positives', () => {
    expect(pathsOverlap('src/auth', 'src/auth/login.ts')).toBe(true);
    expect(pathsOverlap('src/auth/login.ts', 'src/auth')).toBe(true);
    expect(pathsOverlap('src/auth', 'src/auth')).toBe(true);
    expect(pathsOverlap('src/auth', 'src/auth-v2/login.ts')).toBe(false);
  });
});

describe('BlackboardService', () => {
  it('persists claims across separate SQLite connections', () => {
    const dbPath = createTempDbPath();
    const db1 = openBlackboardDb(dbPath);
    const db2 = openBlackboardDb(dbPath);

    try {
      const bb1 = new BlackboardService(db1);
      const bb2 = new BlackboardService(db2);

      const claimRes = bb1.claimFiles({
        paths: ['./src/a.ts', 'src/b.ts'],
        agentId: 'claude',
        reason: 'Implement auth core',
      });

      expect(claimRes.ok).toBe(true);
      expect(claimRes.claimed).toHaveLength(2);

      const snapshot = bb2.readBoard();
      expect(snapshot.claims).toHaveLength(2);
      expect(snapshot.claims.map((c) => c.path)).toEqual(['src/a.ts', 'src/b.ts']);
    } finally {
      db1.close();
      db2.close();
    }
  });

  it('rejects overlapping directory/file claims atomically and leaves no partial claims', () => {
    const db = openBlackboardDb(':memory:');
    const bb = new BlackboardService(db);

    try {
      expect(
        bb.claimFiles({ paths: ['src/auth'], agentId: 'claude' }).ok,
      ).toBe(true);

      const conflictRes = bb.claimFiles({
        paths: ['src/safe.ts', 'src/auth/login.ts'],
        agentId: 'codex',
      });

      expect(conflictRes.ok).toBe(false);
      expect(conflictRes.claimed).toHaveLength(0);
      expect(conflictRes.conflicts).toHaveLength(1);
      expect(conflictRes.conflicts[0]).toMatchObject({
        requestedPath: 'src/auth/login.ts',
        existingPath: 'src/auth',
        ownerAgentId: 'claude',
      });

      // Verify src/safe.ts was NOT claimed when batch failed
      const board = bb.readBoard();
      expect(board.claims.map((c) => c.path)).toEqual(['src/auth']);

      // Also verify reverse direction: claiming parent directory when child file is claimed
      expect(
        bb.claimFiles({ paths: ['src/api/routes.ts'], agentId: 'codex' }).ok,
      ).toBe(true);
      const reverseConflict = bb.claimFiles({
        paths: ['src/api'],
        agentId: 'gemini',
      });
      expect(reverseConflict.ok).toBe(false);
      expect(reverseConflict.conflicts[0]?.ownerAgentId).toBe('codex');
    } finally {
      bb.close();
    }
  });

  it('supports idempotent re-claims and releases', () => {
    const db = openBlackboardDb(':memory:');
    const bb = new BlackboardService(db);

    try {
      const first = bb.claimFiles({
        paths: ['src/index.ts'],
        agentId: 'codex',
        reason: 'initial',
      });
      expect(first.claimed).toHaveLength(1);

      const reclaim = bb.claimFiles({
        paths: ['src/index.ts'],
        agentId: 'codex',
        reason: 'updated reason',
      });
      expect(reclaim.ok).toBe(true);
      expect(reclaim.claimed).toHaveLength(0);
      expect(reclaim.alreadyOwned).toHaveLength(1);
      expect(reclaim.alreadyOwned[0]?.reason).toBe('updated reason');

      const release = bb.releaseFiles({
        paths: ['src/index.ts'],
        agentId: 'codex',
      });
      expect(release.releasedCount).toBe(1);

      const nowAvailable = bb.claimFiles({
        paths: ['src/index.ts'],
        agentId: 'claude',
      });
      expect(nowAvailable.ok).toBe(true);
      expect(nowAvailable.claimed).toHaveLength(1);
    } finally {
      bb.close();
    }
  });

  it('filters learnings by sinceLearningId, category, and limit', () => {
    const db = openBlackboardDb(':memory:');
    const bb = new BlackboardService(db);

    try {
      const l1 = bb.postLearning({
        note: 'Found legacy config parser',
        category: 'discovery',
        files: ['src/config.ts'],
        agentId: 'claude',
      });
      bb.postLearning({
        note: 'Do not use regex for nested YAML',
        category: 'dead_end',
        agentId: 'codex',
      });
      bb.postLearning({
        note: 'SQLite column stores UTC ISO strings',
        category: 'schema_quirk',
        agentId: 'gemini',
      });

      const afterFirst = bb.readBoard({ sinceLearningId: l1.id });
      expect(afterFirst.learnings).toHaveLength(2);

      const deadEnds = bb.readBoard({ category: 'dead_end' });
      expect(deadEnds.learnings).toHaveLength(1);
      expect(deadEnds.learnings[0]?.note).toContain('regex');

      const limited = bb.readBoard({ limit: 2 });
      expect(limited.learnings).toHaveLength(2);
    } finally {
      bb.close();
    }
  });

  it('enforces cross-model review and convergence cap auto-escalation', () => {
    const db = openBlackboardDb(':memory:');
    const bb = new BlackboardService(db);

    try {
      const selfReview = bb.requestReview({
        branch: 'swarm/codex-auth',
        targetAgent: 'codex', revision: 'a'.repeat(40),
        requesterAgent: 'codex',
      });
      expect(selfReview.ok).toBe(false);
      expect(selfReview.error).toContain('Cross-model QA');

      const r1 = bb.requestReview({
        branch: 'swarm/codex-auth',
        targetAgent: 'gemini',
        requesterAgent: 'codex',
        summary: 'Round 1 diff',
        revision: 'a'.repeat(40),
      });
      expect(r1.ok).toBe(true);
      expect(r1.round).toBe(1);

      const reviewed1 = bb.submitReview({
        reviewId: r1.review!.id,
        status: 'changes_requested',
        feedback: 'Add null check on token expiry',
        reviewerAgent: 'gemini',
      });
      expect(reviewed1.status).toBe('changes_requested');

      const r2 = bb.requestReview({
        branch: 'swarm/codex-auth',
        targetAgent: 'gemini',
        requesterAgent: 'codex',
        summary: 'Round 2 diff',
        revision: 'b'.repeat(40),
      });
      expect(r2.ok).toBe(true);
      expect(r2.round).toBe(2);

      expect(bb.requestReview({branch:'swarm/codex-auth', targetAgent:'gemini', requesterAgent:'codex', revision:'b'.repeat(40)}).review?.id).toBe(r2.review!.id);
      bb.submitReview({reviewId:r2.review!.id, reviewerAgent:'gemini', status:'changes_requested', feedback:'Revise'});
      // Round 3 exceeds maxRounds=2 and must auto-escalate
      const r3 = bb.requestReview({
        branch: 'swarm/codex-auth',
        targetAgent: 'gemini',
        requesterAgent: 'codex',
        summary: 'Round 3 disagreement',
        revision: 'c'.repeat(40),
      });
      expect(r3.ok).toBe(false);
      expect(r3.convergenceCapReached).toBe(true);
      expect(r3.escalation?.status).toBe('open');
      expect(r3.escalation?.question).toContain('convergence cap');
    } finally {
      bb.close();
    }
  });

  it('deduplicates revisions and capped requests, preserves amendments and honors human resumption', () => {
    const bb = new BlackboardService(openBlackboardDb(':memory:'));
    try {
      bb.configureRun(1);
      const request = {requesterAgent:'builder',targetAgent:'auditor',branch:'topic',revision:'a'.repeat(40)};
      const review = bb.requestReview(request).review!;
      expect(bb.requestReview(request).review!.id).toBe(review.id);
      const verdict = {reviewId:review.id, reviewerAgent:'auditor', feedback:'Revise', status:'changes_requested' as const};
      bb.submitReview(verdict);
      expect(bb.submitReview(verdict).feedback).toBe('Revise');
      expect(() => bb.submitReview({...verdict, feedback:'Other'})).toThrow();
      bb.submitReview({...verdict,feedback:'Clarification',amendVersion:0});
      const newer = {...request,revision:'b'.repeat(40)};
      const escalation = bb.requestReview(newer).escalation!;
      expect(bb.requestReview(newer).escalation!.id).toBe(escalation.id);
      bb.resolveEscalation({escalationId:escalation.id,answer:'close'});
      expect(() => bb.resolveEscalation({escalationId:escalation.id,answer:'resume'})).toThrow();
      bb.resolveEscalation({escalationId:escalation.id,answer:'resume',amendVersion:0});
      expect(bb.requestReview(newer).review?.status).toBe('pending');
      expect(bb.readBoard().amendments.map(item => item.text)).toEqual(['close','Revise']);
    } finally {bb.close();}
  });

  it('opens an existing board and requires a pinned revision for new approvals', () => {
    const dbPath = createTempDbPath();
    const old = openBlackboardDb(dbPath);
    old.exec("ALTER TABLE reviews DROP COLUMN revision; DROP INDEX escalation_cycle; ALTER TABLE escalations DROP COLUMN cycle_key");
    old.prepare(`INSERT INTO reviews (run_id,requester_agent,target_agent,branch,round,max_rounds,status,created_at,updated_at)
      VALUES ('default','builder','auditor','topic',1,2,'pending','then','then')`).run();
    old.close();
    const board = new BlackboardService(openBlackboardDb(dbPath));
    try {
      expect(board.readBoard().reviews[0].revision).toBeNull();
      expect(() => board.submitReview({reviewId:1,status:'approved',reviewerAgent:'auditor',feedback:'ok'})).toThrow(/legacy/);
      expect(board.requestReview({branch:'topic',revision:'f'.repeat(40),requesterAgent:'builder',targetAgent:'auditor'}).review?.status).toBe('pending');
    } finally {board.close();}
  });

  it('shows new open blockers first and pages through completed history', () => {
    const bb = new BlackboardService(openBlackboardDb(':memory:'));
    try {
      for (let i=0; i<101; i++) bb.escalateToUser({question:String(i),agentId:'builder'});
      bb.resolveEscalation({escalationId:101,answer:'done'});
      expect(bb.readBoard().escalations[0].id).toBe(100);
      expect(bb.readBoard({offset:100}).escalations.map(row => row.id)).toEqual([101]);
      expect(bb.readBoard().totals.escalations).toBe(101);
    } finally {bb.close();}
  });

  it('supports user escalation and resolution lifecycle', () => {
    const db = openBlackboardDb(':memory:');
    const bb = new BlackboardService(db);

    try {
      const esc = bb.escalateToUser({
        question: 'Should auth tokens expire after 7d or 30d?',
        context: 'Builder and auditor disagree on default TTL.',
        agentId: 'claude',
      });
      expect(esc.status).toBe('open');

      const resolved = bb.resolveEscalation({
        escalationId: esc.id,
        answer: 'Use 7d access tokens with refresh rotation.',
      });
      expect(resolved.status).toBe('resolved');
      expect(resolved.answer).toBe('Use 7d access tokens with refresh rotation.');
      expect(resolved.resolvedAt).toBeTruthy();
    } finally {
      bb.close();
    }
  });
});

describe('SwarmConfigSchema', () => {
  it('parses swarm.yaml.example cleanly', () => {
    const examplePath = resolve(process.cwd(), 'swarm.yaml.example');
    const raw = readFileSync(examplePath, 'utf8');
    const config = parseSwarmConfig(raw);

    expect(config.version).toBe(1);
    expect(config.default_agent).toBe('claude');
    expect(config.triage.max_review_rounds).toBe(2);
    expect(config.git.wip_strategy).toBe('copy_to_worktree');
    expect(config.agents.builder?.cli).toBe('codex');
    expect(config.agents.auditor?.permissions).toBe('read-only');
  });
});

it('requires the assigned reviewer to fetch every page of a managed revision before submitting', async () => {
  const {createHash} = await import('node:crypto');
  const board = new BlackboardService(openBlackboardDb(':memory:'));
  try {
    const patch = 'feature🧪\0\n'.repeat(5000);
    const revision = createHash('sha256').update(patch).digest('hex');
    const review = board.requestReview({branch:'feature', requesterAgent:'builder',targetAgent:'auditor',patch,revision}).review!;
    const submit = () => board.submitReview({reviewId:review.id,reviewerAgent:'auditor',status:'approved',feedback:'reviewed'});
    expect(submit).toThrow(/complete/);
    expect(() => board.readReviewPatch(review.id,'builder')).toThrow(/not found/);
    expect(() => board.readReviewPatch(review.id,'auditor',3)).toThrow(/in order/);
    let page = board.readReviewPatch(review.id,'auditor');
    expect(board.readReviewPatch(review.id,'auditor')).toEqual(page);
    expect(submit).toThrow(/complete/);
    let restored = page.patch;
    while (page.nextOffset !== null) {
      page = board.readReviewPatch(review.id,'auditor',page.nextOffset);
      restored += page.patch;
    }
    expect(restored).toBe(patch);
    expect(submit().status).toBe('approved');
  } finally { board.close(); }
});
