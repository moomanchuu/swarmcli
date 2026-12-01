import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AgentEvent, AgentSession } from '../drivers/types.js';

export interface PendingQuestion { token: string; prompt: string; requestId: number | string }
export interface RecoverySession {
  id: string;
  agent: string;
  previous: string | null;
  state: 'active' | 'completed' | 'failed' | 'restarting';
  sequence: number;
  lastAt: number;
  activity: string;
  questions: PendingQuestion[];
}

export type RepairChoice = 'allow' | 'deny' | 'restart';
interface Command {
  id: string; choice: RepairChoice; question: string | null; sequence: number; expires: number;
}

// Control messages never come from the shared agent blackboard. The coordinator
// only acts on its own live session handles, from the current launch attempt.
export class RecoveryControl {
  private constructor(private db: DatabaseSync, private scope: string) {}

  static open(root: string, dbPath: string, run: string, create = false, readOnly = false): RecoveryControl | undefined {
    const parent = realpathSync(tmpdir());
    const repo = realpathSync(root);
    if (parent === repo || parent.startsWith(repo + sep)) throw new Error('Doctor runtime directory must be outside the checkout');
    const uid = process.getuid!();
    const directory = join(parent, 'swarm-doctor-' + uid);
    if (create) mkdirSync(directory, {recursive:true, mode:0o700});
    if (!existsSync(directory)) return;
    const info = lstatSync(directory);
    if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077)) throw new Error('Unsafe Doctor runtime directory');
    const file = join(directory, 'control.sqlite');
    if (!create && !existsSync(file)) return;
    const db = new DatabaseSync(file, {readOnly});
    const scope = createHash('sha256').update(JSON.stringify([repo, realpathSync(dbPath), run])).digest('hex');
    try {
      db.exec('PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON');
      if (create) {
        db.exec(`CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY, scope TEXT NOT NULL, agent TEXT NOT NULL, previous TEXT,
          state TEXT NOT NULL, sequence INTEGER NOT NULL, lastAt INTEGER NOT NULL,
          activity TEXT NOT NULL, questions TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS sessions_scope ON sessions(scope);
          CREATE TABLE IF NOT EXISTS commands (
          id TEXT PRIMARY KEY, session TEXT REFERENCES sessions(id) ON DELETE CASCADE,
          choice TEXT NOT NULL, question TEXT, sequence INTEGER, expires INTEGER, outcome TEXT, atSequence INTEGER);`);
        // Called under the run lock, before launching any replacement generation.
        db.prepare('DELETE FROM sessions WHERE scope=? OR (state<>? AND lastAt<?)')
          .run(scope, 'active', Date.now() - 86_400_000);
      }
      return new RecoveryControl(db, scope);
    } catch (error) { db.close(); throw error; }
  }

  list(): RecoverySession[] {
    return this.db.prepare('SELECT * FROM sessions WHERE scope=? ORDER BY rowid').all(this.scope).map(row =>
      ({...row, questions: JSON.parse(String(row.questions))}) as RecoverySession);
  }

  enqueue(session: RecoverySession, choice: RepairChoice, question?: PendingQuestion): string {
    const id = randomUUID();
    const result = this.db.prepare(`INSERT INTO commands(id, session, choice, question, sequence, expires)
      SELECT ?,id,?,?,?,? FROM sessions WHERE scope=? AND id=? AND state='active'
      AND NOT EXISTS (SELECT 1 FROM commands WHERE session=? AND outcome IS NULL AND expires>?)`)
      .run(id, choice, question?.token ?? null, session.sequence, Date.now()+4000, this.scope, session.id, session.id, Date.now());
    if (!result.changes) throw new Error('Session changed or another repair is pending. Inspect the run again.');
    return id;
  }

  receipt(id: string) {
    return this.db.prepare('SELECT outcome,atSequence FROM commands WHERE id=?').get(id);
  }

  bind(agent: string, session: AgentSession, previous: string | null, signal: AbortSignal) {
    const id = randomUUID();
    let sequence = 0;
    let lastAt = Date.now();
    let activity = 'Session started';
    let dirty = false;
    let restarting = false;
    let handling = false;
    const questions = new Map<string, PendingQuestion>();
    const questionsJson = () => JSON.stringify([...questions.values()]);
    this.db.prepare("INSERT INTO sessions VALUES(?,?,?,?,'active',0,?,?, '[]')")
      .run(id,this.scope,agent,previous,lastAt,activity);
    const flush = () => {
      if (!dirty) return;
      this.db.prepare('UPDATE sessions SET sequence=?, lastAt=?, activity=?, questions=? WHERE id=?')
        .run(sequence,lastAt,activity,questionsJson(),id);
      dirty = false;
    };

    const poll = async () => {
      if (handling || signal.aborted) return;
      handling = true;
      try {
        flush();
        const command = this.db.prepare('SELECT * FROM commands WHERE session=? AND outcome IS NULL AND expires>? ORDER BY rowid LIMIT 1')
          .get(id,Date.now()) as unknown as Command | undefined;
        if (!command) return;
        let outcome: string;
        const baseline = sequence;
        try {
          if (restarting || !['running','waiting_permission'].includes(session.status)) throw new Error('Session is no longer running');
          if (command.choice === 'restart') {
            if (sequence !== command.sequence || questions.size) throw new Error('Activity or approval state changed; inspect again');
            restarting = true;
            // The runner waits for this session to exit before launching its successor.
            void session.stop().catch(() => {});
          } else {
            const pending = questions.get(command.question ?? '');
            if (!pending || session.status !== 'waiting_permission') throw new Error('Question was already answered or expired');
            await session.respondPermission(pending.requestId, command.choice === 'allow');
            questions.delete(pending.token);
            dirty = true;
          }
          outcome = 'applied';
        } catch (error) { outcome = String(error); }
        this.db.prepare('UPDATE commands SET outcome=?,atSequence=? WHERE id=?').run(outcome,baseline,command.id);
      } finally { handling = false; }
    };
    const timer = setInterval(() => { void poll().catch(() => {}); },150);
    timer.unref();
    return {
      id,
      get restarting() { return restarting; },
      observe(event: AgentEvent) {
        if (event.type === 'output' || event.type === 'tool_call') {
          sequence++;
          lastAt = Date.now();
          const detail = event.type === 'output' ? event.text.trim().slice(-240) : event.name;
          if (detail) activity = detail;
        }
        if (event.type === 'permission_prompt' && event.requestId !== undefined) {
          const token = randomUUID();
          questions.set(token,{token,requestId:event.requestId,prompt:event.prompt});
        }
        if (event.type === 'permission_resolved') {
          for (const [token, question] of questions) if (question.requestId === event.requestId) questions.delete(token);
        }
        if (event.type === 'status' && event.status !== 'waiting_permission') questions.clear();
        dirty = true;
      },
      finish: (ok: boolean) => {
        clearInterval(timer);
        flush();
        this.db.prepare("UPDATE sessions SET state=?,questions='[]' WHERE id=?")
          .run(restarting ? 'restarting' : ok ? 'completed' : 'failed',id);
      },
    };
  }

  close() { this.db.close(); }
}

