import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseSwarmConfig } from '../src/config/schema.js';
import { BlackboardService } from '../src/db/blackboard.js';
import { openBlackboardDb } from '../src/db/client.js';
import { ProcessRegistry, isPidAlive, readOsProcessIdentity } from '../src/db/processes.js';
import { detectLogAnomalies } from '../src/doctor/analyzers.js';
import { readAgentLog } from '../src/doctor/event-log.js';
import { SwarmDoctor } from '../src/doctor/service.js';
import { SwarmRunner } from '../src/runner/orchestrator.js';

const tempDirs: string[] = [];
const spawnedPids: number[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function createTempRepo(prefix = 'swarm-doctor-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  git(dir, 'init');
  git(dir, 'config', 'user.name', 'Swarm Test');
  git(dir, 'config', 'user.email', 'swarm@example.com');
  writeFileSync(join(dir, 'README.md'), '# Doctor Repo\n', 'utf8');
  git(dir, 'add', 'README.md');
  git(dir, 'commit', '-m', 'Initial commit');
  return dir;
}

function spawnDetachedSleeper(): number {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  if (!child.pid) {
    throw new Error('Failed to spawn sleeper test process');
  }
  spawnedPids.push(child.pid);
  return child.pid;
}

afterEach(() => {
  while (spawnedPids.length > 0) {
    const pid = spawnedPids.pop()!;
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already exited.
      }
    }
  }

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Stage A telemetry & crash-safe JSONL logging', () => {
  it('records completed runs, agent process metrics, and JSONL logs in SwarmRunner.run()', async () => {
    const repoRoot = createTempRepo();
    const dbPath = join(repoRoot, '.swarm', 'blackboard.db');
    const script =
      "const fs=require('fs');fs.writeFileSync('out.txt','hello');console.log('WORKER_OK');";

    const config = parseSwarmConfig(
      JSON.stringify({
        version: 1,
        default_agent: 'builder',
        agents: {
          builder: {
            cli: process.execPath,
            role: 'Build',
            permissions: 'read-write',
            driver: 'pty',
            args: ['-e', script],
          },
        },
      }),
    );

    const runner = new SwarmRunner({ repoRoot, config, dbPath, runId: 'doc-complete' });
    const result = await runner.run({ prompt: 'Write out.txt', keepWorktrees: true });

    expect(result.agents[0]?.exit.code).toBe(0);

    const db = openBlackboardDb(dbPath);
    try {
      const registry = new ProcessRegistry(db);
      const run = registry.getRun('doc-complete');
      expect(run).not.toBeNull();
      expect(run?.terminationReason).toBe('completed');
      expect(run?.endedAt).toBeTruthy();

      const procs = registry.listProcesses('doc-complete');
      expect(procs).toHaveLength(1);
      expect(procs[0]?.status).toBe('completed');
      expect(procs[0]?.eventCount).toBeGreaterThan(0);
      expect(procs[0]?.outputBytes).toBeGreaterThan(0);
      expect(existsSync(procs[0]!.logPath)).toBe(true);

      const events = readAgentLog(procs[0]!.logPath);
      expect(events.some((ev) => ev.type === 'output' && ev.text.includes('WORKER_OK'))).toBe(
        true,
      );
      expect(events.some((ev) => ev.type === 'exit')).toBe(true);
    } finally {
      db.close();
    }
  });

  it('records termination_reason=sigint and preserves pre-abort JSONL events on Ctrl+C abort', async () => {
    const repoRoot = createTempRepo();
    const dbPath = join(repoRoot, '.swarm', 'blackboard.db');
    const script = "console.log('LOOP_TICK_1'); setInterval(() => {}, 1000);";

    const config = parseSwarmConfig(
      JSON.stringify({
        version: 1,
        default_agent: 'builder',
        agents: {
          builder: {
            cli: process.execPath,
            role: 'Build',
            permissions: 'read-write',
            driver: 'pty',
            args: ['-e', script],
          },
        },
      }),
    );

    const runner = new SwarmRunner({ repoRoot, config, dbPath, runId: 'doc-sigint' });
    const controller = new AbortController();

    await runner.run({
      prompt: 'Hang until interrupted',
      signal: controller.signal,
      onEvent: (event) => {
        if (event.type === 'output' && event.text.includes('LOOP_TICK_1')) {
          controller.abort('sigint');
        }
      },
    });

    const db = openBlackboardDb(dbPath);
    try {
      const registry = new ProcessRegistry(db);
      const run = registry.getRun('doc-sigint');
      expect(run?.terminationReason).toBe('sigint');

      const procs = registry.listProcesses('doc-sigint');
      expect(procs).toHaveLength(1);
      expect(procs[0]?.status).toBe('stopped');

      const events = readAgentLog(procs[0]!.logPath);
      expect(events.some((ev) => ev.type === 'output' && ev.text.includes('LOOP_TICK_1'))).toBe(
        true,
      );
    } finally {
      db.close();
    }
  });
});

