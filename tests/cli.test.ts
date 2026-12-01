import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { BlackboardService } from '../src/db/blackboard.js';
import { providerEnv } from '../src/config/launch-policy.js';
import {
  clearDiscoveredModelsCache,
  detectInstalledClis,
  discoverAllInstalledModels,
  parseAgyModelsOutput,
  parseClaudeHelpModelAliases,
  parseCodexDebugModelsOutput,
} from '../src/config/models.js';
import { parseSwarmConfig, renderDefaultSwarmYaml } from '../src/config/schema.js';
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

function runInPty(
  cwd: string,
  cliArgs: string[],
  steps: Array<{ waitFor: string; send: string }>,
  env?: NodeJS.ProcessEnv,
) {
  const script = `
import json, os, pty, select, sys, time
steps = json.loads(sys.argv[1])
cmd = sys.argv[2:]
pid, fd = pty.fork()
if pid == 0:
    os.execv(cmd[0], cmd)
idx = 0
cursor = 0
transcript = b''
deadline = time.monotonic() + 12
try:
    while time.monotonic() < deadline:
        if not select.select([fd], [], [], 0.1)[0]:
            continue
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            break
        if not chunk:
            break
        transcript += chunk
        while idx < len(steps):
            marker = steps[idx]['waitFor'].encode('utf-8')
            pos = transcript.find(marker, cursor)
            if pos == -1:
                break
            cursor = pos + len(marker)
            os.write(fd, steps[idx]['send'].encode('utf-8'))
            idx += 1
    else:
        os.kill(pid, 15)
finally:
    sys.stdout.buffer.write(transcript)
    os.close(fd)
    _, status = os.waitpid(pid, 0)
sys.exit(os.waitstatus_to_exitcode(status))
`;
  const python3Bin =
    spawnSync('which', ['python3'], { encoding: 'utf8' }).stdout.trim() || 'python3';
  return spawnSync(
    python3Bin,
    ['-I', '-c', script, JSON.stringify(steps), process.execPath, cli, ...cliArgs],
    { cwd, encoding: 'utf8', env: env ?? process.env, timeout: 14000 },
  );
}

it('supports swarm init --default-agent and non-TTY default', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'swarm-init-'));
  dirs.push(cwd);

  const invalid = run(cwd, ['init', '--default-agent', 'unknown']);
  expect(invalid.status).toBe(1);
  expect(invalid.stderr).toContain('Invalid --default-agent');
  expect(existsSync(join(cwd, 'swarm.yaml'))).toBe(false);

  const nonTtyDefault = run(cwd, ['init']);
  expect(nonTtyDefault.status, nonTtyDefault.stderr).toBe(0);
  expect(nonTtyDefault.stdout).toContain('default_agent: claude');
  expect(parseSwarmConfig(readFileSync(join(cwd, 'swarm.yaml'), 'utf8')).default_agent).toBe('claude');

  const noForce = run(cwd, ['init', '--default-agent', 'codex']);
  expect(noForce.status).toBe(1);
  expect(noForce.stderr).toContain('already exists');

  const codex = run(cwd, ['init', '--force', '--default-agent', 'codex']);
  expect(codex.status, codex.stderr).toBe(0);
  expect(codex.stdout).toContain('default_agent: codex');
  expect(parseSwarmConfig(readFileSync(join(cwd, 'swarm.yaml'), 'utf8')).default_agent).toBe('codex');

  const gemini = run(cwd, ['init', '--force', '--default-agent', 'gemini']);
  expect(gemini.status, gemini.stderr).toBe(0);
  expect(gemini.stdout).toContain('default_agent: gemini');
  expect(parseSwarmConfig(readFileSync(join(cwd, 'swarm.yaml'), 'utf8')).default_agent).toBe('gemini');
});

