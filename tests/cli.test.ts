import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { BlackboardService } from '../src/db/blackboard.js';
import { providerEnv } from '../src/config/launch-policy.js';
import { openBlackboardDb } from '../src/db/client.js';

const cli = resolve('dist/cli.js');
const dirs: string[] = [];
function workspace() {
  const cwd = mkdtempSync(join(tmpdir(), 'swarm-cli-'));
  dirs.push(cwd);
  writeFileSync(join(cwd, 'echo.cjs'), 'console.log(JSON.stringify(process.argv.slice(2)))');
  writeFileSync(join(cwd, 'swarm.yaml'), JSON.stringify({version: 1, default_agent: 'chosen', agents: {
    chosen: {cli: process.execPath, args: ['echo.cjs', 'chosen'], role: 'Build', permissions:'read-write'},
    auditor: {cli: 'gemini', role: 'Audit'},
  }}));
  return cwd;
}
function run(cwd: string, args: string[], input?: string) {
  return spawnSync(process.execPath, [cli, ...args], {cwd, input, encoding: 'utf8', env:{...process.env,XDG_CONFIG_HOME:join(cwd,'..', 'swarm-trust-'+cwd.split('/').pop())}});
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, {recursive: true, force: true}); });

it('routes a base query and swarm run to one chosen agent in the current checkout', () => {
  const cwd = workspace();
  const untrusted = run(cwd, ['question']);
  expect(untrusted.status).toBe(1);
  expect(untrusted.stderr).toContain('swarm trust');
  dirs.push(join(cwd,'..','swarm-trust-'+cwd.split('/').pop()));
  expect(run(cwd,['trust']).status).toBe(0);
  for (const args of [['question'], ['run','question']]) {
    const result = run(cwd, args);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(['chosen', expect.stringContaining('User: question')]);
  }
  expect(existsSync(join(cwd,'.swarm'))).toBe(false);
});

it('uses the master prompt follow-up /swarm only on explicit request', () => {
  const cwd = workspace();
  const result = run(cwd, ['--dry-run','--json'], 'question\n/swarm\n/exit\n');
  expect(result.status).toBe(0);
  const [solo, swarm] = result.stdout.trim().split('\n{');
  expect(JSON.parse(solo).agent).toBe('chosen');
  expect(JSON.parse('{' + swarm)).toMatchObject({prompt:'question',agents:[{agentName:'chosen'},{agentName:'auditor'}]});
  expect(JSON.parse(run(cwd,['run','question','--swarm','--dry-run','--json']).stdout).agents).toHaveLength(2);
  expect(JSON.parse(run(cwd,['run','question','--agent','auditor','--dry-run','--json']).stdout).agent).toBe('auditor');
  expect(existsSync(join(cwd,'.swarm'))).toBe(false);
});

it('rejects malformed resets before touching either run, and recovers one claim by ID', () => {
  const cwd = workspace();
  const db = join(cwd,'board.db');
  const board = new BlackboardService(openBlackboardDb(db));
  try {
    const claim = board.claimFiles({paths:['a','b'],agentId:'builder'}).claimed[0];
    board.claimFiles({runId:'other',paths:['c'],agentId:'builder'});
    for (const args of [['--run'],['other'],['--rnu','other'],['--run='],['--run','--json'],['--force']]) {
      expect(run(cwd,['reset','--db',db,...args]).status).toBe(1);
    }
    expect(board.readBoard().claims).toHaveLength(2);
    expect(board.readBoard({runId:'other'}).claims).toHaveLength(1);
    expect(run(cwd,['recover',String(claim.id),'--db',db]).status).toBe(0);
    expect(board.readBoard().claims.map(c => c.path)).toEqual(['b']);
    expect(JSON.parse(run(cwd,['board','--json','--db',db]).stdout).dbPath).toBe(db);
  } finally {board.close();}
});

it('invalidates trusted custom arguments when project settings change', () => {
  const cwd = workspace();
  dirs.push(join(cwd,'..','swarm-trust-'+cwd.split('/').pop()));
  expect(run(cwd,['trust']).status).toBe(0);
  const path = join(cwd,'swarm.yaml');
  const config = JSON.parse(readFileSync(path,'utf8'));
  config.agents.chosen.args.push('changed');
  writeFileSync(path, JSON.stringify(config));
  expect(run(cwd,['question']).stderr).toContain('swarm trust');
});

it('only forwards credentials for the selected provider and removes project PATH entries', () => {
  const cwd = workspace();
  vi.stubEnv('OPENAI_API_KEY','example-openai');
  vi.stubEnv('ANTHROPIC_API_KEY','example-anthropic');
  vi.stubEnv('UNRELATED_TEST_SECRET','example');
  vi.stubEnv('PATH',cwd + ':.:/usr/bin');
  try {
    const env = providerEnv('codex',cwd);
    expect(env.OPENAI_API_KEY).toBe('example-openai');
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.UNRELATED_TEST_SECRET).toBeUndefined();
    expect(env.PATH).toBe('/usr/bin');
  } finally { vi.unstubAllEnvs(); }
});

it('forwards operator input to the chosen PTY through the master CLI', () => {
  const cwd = workspace();
  const config = {version:1,agents:{builder:{
    role:'Build',cli:process.execPath,permissions:'read-write',args:[resolve('tests/fixtures/mock-pty-agent.mjs')],
  }}};
  writeFileSync(join(cwd,'swarm.yaml'),JSON.stringify(config));
  const trustDir = join(cwd,'..','swarm-trust-'+cwd.split('/').pop());
  dirs.push(trustDir);
  execFileSync('git',['init','-q'],{cwd});
  execFileSync('git',['add','.'],{cwd});
  execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','init'],{cwd});
  expect(run(cwd,['trust']).status).toBe(0);
  const terminal = `
import os, pty, select, sys, time
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1],sys.argv[1:])
sent = False
transcript = b''
deadline = time.monotonic() + 6
try:
    while time.monotonic() < deadline:
        if not select.select([fd],[],[],0.1)[0]:
            continue
        try:
            chunk = os.read(fd,65536)
        except OSError:
            break
        if not chunk:
            break
        transcript += chunk
        if not sent and b'[y/N]' in transcript:
            os.write(fd, b'operator-input\\n')
            sent = True
    else:
        os.kill(pid,15)
finally:
    sys.stdout.buffer.write(transcript)
    os.close(fd)
    _, status = os.waitpid(pid,0)
sys.exit(os.waitstatus_to_exitcode(status))
`;
  const result = spawnSync('python3',['-I','-c',terminal,process.execPath,cli,'run','--agents','builder','--attach','builder','task'],{
    cwd,encoding:'utf8',env:{...process.env,XDG_CONFIG_HOME:trustDir},timeout:9000,
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain('APPROVED:operator-input');
}, 10000);
