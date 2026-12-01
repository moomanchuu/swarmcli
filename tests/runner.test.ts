import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseSwarmConfig } from '../src/config/schema.js';
import type { AgentEvent } from '../src/drivers/types.js';
import { SwarmRunner } from '../src/runner/orchestrator.js';
import { openBlackboardDb } from '../src/db/client.js';
import { ProcessRegistry } from '../src/db/processes.js';

const tempDirs: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function createTempRepoWithWip(): string {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-runner-test-'));
  tempDirs.push(dir);

  git(dir, 'init');
  git(dir, 'config', 'user.name', 'Swarm Test');
  git(dir, 'config', 'user.email', 'swarm@example.com');

  writeFileSync(join(dir, 'README.md'), '# Initial Repo\n', 'utf8');
  git(dir, 'add', 'README.md');
  git(dir, 'commit', '-m', 'Initial commit');

  // Uncommitted tracked edit + untracked WIP file on active branch
  writeFileSync(join(dir, 'README.md'), '# Initial Repo\nWIP line\n', 'utf8');
  writeFileSync(join(dir, 'wip-notes.txt'), 'uncommitted wip\n', 'utf8');

  return dir;
}

function fixtureGemini(...modes: string[]): string {
  const directory = mkdtempSync(join(tmpdir(), 'reviewer-cli-'));
  tempDirs.push(directory);
  const file = join(directory, 'gemini');
  const fixture = pathToFileURL(resolve('tests/fixtures/phase2-reviewer.mjs')).href;
  writeFileSync(file, `#!${process.execPath}\nprocess.argv.push(...${JSON.stringify(modes)}); import(${JSON.stringify(fixture)});`);
  chmodSync(file, 0o755);
  return file;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('SwarmRunner', () => {
  it('plans a dry run without mutating git worktrees or MCP configs', () => {
    const repoRoot = createTempRepoWithWip();
    const config = parseSwarmConfig(`
version: 1
default_agent: architect
agents:
  architect:
    cli: claude
    role: "Plan changes"
    permissions: read-only
  auditor:
    cli: gemini
    role: "Review changes"
    permissions: read-only
`);

    const runner = new SwarmRunner({
      repoRoot,
      config,
      runId: 'dry-run-1',
    });

    const plan = runner.planRun({ prompt: 'Add health endpoint' });
    expect(plan.runId).toBe('dry-run-1');
    expect(plan.wipStrategy).toBe('copy_to_worktree');
    expect(plan.agents).toHaveLength(2);
    expect(plan.agents[0]).toMatchObject({
      agentName: 'architect',
      driverKind: 'pty',
      branch: 'swarm/dry-run-1/architect',
    });
    expect(plan.agents[1]).toMatchObject({
      agentName: 'auditor',
      driverKind: 'acp',
      branch: 'swarm/dry-run-1/auditor',
    });
    expect(existsSync(join(repoRoot, '.swarm', 'worktrees'))).toBe(false);
    expect(existsSync(join(repoRoot, '.swarm', 'mcp-configs'))).toBe(false);
  });

  it('hands a PTY builder’s exact patch to an ACP auditor over injected stdio MCP', async () => {
    const repoRoot = createTempRepoWithWip();
    const reviewer = fixtureGemini();
    const builderScriptPath = resolve('tests/fixtures/phase2-builder.mjs');

    const config = parseSwarmConfig(`
version: 1
default_agent: architect
agents:
  auditor:
    cli: ${JSON.stringify(reviewer)}
    role: "Inspect and plan"
    permissions: read-only
    driver: acp

  builder:
    cli: ${JSON.stringify(process.execPath)}
    role: "Implement feature"
    permissions: read-write
    driver: pty
    args:
      - ${JSON.stringify(builderScriptPath)}
git:
  base_branch: HEAD
  auto_cleanup_worktrees: true
  wip_strategy: copy_to_worktree
`);

    const runner = new SwarmRunner({
      repoRoot,
      config,
      runId: 'run-e2e-1',
    });

    const events: AgentEvent[] = [];
    const result = await runner.run({
      prompt: 'Build health endpoint',
      keepWorktrees: true,
      onEvent: (event, session) => {
        events.push(event);
        if (event.type === 'permission_prompt' && event.requestId !== undefined) {
          void session.respondPermission?.(event.requestId, true);
        }
      },
    });

    expect(result.worktreesCleaned).toBe(false);
    expect(result.agents).toHaveLength(2);

    const archResult = result.agents.find((a) => a.agentName === 'auditor')!;
    const builderResult = result.agents.find((a) => a.agentName === 'builder')!;

    expect(archResult.error).toBeUndefined();
    expect(archResult.exit.code).toBe(0);
    expect(archResult.worktree.wipApplied).toBe(true);
    expect(existsSync(join(archResult.worktree.path, 'wip-notes.txt'))).toBe(true);
    expect(existsSync(join(archResult.worktree.path, 'src', 'feature.ts'))).toBe(false);

    expect(builderResult.error).toBeUndefined();
    expect(builderResult.exit.code).toBe(0);
    expect(builderResult.output).toContain('BUILDER_DONE tty=true');
    expect(builderResult.diff.changedFiles).toContain('src/feature.ts');

    // Main repo stayed untouched (no src/feature.ts, still only original WIP)
    expect(existsSync(join(repoRoot, 'src', 'feature.ts'))).toBe(false);
    expect(readFileSync(join(repoRoot, 'README.md'), 'utf8')).toContain('WIP line');

    // Shared blackboard captured builder's claim & learning
    expect(result.board.claims.map((c) => c.path)).toEqual(['src/feature.ts']);
    expect(result.board.learnings).toHaveLength(1);
    expect(result.board.learnings[0]?.note).toContain('src/feature.ts');

    // Events streamed from both agents
    expect(result.board.reviews).toMatchObject([{status:'approved',feedback:'Inspected health patch',targetAgent:'auditor'}]);
    expect(events.some((e) => e.agentName === 'builder' && e.type === 'exit')).toBe(true);

    expect(builderResult.diff.changedFiles).toEqual(['src/feature.ts']);
    expect(builderResult.diff.patch).toContain('export const health');
    // Untouched read-only worktree (with copied WIP only) is cleaned up, while builder's unintegrated edits are preserved.
    const archRealPath = realpathSync(archResult.worktree.path);
    const builderRealPath = realpathSync(builderResult.worktree.path);
    const cleaned = await runner.cleanupRun({ deleteBranches: true });
    expect(cleaned.removedPaths).toEqual([archRealPath]);
    expect(cleaned.keptPaths).toEqual([builderRealPath]);
    expect(existsSync(archResult.worktree.path)).toBe(false);
    expect(existsSync(builderResult.worktree.path)).toBe(true);
  });
});

it('preserves both sides of a cancelled run and discovers its board from the retained worktree', async () => {
  const repoRoot = createTempRepoWithWip();
  const script = "require('fs').writeFileSync('agent-only.txt','recover me');console.log('READY');setInterval(()=>{},1000)";
  const config = parseSwarmConfig(JSON.stringify({
    version: 1, default_agent: 'builder',
    agents: {builder: {cli: process.execPath, role: 'Build', permissions:'read-write', driver:'pty', args:['-e',script]}},
  }));
  const dbPath = join(repoRoot,'.swarm','custom.db');
  const runner = new SwarmRunner({repoRoot, config, dbPath, runId:'cancelled'});
  const controller = new AbortController();
  const result = await runner.run({prompt:'work',signal:controller.signal,onEvent: event => {
    if (event.type === 'output' && event.text.includes('READY')) controller.abort();
  }});
  expect(result.worktreesCleaned).toBe(false);
  const agent = result.agents[0];
  expect(readFileSync(join(repoRoot,'wip-notes.txt'),'utf8')).toBe('uncommitted wip\n');
  expect(readFileSync(join(agent.worktree.path,'agent-only.txt'),'utf8')).toBe('recover me');
  expect(agent.diff.changedFiles).toEqual(['agent-only.txt']);
  expect(agent.diff.patch).toContain('+recover me');
  const snapshot = JSON.parse(execFileSync(process.execPath, [resolve('dist/cli.js'),'board','--json'],
    {cwd:agent.worktree.path,encoding:'utf8'}));
  expect(snapshot.runId).toBe('cancelled');
  expect(snapshot.dbPath).toBe(dbPath);
});

it('keeps a checkout when a read-only reviewer writes a file', async () => {
  const repoRoot = createTempRepoWithWip();
  const config = parseSwarmConfig(JSON.stringify({version: 1, agents: {
    auditor: {cli: fixtureGemini('--write'), role: 'Review', permissions: 'read-only'},
  }}));
  const runner = new SwarmRunner({repoRoot, config});
  const result = await runner.run({prompt: 'Review'});
  const [agent] = result.agents;
  expect(agent.error).toMatch(/read-only agent modified/i);
  expect(agent.diff.changedFiles).toEqual(['unexpected.txt']);
  expect(readFileSync(join(agent.worktree.path, 'unexpected.txt'), 'utf8')).toBe('edit');
  expect(result.worktreesCleaned).toBe(false);
});

it('checks every destination and provider before checkpointing the user’s WIP', async () => {
  const repoRoot = createTempRepoWithWip();
  const config = parseSwarmConfig(JSON.stringify({version: 1, git: {wip_strategy: 'auto_commit'}, agents: {
    builder: {cli: process.execPath, role: 'Build', permissions: 'read-write'},
    second: {cli: process.execPath, role: 'Build', permissions: 'read-write'},
  }}));
  const head = git(repoRoot, 'rev-parse', 'HEAD');
  git(repoRoot, 'branch', 'swarm/collision/second');
  const runner = new SwarmRunner({repoRoot, config, runId: 'collision'});
  await expect(runner.run({prompt:'work'})).rejects.toThrow(/already exists/);
  config.agents.second.cli = 'unavailable-swarm-agent';
  await expect(runner.run({prompt:'work'})).rejects.toThrow(/executable unavailable/i);
  config.agents.second.cli = 'claude';
  await expect(runner.run({prompt:'work', driverOverride:'acp'})).rejects.toThrow(/unsupported/i);
  config.agents['BUILDER!'] = config.agents.builder;
  expect(() => runner.planRun({prompt:'work'})).toThrow(/distinct/);
  expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(head);
  expect(git(repoRoot,'branch','--list','swarm/collision/builder')).toBe('');
  expect(existsSync(join(repoRoot, '.swarm'))).toBe(false);
});

it('rolls back unpublished worktrees and branches when a later setup step fails', async () => {
  const repoRoot = createTempRepoWithWip();
  const worker = {cli:process.execPath,role:'Build',permissions:'read-write'};
  const config = parseSwarmConfig(JSON.stringify({version:1,agents:{one:worker,two:worker}}));
  const runner = new SwarmRunner({repoRoot,config,runId:'partial'});
  const create = runner.worktreeManager.createWorktree.bind(runner.worktreeManager);
  vi.spyOn(runner.worktreeManager,'createWorktree').mockImplementation(input => {
    if (input.agentName === 'two') throw new Error('setup interrupted');
    return create(input);
  });
  await expect(runner.run({prompt:'work'})).rejects.toThrow('setup interrupted');
  expect(git(repoRoot,'for-each-ref','refs/heads/swarm','refs/swarm/baselines')).toBe('');
  expect(await runner.worktreeManager.listWorktrees()).toHaveLength(1);
  expect(readFileSync(join(repoRoot,'wip-notes.txt'),'utf8')).toBe('uncommitted wip\n');
});

it('times out a stalled PTY, terminates its subprocess and retains bounded diagnostics when diff collection fails', async () => {
  const repoRoot = createTempRepoWithWip();
  const script = `const {spawn} = require('node:child_process');
    const child = spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
    require('node:fs').writeFileSync('child.pid',String(child.pid));
    process.stdout.write('x'.repeat(80000) + 'END');
    setInterval(()=>{},1000);`;
  const config = parseSwarmConfig(JSON.stringify({version:1,agents:{worker:{
    cli:process.execPath,role:'work',permissions:'read-write',args:['-e',script],timeout_ms:3000, // headroom: the 80 KB write must finish before the stall under load
  }}}));
  const runner = new SwarmRunner({repoRoot,config});
  vi.spyOn(runner.worktreeManager,'getWorktreeDiff').mockRejectedValue(new Error('cannot read index'));
  const result = await runner.run({prompt:'work'});
  const [agent] = result.agents;
  expect(agent.output).toHaveLength(65536);
  expect(agent.output.endsWith('END')).toBe(true);
  expect(agent.error).toContain('timed out');
  expect(agent.error).toContain('cannot read index');
  const pid = Number(readFileSync(join(agent.worktree.path,'child.pid'),'utf8'));
  // A terminated child may briefly await reaping by the host's init.
  for (let i = 0; i < 30; i++) {
    try { process.kill(pid, 0); } catch { return; }
    const state = execFileSync('ps',['-o','stat=','-p',String(pid)],{encoding:'utf8'}).trim();
    if (state.startsWith('Z')) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('PTY subprocess is still running');
});

it.each([
  ['--skip-decision', 'pending'],
  ['--changes', 'changes_requested'],
])('retains the worker patch when a reviewer exits successfully with a %s decision', async (mode, status) => {
  const repoRoot = createTempRepoWithWip();
  const config = parseSwarmConfig(JSON.stringify({version:1,agents:{
    builder:{cli:process.execPath,role:'Build',permissions:'read-write',args:[resolve('tests/fixtures/phase2-builder.mjs')]},
    auditor:{cli:fixtureGemini(mode),role:'Review',permissions:'read-only'},
  }}));
  const result = await new SwarmRunner({repoRoot,config}).run({prompt:'work'});
  expect(result.board.reviews).toMatchObject([{status}]);
  const reviewer = result.agents.find(agent => agent.agentName === 'auditor')!;
  expect(reviewer.exit.code).toBe(0);
  expect(reviewer.error).toMatch(/review/i);
  expect(result.worktreesCleaned).toBe(false);
  expect(existsSync(result.agents[0].worktree.path)).toBe(true);
});

it('sends reviewer change requests back to the worker and re-reviews the revised patch', async () => {
  const repoRoot = createTempRepoWithWip();
  const config = parseSwarmConfig(JSON.stringify({version:1,
    triage:{max_review_rounds:2},
    agents:{
      builder:{cli:process.execPath,role:'Build',permissions:'read-write',args:[resolve('tests/fixtures/review-loop-builder.mjs')]},
      auditor:{cli:fixtureGemini('--changes-until-revised'),role:'Review',permissions:'read-only'},
    }}));
  const runner = new SwarmRunner({repoRoot,config,runId:'review-loop'});
  const result = await runner.run({prompt:'work',keepWorktrees:true});
  const builder = result.agents.find(agent => agent.agentName === 'builder')!;
  const auditor = result.agents.find(agent => agent.agentName === 'auditor')!;
  expect(builder.error).toBeUndefined();
  expect(builder.diff.patch).toContain('REVISED');
  expect(builder.checkpoints?.map(c => c.trigger)).toContain('review_changes_requested');
  expect(auditor.error).toBeUndefined();
  expect(result.board.reviews.map(r => r.status).sort()).toEqual(['approved','changes_requested']);
  // The final approval is pinned to the revised patch, so the run is mergeable.
  expect(result.unifiedDiff?.readyToMerge).toBe(true);

  const db = openBlackboardDb(runner.dbPath);
  try {
    const records = new ProcessRegistry(db).listAgentResults('review-loop');
    expect(records.map(r => [r.agentId, r.stage, r.exitCode])).toEqual([['auditor','review',0],['builder','work',0]]);
    expect(records.find(r => r.agentId === 'builder')?.patchSha256).toMatch(/^[0-9a-f]{64}$/);
  } finally { db.close(); }
});

it('escalates when the reviewer keeps requesting changes through max_review_rounds', async () => {
  const repoRoot = createTempRepoWithWip();
  const config = parseSwarmConfig(JSON.stringify({version:1,
    triage:{max_review_rounds:2},
    agents:{
      builder:{cli:process.execPath,role:'Build',permissions:'read-write',args:[resolve('tests/fixtures/review-loop-builder.mjs')]},
      auditor:{cli:fixtureGemini('--changes'),role:'Review',permissions:'read-only'},
    }}));
  const result = await new SwarmRunner({repoRoot,config,runId:'review-cap'}).run({prompt:'work'});
  const builder = result.agents.find(agent => agent.agentName === 'builder')!;
  expect(builder.error).toContain('escalated');
  expect(result.board.escalations.some(e => e.status === 'open')).toBe(true);
  expect(result.unifiedDiff?.readyToMerge).toBe(false);
});