function makeMockCliBinDir(): string {
  const binDir = mkdtempSync(join(tmpdir(), 'swarm-mock-clis-'));
  dirs.push(binDir);

  const codexScript = `#!/bin/sh
if [ "$1" = "debug" ] && [ "$2" = "models" ]; then
  printf '%s\\n' 'WARNING: test warning'
  printf '%s\\n' '{"models":[{"slug":"gpt-6.2-sol","display_name":"GPT-6.2-Sol","description":"Fast coding model","visibility":"list","priority":1},{"slug":"gpt-6.2-astra","display_name":"GPT-6.2-Astra","description":"Deep coding model","visibility":"list","priority":2},{"slug":"gpt-reserve","display_name":"Hidden","description":"Hidden","visibility":"hide","priority":3}]}'
  exit 0
fi
exit 1
`;
  const agyScript = `#!/bin/sh
if [ "$1" = "models" ]; then
  printf '\\033[36m⠋ Fetching available models...\\r\\033[0mgemini-4-neon-high             Gemini 4 Neon (High)\\n'
  printf '%s\\n' 'claude-opus-5-5-high           Claude Opus 5.5 (High)'
  exit 0
fi
exit 1
`;
  const claudeScript = `#!/bin/sh
if [ "$1" = "--help" ]; then
  printf '%s\\n' 'Options:'
  printf '%s\\n' '  --model <model>                       Model for the current session. Provide'
  printf '%s\\n' "                                        an alias for the latest model (e.g."
  printf '%s\\n' "                                        'fable', 'opus', or 'sonnet') or a"
  printf '%s\\n' "                                        model's full name."
  printf '%s\\n' '  -v, --version                         Output the version number'
  exit 0
fi
exit 1
`;

  for (const [name, content] of [
    ['codex', codexScript],
    ['agy', agyScript],
    ['claude', claudeScript],
  ]) {
    const file = join(binDir, name);
    writeFileSync(file, content, 'utf8');
    chmodSync(file, 0o755);
  }
  return binDir;
}