describe('Deterministic anomaly detectors (detectLogAnomalies)', () => {
  it('detects silent_stall for running and waiting_permission processes', () => {
    const nowMs = Date.parse('2026-12-01T00:30:00.000Z');
    const staleAt = '2026-12-01T00:28:00.000Z';

    const runningStall = detectLogAnomalies([], {
      agentId: 'builder',
      status: 'running',
      alive: true,
      lastEventAt: staleAt,
      nowMs,
      stallThresholdMs: 60_000,
    });
    expect(runningStall.map((a) => a.kind)).toContain('silent_stall');

    const permStall = detectLogAnomalies([], {
      agentId: 'builder',
      status: 'waiting_permission',
      alive: true,
      lastEventAt: staleAt,
      nowMs,
      stallThresholdMs: 60_000,
    });
    expect(permStall[0]?.severity).toBe('critical');
    expect(permStall[0]?.kind).toBe('silent_stall');
  });

  it('detects consecutive identical and alternating tool_call loops', () => {
    const ts = '2026-12-01T00:25:00.000Z';
    const identical = detectLogAnomalies(
      [
        { type: 'tool_call', agentName: 'builder', name: 'read_board', status: 'ok', input: {}, timestamp: ts },
        { type: 'tool_call', agentName: 'builder', name: 'read_board', status: 'ok', input: {}, timestamp: ts },
        { type: 'tool_call', agentName: 'builder', name: 'read_board', status: 'ok', input: {}, timestamp: ts },
      ],
      { agentId: 'builder' },
    );
    expect(identical.map((a) => a.kind)).toContain('tool_call_loop');

    const alternating = detectLogAnomalies(
      [
        { type: 'tool_call', agentName: 'builder', name: 'claim_files', status: 'ok', input: { p: 'a' }, timestamp: ts },
        { type: 'tool_call', agentName: 'builder', name: 'read_board', status: 'ok', input: {}, timestamp: ts },
        { type: 'tool_call', agentName: 'builder', name: 'claim_files', status: 'ok', input: { p: 'a' }, timestamp: ts },
        { type: 'tool_call', agentName: 'builder', name: 'read_board', status: 'ok', input: {}, timestamp: ts },
      ],
      { agentId: 'builder' },
    );
    expect(alternating.map((a) => a.kind)).toContain('tool_call_loop');
  });

  it('detects repeating_error_loop and high_burn_no_progress', () => {
    const ts = '2026-12-01T00:25:00.000Z';
    const bigText = `${'Error: EACCES permission denied while editing src/app.ts\n'.repeat(4)}${'x'.repeat(35000)}`;
    const anomalies = detectLogAnomalies(
      [{ type: 'output', agentName: 'builder', stream: 'stdout', text: bigText, timestamp: ts }],
      {
        agentId: 'builder',
        worktreeChangedFilesCount: 0,
        outputBytes: Buffer.byteLength(bigText, 'utf8'),
      },
    );

    const kinds = anomalies.map((a) => a.kind);
    expect(kinds).toContain('repeating_error_loop');
    expect(kinds).toContain('high_burn_no_progress');
  });

  it('returns no anomalies for a healthy completed log', () => {
    const ts = '2026-12-01T00:25:00.000Z';
    const anomalies = detectLogAnomalies(
      [
        { type: 'status', agentName: 'builder', status: 'running', timestamp: ts },
        { type: 'tool_call', agentName: 'builder', name: 'claim_files', status: 'ok', input: { paths: ['src/a.ts'] }, timestamp: ts },
        { type: 'output', agentName: 'builder', stream: 'stdout', text: 'Updated src/a.ts cleanly.\n', timestamp: ts },
        { type: 'exit', agentName: 'builder', code: 0, signal: null, timestamp: ts },
      ],
      {
        agentId: 'builder',
        status: 'completed',
        alive: false,
        worktreeChangedFilesCount: 1,
        outputBytes: 128,
        toolCallCount: 1,
      },
    );
    expect(anomalies).toEqual([]);
  });
});