export interface RecoveryIssue {
  agent: string;
  kind: 'approval' | 'stall';
  detail: string;
  question?: PendingQuestion;
}

export interface LiveRepairReport {
  agent: string;
  problem: RecoveryIssue['kind'];
  detail: string;
  questionToken?: string;
  action?: RepairChoice;
  outcome: 'pending' | 'unconfirmed' | 'applied' | 'activity' | 'completed' | 'failed';
}

export interface LiveFixOptions {
  restart?: string;
  questionToken?: string;
  answer?: 'allow' | 'deny';
  decide?: (issue: RecoveryIssue) => Promise<RepairChoice | undefined>;
}

export async function repairLive(control: RecoveryControl, options: LiveFixOptions, dryRun: boolean,
  stallMs: number, notes: string[]): Promise<LiveRepairReport[]> {
  const reports: LiveRepairReport[] = [];
  let matched = false;
  for (const session of control.list().filter(s => s.state === 'active')) {
    const selected = options.restart;
    if (selected && selected !== session.agent) continue;
    const issues: RecoveryIssue[] = session.questions.map(question => ({
      kind:'approval', agent:session.agent, detail:question.prompt, question,
    }));
    if (!issues.length && Date.now() - session.lastAt >= stallMs) {
      issues.push({kind:'stall', agent:session.agent, detail:'Last observed activity: ' + session.activity});
    }
    for (const issue of issues) {
      notes.push(`${session.agent}: ${issue.kind === 'approval' ? 'awaiting approval' : 'quiet'} — ${issue.detail}${issue.question ? ' (question ' + issue.question.token + ')' : ''}`);
      if (options.answer && (!issue.question || issue.question.token !== options.questionToken)) continue;
      if (options.restart && issue.kind !== 'stall') continue;
      const result: LiveRepairReport = {
        agent:session.agent, problem:issue.kind, detail:issue.detail, questionToken:issue.question?.token, outcome:'pending',
      };
      reports.push(result);
      matched = true;
      if (dryRun) continue;
      const choice = options.answer ?? (options.restart ? 'restart' : await options.decide?.(issue));
      if (!choice) { notes.push('Awaiting an explicit operator decision.'); continue; }
      if ((choice === 'restart') !== (issue.kind === 'stall')) throw new Error('Repair does not match the blocker');
      result.action = choice;
      result.outcome = 'unconfirmed';
      let id: string;
      try { id = control.enqueue(session, choice, issue.question); }
      catch (error) { notes.push(String(error)); continue; }
      const deadline = Date.now() + 5000;
      let report = 'Coordinator did not acknowledge the repair before the deadline.';
      do {
        await new Promise(resolve => setTimeout(resolve,100));
        const receipt = control.receipt(id);
        if (!receipt?.outcome) continue;
        if (receipt.outcome !== 'applied') { report = String(receipt.outcome); result.outcome = 'failed'; break; }
        result.outcome = 'applied';
        const attempts = control.list();
        const current = choice === 'restart' ? attempts.find(s => s.previous === session.id) : attempts.find(s => s.id === session.id);
        report = choice === 'restart' ? (current ? 'Replacement started; further progress unverified.' : 'Restart requested; replacement unverified.')
          : 'Answer delivered; further progress unverified.';
        if (!current) continue;
        if (current.state === 'failed') { result.outcome = 'failed'; report = 'Agent exited with a failure after the repair.'; break; }
        if (current.state === 'completed') { result.outcome = 'completed'; report = 'Agent completed its turn after the repair.'; break; }
        if (current.sequence > (choice === 'restart' ? 0 : Number(receipt.atSequence))) {
          result.outcome = 'activity';
          report = 'Agent produced fresh output or tool activity after the repair; task completion is unverified.';
        }
      } while (Date.now() < deadline);
      notes.push(`${session.agent} (${choice}): ${report}`);
    }
  }
  if (!matched && (options.answer || options.restart)) notes.push('No matching current blocker. Inspect the current question token or stall before retrying.');
  return reports;
}