it('parses live model catalogs from codex debug models, agy models, and claude --help', () => {
  const codexParsed = parseCodexDebugModelsOutput(
    `WARNING: stale alias\n${JSON.stringify({
      models: [
        { slug: 'gpt-6.2-astra', display_name: 'GPT-6.2-Astra', description: 'Deep', visibility: 'list', priority: 2 },
        { slug: 'gpt-reserve', display_name: 'Hidden', description: 'Hidden', visibility: 'hide', priority: 0 },
        { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', description: 'Fast', visibility: 'list', priority: 1 },
      ],
    })}`,
  );
  expect(codexParsed.map((m) => m.id)).toEqual(['gpt-6.2-sol', 'gpt-6.2-astra']);

  const agyParsed = parseAgyModelsOutput(
    '\r\x1b[36m⠋ Fetching available models...\r\x1b[0mgemini-4-neon-high             Gemini 4 Neon (High)\nclaude-opus-5-5-high           Claude Opus 5.5 (High)\n',
  );
  expect(agyParsed).toEqual([
    { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', description: 'gemini-4-neon-high' },
    { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)', description: 'claude-opus-5-5-high' },
  ]);

  const agyTabParsed = parseAgyModelsOutput(
    'gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\n',
  );
  expect(agyTabParsed).toEqual([
    { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', description: 'gemini-4-neon-high' },
    { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)', description: 'gemini-4-hydrogen-high' },
  ]);

  const claudeParsed = parseClaudeHelpModelAliases(`
  --model <model>                       Model for the current session. Provide
                                        an alias for the latest model (e.g.
                                        'fable', 'opus', or 'sonnet') or a
                                        model's full name.
  -n, --name <name>                     Display name
`);
  expect(claudeParsed.map((m) => m.id)).toEqual(['fable', 'opus', 'sonnet']);
});

it('detects installed CLIs on PATH and aggregates unified model-first discovery', async () => {
  const binDir = makeMockCliBinDir();
  const env = { PATH: binDir };
  clearDiscoveredModelsCache();
  expect(detectInstalledClis({ env })).toEqual(['claude', 'codex', 'agy']);

  const unified = await discoverAllInstalledModels({ env });
  expect(unified.installedClis).toEqual(['claude', 'codex', 'agy']);
  expect(unified.choices.some((c) => c.cli === 'agy' && c.id === 'gemini-4-neon-high')).toBe(true);
  expect(unified.choices.some((c) => c.cli === 'codex' && c.id === 'gpt-6.2-sol')).toBe(true);
  expect(unified.choices.some((c) => c.cli === 'claude' && c.id === 'fable')).toBe(true);
  expect(unified.choices.filter((c) => c.id === null).map((c) => c.cli)).toEqual([
    'claude',
    'codex',
    'agy',
  ]);
});

it('prompts once with a model-first list in interactive swarm init PTY', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'swarm-init-pty-'));
  dirs.push(cwd);
  const binDir = makeMockCliBinDir();
  const env = { ...process.env, PATH: binDir };

  const agyPick = runInPty(
    cwd,
    ['init'],
    [
      { waitFor: 'Model [1-', send: 'invalid model name\n' },
      { waitFor: 'Invalid model name', send: 'gemini-4-neon-high\n' },
    ],
    env,
  );
  expect(agyPick.status, agyPick.stdout + agyPick.stderr).toBe(0);
  expect(agyPick.stdout).toContain('Select default model (CLI harness in brackets):');
  expect(agyPick.stdout).toContain('Gemini 4 Neon (High) (gemini-4-neon-high) [agy]');
  expect(agyPick.stdout).toContain('model: gemini-4-neon-high via agy, default_agent: agy');
  const agyCfg = parseSwarmConfig(readFileSync(join(cwd, 'swarm.yaml'), 'utf8'));
  expect(agyCfg.default_agent).toBe('agy');
  expect(agyCfg.agents.auditor?.cli).toBe('agy');
  expect(agyCfg.agents.auditor?.model).toBe('gemini-4-neon-high');

  const enterFirst = runInPty(
    cwd,
    ['init', '--force'],
    [{ waitFor: 'Model [1-', send: '\n' }],
    env,
  );
  expect(enterFirst.status, enterFirst.stdout + enterFirst.stderr).toBe(0);
  expect(enterFirst.stdout).toContain('model: fable via claude, default_agent: claude');
  const firstCfg = parseSwarmConfig(readFileSync(join(cwd, 'swarm.yaml'), 'utf8'));
  expect(firstCfg.default_agent).toBe('claude');
  expect(firstCfg.agents.architect?.model).toBe('fable');
  // Since agy is installed and gemini is not, starter auditor wires to agy.
  expect(firstCfg.agents.auditor?.cli).toBe('agy');

  const cliDefaultPick = runInPty(
    cwd,
    ['init', '--force'],
    [{ waitFor: 'Model [1-', send: 'codex:default\n' }],
    env,
  );
  expect(cliDefaultPick.status, cliDefaultPick.stdout + cliDefaultPick.stderr).toBe(0);
  expect(cliDefaultPick.stdout).toContain('model: CLI default via codex, default_agent: codex');
  const codexDefaultCfg = parseSwarmConfig(readFileSync(join(cwd, 'swarm.yaml'), 'utf8'));
  expect(codexDefaultCfg.default_agent).toBe('codex');
  expect(codexDefaultCfg.agents.builder?.model).toBeUndefined();
}, 15000);

it('prompts once with a model-first list on first interactive swarm --plain run', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'swarm-auto-init-'));
  dirs.push(cwd);
  const binDir = makeMockCliBinDir();
  const env = { ...process.env, PATH: binDir };

  const result = runInPty(
    cwd,
    ['--plain'],
    [
      { waitFor: 'Model [1-', send: 'gpt-6.2-sol\n' },
      { waitFor: 'swarm> ', send: '/exit\n' },
    ],
    env,
  );
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain('model: gpt-6.2-sol via codex, default_agent: codex');
  const cfg = parseSwarmConfig(readFileSync(join(cwd, 'swarm.yaml'), 'utf8'));
  expect(cfg.default_agent).toBe('codex');
  expect(cfg.agents.builder?.model).toBe('gpt-6.2-sol');
}, 15000);