describe('Stage B SwarmDoctor status, stop, and fix', () => {
  it('flags surviving post-Ctrl+C processes, refuses unregistered PIDs, and safely stops + releases claims', async () => {
    const repoRoot = createTempRepo();
    const dbPath = join(repoRoot, '.swarm', 'blackboard.db');
    const sleeperPid = spawnDetachedSleeper();
    const identity = readOsProcessIdentity(sleeperPid);
    expect(identity.alive).toBe(true);

    const db = openBlackboardDb(dbPath);
    try {
      const registry = new ProcessRegistry(db);
      const blackboard = new BlackboardService(db, 'sigint-run');
      registry.startRun({ runId: 'sigint-run', prompt: 'Refactor auth', repoRoot });
      registry.finishRun({ runId: 'sigint-run', terminationReason: 'sigint' });
      registry.registerProcess({
        runId: 'sigint-run',
        agentId: 'builder',
        driver: 'acp',
        pid: sleeperPid,
        pgid: sleeperPid,
        command: process.execPath,
        processStartedMarker: identity.lstart,
        worktreePath: repoRoot,
        logPath: join(repoRoot, '.swarm', 'logs', 'sigint-run', 'builder.jsonl'),
      });
      blackboard.claimFiles({
        paths: ['src/auth.ts'],
        agentId: 'builder',
        reason: 'WIP before Ctrl+C',
      });
    } finally {
      db.close();
    }

    const doctor = new SwarmDoctor({ repoRoot, dbPath });
    const status = await doctor.status();
    expect(status.healthy).toBe(false);
    expect(status.targetRun?.runId).toBe('sigint-run');
    expect(status.anomalies.some((a) => a.kind === 'surviving_process' && a.pid === sleeperPid)).toBe(
      true,
    );

    // Refuses to signal unregistered PIDs
    await expect(
      doctor.stop({ target: '99999999', runId: 'sigint-run' }),
    ).rejects.toThrow(/not registered/i);

    // Stops tracked surviving agent process and releases claims
    const stopRes = await doctor.stop({
      target: 'builder',
      runId: 'sigint-run',
      releaseClaims: true,
      force: true,
    });
    expect(stopRes).toHaveLength(1);
    expect(['stopped', 'force_killed']).toContain(stopRes[0]?.action);
    expect(stopRes[0]?.releasedClaims).toEqual(['src/auth.ts']);
    expect(isPidAlive(sleeperPid)).toBe(false);

    const afterStatus = await doctor.status({ runId: 'sigint-run' });
    expect(afterStatus.anomalies.some((a) => a.kind === 'surviving_process')).toBe(false);
  });

  it('refuses to stop a live PID when OS process identity does not match (PID reuse guard)', async () => {
    const repoRoot = createTempRepo();
    const dbPath = join(repoRoot, '.swarm', 'blackboard.db');
    const sleeperPid = spawnDetachedSleeper();

    const db = openBlackboardDb(dbPath);
    try {
      const registry = new ProcessRegistry(db);
      registry.startRun({ runId: 'pid-reuse', prompt: 'Check guard', repoRoot });
      registry.registerProcess({
        runId: 'pid-reuse',
        agentId: 'builder',
        driver: 'acp',
        pid: sleeperPid,
        pgid: sleeperPid,
        command: '/nonexistent/other-binary',
        processStartedMarker: 'Thu Jan  1 00:00:00 1970',
        worktreePath: repoRoot,
        logPath: join(repoRoot, '.swarm', 'logs', 'pid-reuse', 'builder.jsonl'),
      });
    } finally {
      db.close();
    }

    const doctor = new SwarmDoctor({
      repoRoot,
      dbPath,
      readProcessIdentity: (pid) => ({
        alive: isPidAlive(pid),
        lstart: 'Tue Dec  1 00:25:00 2026',
        command: '/bin/sleep 999',
      }),
    });
    const stopRes = await doctor.stop({ target: 'builder', runId: 'pid-reuse' });
    expect(stopRes[0]?.action).toBe('refused_identity_mismatch');
    expect(isPidAlive(sleeperPid)).toBe(true);
  });

  it('supports dry-run and apply modes in SwarmDoctor.fix() for dead processes and stale claims', async () => {
    const repoRoot = createTempRepo();
    const dbPath = join(repoRoot, '.swarm', 'blackboard.db');

    const db = openBlackboardDb(dbPath);
    try {
      const registry = new ProcessRegistry(db);
      const blackboard = new BlackboardService(db, 'dead-run');
      registry.startRun({ runId: 'dead-run', prompt: 'Crashed run', repoRoot });
      registry.registerProcess({
        runId: 'dead-run',
        agentId: 'builder',
        driver: 'pty',
        pid: 99999998,
        pgid: 99999996,
        command: process.execPath,
        processStartedMarker: null,
        worktreePath: repoRoot,
        logPath: join(repoRoot, '.swarm', 'logs', 'dead-run', 'builder.jsonl'),
      });
      blackboard.claimFiles({ paths: ['src/stale.ts'], agentId: 'builder' });
    } finally {
      db.close();
    }

    const doctor = new SwarmDoctor({ repoRoot, dbPath });
    const dryRun = await doctor.fix({ runId: 'dead-run', dryRun: true });
    expect(dryRun.dryRun).toBe(true);
    expect(dryRun.markedCrashedProcessIds).toHaveLength(1);
    expect(dryRun.markedCrashedRun).toBe(true);
    expect(dryRun.releasedClaimPaths).toEqual(['src/stale.ts']);

    // Verify nothing mutated during dry run
    const midStatus = await doctor.status({ runId: 'dead-run' });
    expect(midStatus.targetRun?.terminationReason).toBe('running');
    expect(midStatus.board?.claims).toHaveLength(1);

    const applied = await doctor.fix({ runId: 'dead-run', dryRun: false });
    expect(applied.dryRun).toBe(false);
    expect(applied.markedCrashedProcessIds).toHaveLength(1);
    expect(applied.markedCrashedRun).toBe(true);
    expect(applied.releasedClaimPaths).toEqual(['src/stale.ts']);

    const endStatus = await doctor.status({ runId: 'dead-run' });
    expect(endStatus.targetRun?.terminationReason).toBe('crashed');
    expect(endStatus.processes[0]?.process.status).toBe('crashed');
    expect(endStatus.board?.claims).toHaveLength(0);
  });
});

describe('swarm doctor CLI commands', () => {
  const cli = resolve('dist/cli.js');

  it('supports status, fix --dry-run, confirmation guardrail, and fix --yes', () => {
    const repoRoot = createTempRepo();
    const dbPath = join(repoRoot, '.swarm', 'blackboard.db');

    const db = openBlackboardDb(dbPath);
    try {
      const registry = new ProcessRegistry(db);
      const blackboard = new BlackboardService(db, 'cli-doc-run');
      registry.startRun({ runId: 'cli-doc-run', prompt: 'CLI doctor test', repoRoot });
      registry.registerProcess({
        runId: 'cli-doc-run',
        agentId: 'builder',
        driver: 'acp',
        pid: 99999997,
        pgid: 99999997,
        command: process.execPath,
        worktreePath: repoRoot,
        logPath: join(repoRoot, '.swarm', 'logs', 'cli-doc-run', 'builder.jsonl'),
      });
      blackboard.claimFiles({ paths: ['src/locked.ts'], agentId: 'builder' });
    } finally {
      db.close();
    }

    const statusRes = spawnSync(
      process.execPath,
      [cli, 'doctor', 'status', '--json', '--db', dbPath],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    expect(statusRes.status).toBe(0);
    const statusJson = JSON.parse(statusRes.stdout);
    expect(statusJson.healthy).toBe(false);
    expect(statusJson.anomalies.some((a: { kind: string }) => a.kind === 'stale_claim')).toBe(true);

    const dryFixRes = spawnSync(
      process.execPath,
      [cli, 'doctor', 'fix', '--dry-run', '--json', '--db', dbPath],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    expect(dryFixRes.status).toBe(0);
    expect(JSON.parse(dryFixRes.stdout).releasedClaimPaths).toEqual(['src/locked.ts']);

    // Non-interactive fix without --yes is rejected
    const blockedFix = spawnSync(
      process.execPath,
      [cli, 'doctor', 'fix', '--db', dbPath],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    expect(blockedFix.status).toBe(1);
    expect(blockedFix.stderr).toContain('--yes');

    const appliedFix = spawnSync(
      process.execPath,
      [cli, 'doctor', 'fix', '--yes', '--json', '--db', dbPath],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    expect(appliedFix.status).toBe(0);
    expect(JSON.parse(appliedFix.stdout).markedCrashedRun).toBe(true);
  });
});

async function doctorCli(repoRoot: string, ...args: string[]) {
  const {stdout} = await promisify(execFile)(process.execPath,
    [resolve('dist/cli.js'), 'doctor', 'fix', '--json', ...args], {cwd:repoRoot});
  return JSON.parse(stdout);
}

function trackedRun(agents: Record<string, {driver?: string; args: string[]}>) {
  const repoRoot = createTempRepo();
  const config = parseSwarmConfig(JSON.stringify({version:1, agents:Object.fromEntries(
    Object.entries(agents).map(([name, agent]) => [name,{cli:process.execPath,role:'work',permissions:'read-write',timeout_ms:12000,...agent}])
  )}));
  const abort = new AbortController();
  const runner = new SwarmRunner({repoRoot,config,runId:'test-repair'});
  const output: string[] = [];
  const run = runner.run({prompt:'Original task',signal:abort.signal,keepWorktrees:true,onEvent:event=>{
    if (event.type === 'output' || event.type === 'permission_prompt') output.push(event.type === 'output' ? event.text : event.prompt);
  }});
  return {repoRoot,run,abort, async waitFor(text: string) {
    for (let i=0;i<100;i++) {
      if (output.some(s => s.includes(text))) return;
      await delay(50);
    }
    throw new Error('Missing event ' + text + ': ' + output.join(' '));
  }};
}

it.each(['allow','deny'])('delivers the exact ACP question decision %s from a separate Doctor process', async answer => {
  const t = trackedRun({builder:{driver:'acp',args:[resolve('tests/fixtures/mock-acp-agent.mjs')]}});
  try {
    await t.waitFor('Allow edit');
    const plan = await doctorCli(t.repoRoot,'--dry-run');
    const token = plan.repairs[0]?.questionToken;
    expect(token).toBeTruthy();
    await expect(doctorCli(t.repoRoot,'--question','outdated','--answer',answer,'--yes'))
      .rejects.toMatchObject({code:1,stdout:expect.stringContaining('No matching current blocker')});
    const fixed = await doctorCli(t.repoRoot,'--question',token,'--answer',answer,'--yes');
    expect(fixed.notes.join(' ')).toMatch(/completed its turn|fresh output/);
    const result = await t.run;
    expect(result.agents[0].output).toContain(answer === 'allow' ? 'allow_once' : 'cancelled');
  } finally { t.abort.abort(); await t.run; }
});

it('restarts only the confirmed quiet agent with the original task and its existing edits', async () => {
  const script = `const fs=require('node:fs');
    if (!fs.existsSync('partial.txt')) { fs.writeFileSync('partial.txt','first attempt'); console.log('waiting here'); setInterval(()=>{},5000); }
    else { console.log('resumed with '+fs.readFileSync('partial.txt')+' and '+process.env.SWARM_PROMPT); }`;
  const t = trackedRun({builder:{args:['-e',script]},peer:{args:['-e',"console.log('one peer launch')"]}});
  try {
    await t.waitFor('waiting here');
    const preview = await doctorCli(t.repoRoot,'--stall-seconds','0.1','--dry-run');
    expect(preview.notes.join(' ')).toContain('waiting here');
    await doctorCli(t.repoRoot,'--stall-seconds','0.1','--yes'); // no opt-in to restart
    const fixed = await doctorCli(t.repoRoot,'--stall-seconds','0.1','--restart','builder','--yes');
    expect(fixed.notes.join(' ')).toMatch(/completed its turn|fresh output/);
    const {agents} = await t.run;
    const worker = agents.find(a=>a.agentName==='builder')!;
    expect(worker.exit.code).toBe(0);
    expect(worker.output).toContain('resumed with first attempt');
    expect(worker.output).toContain('Original task');
    const db=openBlackboardDb(join(t.repoRoot,'.swarm','blackboard.db'));
    try {
      const records=new ProcessRegistry(db).listProcesses('test-repair');
      expect(records.filter(p=>p.agentId==='builder')).toHaveLength(2);
      expect(new Set(records.filter(p=>p.agentId==='builder').map(p=>p.worktreePath)).size).toBe(1);
      expect(records.filter(p=>p.agentId==='peer')).toHaveLength(1);
    } finally { db.close(); }
  } finally { t.abort.abort(); await t.run; }
});

it('releases only the blocking dead-owner claim and verifies that the actual waiter acquires its path', async () => {
  const args=[resolve('tests/fixtures/doctor-waiter.mjs')];
  const t=trackedRun({owner:{args},waiter:{args}});
  try {
    await t.waitFor('waiter blocked');
    let plan;
    for (let attempt=0;attempt<5;attempt++) {
      plan=await doctorCli(t.repoRoot,'--dry-run');
      if (plan.releasedClaimPaths.length) break;
    }
    expect(plan.releasedClaimPaths).toEqual(['shared']);
    const fixed=await doctorCli(t.repoRoot,'--yes');
    expect(fixed.notes.join(' ')).toContain('waiter acquired shared/file.ts');
    const result=await t.run;
    expect(result.board.claims.some(c=>c.path==='unrelated' && c.agentId==='owner')).toBe(true);
    expect(result.agents.find(a=>a.agentName==='waiter')?.exit.code).toBe(0);
  } finally { t.abort.abort(); await t.run; }
});

it('preserves manual claims and a live coordinator with no registered children', async () => {
  const {GitWorktreeManager} = await import('../src/git/worktree.js');
  const repoRoot = createTempRepo();
  const dbPath = join(repoRoot,'.swarm','blackboard.db');
  const db = openBlackboardDb(dbPath);
  const board = new BlackboardService(db,'setup');
  const registry = new ProcessRegistry(db);
  const manager = new GitWorktreeManager({repoRoot});
  const doctor = new SwarmDoctor({repoRoot,dbPath});
  try {
    registry.startRun({repoRoot,runId:'setup',prompt:'setup'});
    board.claimFiles({agentId:'manual',paths:['notes.md']});
    await manager.withRunLock('setup', async () => {
      for (const dryRun of [true,false]) {
        const result = await doctor.fix({runId:'setup',dryRun});
        expect(result.markedCrashedRun).toBe(false);
        expect(result.releasedClaimPaths).toEqual([]);
      }
    });
    expect(registry.getRun('setup')?.terminationReason).toBe('running');
    expect((await doctor.fix({runId:'setup'})).releasedClaimPaths).toEqual([]);
    expect(board.readBoard().claims).toHaveLength(1);
  } finally { db.close(); }
});