it('forwards configured and overridden models without requiring swarm trust and supports model-first swarm model', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'swarm-model-cmd-'));
  dirs.push(cwd);
  const binDir = makeMockCliBinDir();
  const env = {
    ...process.env,
    PATH: binDir,
    XDG_CONFIG_HOME: join(cwd, '..', 'swarm-trust-' + cwd.split('/').pop()),
  };

  const initRes = run(cwd, ['init', '--default-agent', 'claude', '--model', 'opus']);
  expect(initRes.status, initRes.stderr).toBe(0);
  expect(initRes.stdout).toContain('model: opus via claude, default_agent: claude');
  expect(parseSwarmConfig(readFileSync(join(cwd, 'swarm.yaml'), 'utf8')).agents.architect?.model).toBe('opus');

  const drySolo = run(cwd, ['run', 'Explain', '--dry-run', '--json']);
  expect(drySolo.status, drySolo.stderr).toBe(0);
  const dryPlan = JSON.parse(drySolo.stdout);
  expect(dryPlan.model).toBe('opus');
  expect(dryPlan.args).toContain('--model');
  expect(dryPlan.args).toContain('opus');

  const dryOverride = run(cwd, ['run', 'Explain', '--model', 'sonnet', '--dry-run', '--json']);
  expect(dryOverride.status, dryOverride.stderr).toBe(0);
  expect(JSON.parse(dryOverride.stdout).args).toContain('sonnet');

  const listedRes = spawnSync(process.execPath, [cli, 'model', '--json'], { cwd, encoding: 'utf8', env });
  expect(listedRes.status, listedRes.stderr).toBe(0);
  const listed = JSON.parse(listedRes.stdout);
  expect(listed.defaultAgent).toBe('claude');
  expect(listed.installedClis).toEqual(['claude', 'codex', 'agy']);
  expect(listed.availableModels.some((m: { cli: string; id: string | null }) => m.cli === 'agy' && m.id === 'gemini-4-neon-high')).toBe(true);
  const architectInfo = listed.agents.find((a: { agentName: string }) => a.agentName === 'architect');
  const builderInfo = listed.agents.find((a: { agentName: string }) => a.agentName === 'builder');
  expect(architectInfo.model).toBe('opus');
  expect(architectInfo.availableModels.map((m: { id: string }) => m.id)).toEqual(['fable', 'opus', 'sonnet']);
  expect(builderInfo.availableModels.map((m: { id: string }) => m.id)).toEqual(['gpt-6.2-sol', 'gpt-6.2-astra']);

  const modelFirstAgy = run(cwd, ['model', 'agy:gemini-4-neon-high']);
  expect(modelFirstAgy.status, modelFirstAgy.stderr).toBe(0);
  const afterAgy = parseSwarmConfig(readFileSync(join(cwd, 'swarm.yaml'), 'utf8'));
  expect(afterAgy.default_agent).toBe('auditor');
  expect(afterAgy.agents.auditor?.cli).toBe('agy');
  expect(afterAgy.agents.auditor?.model).toBe('gemini-4-neon-high');

  const setBuilder = run(cwd, ['model', 'builder', 'gpt-6.2-sol']);
  expect(setBuilder.status, setBuilder.stderr).toBe(0);
  expect(parseSwarmConfig(readFileSync(join(cwd, 'swarm.yaml'), 'utf8')).agents.builder?.model).toBe('gpt-6.2-sol');

  const clearBuilder = run(cwd, ['model', 'builder', 'default']);
  expect(clearBuilder.status, clearBuilder.stderr).toBe(0);
  expect(parseSwarmConfig(readFileSync(join(cwd, 'swarm.yaml'), 'utf8')).agents.builder?.model).toBeUndefined();

  const switchDefault = run(cwd, ['model', '--default-agent', 'codex']);
  expect(switchDefault.status, switchDefault.stderr).toBe(0);
  expect(parseSwarmConfig(readFileSync(join(cwd, 'swarm.yaml'), 'utf8')).default_agent).toBe('builder');
});

it('omits uninstalled CLIs from renderDefaultSwarmYaml and wires agy when gemini is absent', () => {
  const withoutGeminiOrAgy = parseSwarmConfig(
    renderDefaultSwarmYaml('claude', { installedClis: ['claude', 'codex'] }),
  );
  expect(Object.keys(withoutGeminiOrAgy.agents)).toEqual(['architect', 'builder']);
  expect(withoutGeminiOrAgy.agents.auditor).toBeUndefined();

  const withAgyOnly = parseSwarmConfig(
    renderDefaultSwarmYaml('claude', { installedClis: ['claude', 'codex', 'agy'] }),
  );
  expect(Object.keys(withAgyOnly.agents)).toEqual(['architect', 'builder', 'auditor']);
  expect(withAgyOnly.agents.auditor?.cli).toBe('agy');
});
