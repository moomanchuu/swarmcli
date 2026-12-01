import { symlinkSync, writeFileSync, chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AcpDriver,
  PtyDriver,
  buildAgentPrompt,
  createAgentDriver,
  detectPermissionPrompt,
  prepareMcpInjection,
  resolveDriverKind,
  resolveMcpBinPath,
  stripAnsi,
  type AgentEvent,
  type AgentLaunchSpec,
  type AgentSession,
} from '../src/drivers/index.js';
import { extractPermissionToolInfo, isReadOnlyPermissionEligible } from '../src/drivers/acp-driver.js';
import { soloArgs } from '../src/runner/solo.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_ACP_AGENT = resolve(__dirname, 'fixtures/mock-acp-agent.mjs');
const MOCK_PTY_AGENT = resolve(__dirname, 'fixtures/mock-pty-agent.mjs');

const tempDirs: string[] = [];
const activeSessions: AgentSession[] = [];

function createTestWorkspace(): { repoRoot: string; worktreePath: string; dbPath: string } {
  const base = mkdtempSync(join(tmpdir(), 'swarmcli-drivers-test-'));
  tempDirs.push(base);
  const repoRoot = join(base, 'repo');
  const worktreePath = join(base, 'worktree');
  const dbPath = join(repoRoot, '.swarm', 'blackboard.db');
  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(worktreePath, { recursive: true });
  return { repoRoot, worktreePath, dbPath };
}

function makeBaseSpec(overrides: Partial<AgentLaunchSpec> = {}): AgentLaunchSpec {
  const { repoRoot, worktreePath, dbPath } = createTestWorkspace();
  return {
    agentName: 'builder',
    cli: 'claude',
    role: 'Implement unit-tested features in claimed files.',
    permissions: 'read-write',
    worktreePath,
    repoRoot,
    prompt: 'Implement the greeting helper.',
    dbPath,
    runId: 'run-123',
    ...overrides,
  };
}

function waitForEvent<T extends AgentEvent['type']>(
  events: AgentEvent[],
  session: AgentSession,
  predicate: (event: AgentEvent) => event is Extract<AgentEvent, { type: T }>,
  timeoutMs = 5000,
): Promise<Extract<AgentEvent, { type: T }>> {
  const existing = events.find(predicate);
  if (existing) {
    return Promise.resolve(existing);
  }

  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      unsubscribe();
      rejectPromise(new Error(`Timed out waiting for event; received: ${JSON.stringify(events)}`));
    }, timeoutMs);

    const unsubscribe = session.onEvent((event) => {
      if (predicate(event)) {
        clearTimeout(timer);
        unsubscribe();
        resolvePromise(event);
      }
    });
  });
}

afterEach(async () => {
  while (activeSessions.length > 0) {
    const session = activeSessions.pop()!;
    await session.stop().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('MCP injection and driver utilities', () => {
  it('resolves default dist/mcp/bin.js relative to package root', () => {
    const resolved = resolveMcpBinPath();
    expect(resolved.endsWith(join('dist', 'mcp', 'bin.js'))).toBe(true);
    expect(resolveMcpBinPath('./custom/bin.js')).toBe(resolve('./custom/bin.js'));
  });

  it('writes MCP config outside the worktree under .swarm/mcp-configs and builds claude args', () => {
    const spec = makeBaseSpec({
      cli: '/usr/local/bin/claude',
      permissions: 'read-only',
      extraArgs: ['--verbose'],
    });
    const prepared = prepareMcpInjection(spec);

    expect(prepared.configPath).toBe(
      join(spec.repoRoot, '.swarm', 'mcp-configs', 'run-123', 'builder.json'),
    );
    expect(existsSync(prepared.configPath)).toBe(true);
    // Worktree remains completely clean.
    expect(readdirSync(spec.worktreePath)).toEqual([]);

    const configJson = JSON.parse(readFileSync(prepared.configPath, 'utf8'));
    expect(configJson).toEqual({
      mcpServers: {
        'swarm-blackboard': {
          command: process.execPath,
          args: [
            resolveMcpBinPath(),
            '--db',
            spec.dbPath,
            '--agent',
            'builder',
            '--run',
            'run-123',
          ],
          env: {
            SWARM_DB_PATH: spec.dbPath,
            SWARM_AGENT_ID: 'builder',
            SWARM_RUN_ID: 'run-123',
          },
        },
      },
    });

    expect(prepared.args).toEqual([
      '--mcp-config',
      prepared.configPath,
      '--strict-mcp-config',
      '--append-system-prompt',
      prepared.rolePreamble,
      '--permission-mode',
      'plan',
      '--verbose',
      '--',
      spec.prompt,
    ]);
    expect(prepared.env.SWARM_DB_PATH).toBe(spec.dbPath);
    expect(prepared.env.SWARM_AGENT_ID).toBe('builder');
    expect(prepared.env.SWARM_RUN_ID).toBe('run-123');
    expect(prepared.env.SWARM_MCP_CONFIG_PATH).toBe(prepared.configPath);
    expect(prepared.env.SWARM_PERMISSIONS).toBe('read-only');
    expect(prepared.env.SWARM_WORKTREE_PATH).toBe(spec.worktreePath);
    expect(prepared.env.SWARM_PROMPT).toBe(buildAgentPrompt(spec));
    expect(prepared.env.SWARM_WORKER_AGENT).toBe('builder');
    expect(prepared.env.SWARM_NESTING_DEPTH).toBe('1');
  });

  it('builds provider arguments and rejects unsupported transports', () => {
    const codexSpec = makeBaseSpec({
      cli: 'codex',
      permissions: 'read-write',
      extraArgs: ['--full-auto'],
    });
    const codexPrepared = prepareMcpInjection(codexSpec);
    expect(codexPrepared.args).toEqual([
      'exec',
      '-C',
      codexSpec.worktreePath,
      '-s',
      'workspace-write',
      '-c',
      `mcp_servers.swarm-blackboard.command=${JSON.stringify(process.execPath)}`,
      '-c',
      `mcp_servers.swarm-blackboard.args=${JSON.stringify(codexPrepared.mcpServerEntry.args)}`,
      '--full-auto',
      codexPrepared.fullPrompt,
    ]);

    const geminiAcpSpec = makeBaseSpec({
      cli: 'gemini',
      driverMode: 'acp',
      extraArgs: ['--model', 'gemini-2.5-pro'],
    });
    const geminiAcpPrepared = prepareMcpInjection(geminiAcpSpec);
    expect(geminiAcpPrepared.args).toEqual([
      '--experimental-acp',
      '--model',
      'gemini-2.5-pro',
    ]);

    const geminiPtySpec = makeBaseSpec({
      cli: 'gemini',
      driverMode: 'pty',
    });
    expect(() => prepareMcpInjection(geminiPtySpec)).toThrow(/Unsupported/);

    const agyAcpSpec = makeBaseSpec({
      cli: 'agy',
      permissions: 'read-only',
      driverMode: 'acp',
      model: 'gemini-4-neon-high',
    });
    const agyAcpPrepared = prepareMcpInjection(agyAcpSpec);
    expect(agyAcpPrepared.args).toEqual([
      'acp',
      '--mode',
      'plan',
      '--model',
      'gemini-4-neon-high',
    ]);
    expect(
      soloArgs(
        {
          name: 'auditor',
          cli: 'agy',
          model: 'gemini-4-neon-high',
          role: 'Audit',
          permissions: 'read-only',
          driver: 'auto',
          timeout_ms: 60000,
          args: [],
        },
        'Review this',
        '',
      ),
    ).toEqual([
      '--model',
      'gemini-4-neon-high',
      '--mode',
      'plan',
      '-p',
      expect.stringContaining('User: Review this'),
    ]);

    const nodeSpec = makeBaseSpec({
      cli: process.execPath,
      extraArgs: [MOCK_PTY_AGENT],
    });
    const nodePrepared = prepareMcpInjection(nodeSpec);
    expect(nodePrepared.command).toBe(process.execPath);
    expect(nodePrepared.args).toEqual([MOCK_PTY_AGENT]);
    expect(nodePrepared.env.SWARM_PROMPT).toBe(nodePrepared.fullPrompt);
  });

  it('resolves driver kinds and detects/strips ANSI permission prompts', () => {
    expect(resolveDriverKind(makeBaseSpec({ cli: 'gemini' }))).toBe('acp');
    expect(resolveDriverKind(makeBaseSpec({ cli: 'agy' }))).toBe('acp');
    expect(resolveDriverKind(makeBaseSpec({ cli: 'claude' }))).toBe('pty');
    expect(resolveDriverKind(makeBaseSpec({ cli: 'codex' }))).toBe('pty');
    expect(
      resolveDriverKind(makeBaseSpec({ cli: 'claude', driverMode: 'acp' })),
    ).toBe('acp');
    expect(
      resolveDriverKind(makeBaseSpec({ cli: 'gemini', driverMode: 'pty' })),
    ).toBe('pty');

    expect(createAgentDriver('acp')).toBeInstanceOf(AcpDriver);
    expect(createAgentDriver('pty')).toBeInstanceOf(PtyDriver);

    expect(stripAnsi('\x1b[33mAllow edit?\x1b[0m [y/N] ')).toBe('Allow edit? [y/N] ');
    expect(detectPermissionPrompt('\x1b[32mAllow edit to src/app.ts? [y/N] \x1b[0m')).toBe(
      'Allow edit to src/app.ts? [y/N]',
    );
    expect(detectPermissionPrompt('Do you want to proceed?')).toBe(
      'Do you want to proceed?',
    );
    expect(detectPermissionPrompt('Press y to confirm')).toBe('Press y to confirm');
    expect(detectPermissionPrompt('Approve plan? (y/n)')).toBe('Approve plan? (y/n)');
    expect(detectPermissionPrompt('Just printing build logs...')).toBeNull();
  });
});

describe('AcpDriver', () => {
  it('completes JSON-RPC handshake, injects mcpServers, handles tool_call/output/permission, and exits 0', async () => {
    const spec = makeBaseSpec({
      agentName: 'architect',
      cli: process.execPath,
      permissions: 'read-write',
      driverMode: 'acp',
      extraArgs: [MOCK_ACP_AGENT],
    });

    const driver = new AcpDriver();
    const session = await driver.launch(spec);
    activeSessions.push(session);

    const events: AgentEvent[] = [];
    session.onEvent((event) => {
      events.push(event);
    });

    const permEvent = await waitForEvent(
      events,
      session,
      (e): e is Extract<AgentEvent, { type: 'permission_prompt' }> =>
        e.type === 'permission_prompt',
    );
    expect(permEvent.requestId).toBe('perm-req-1');
    expect(permEvent.prompt).toContain('Allow edit to src/app.ts?');
    expect(permEvent.permissions).toBe('read-write');
    expect(permEvent.tool).toMatchObject({ title: 'Allow edit to src/app.ts?', toolCallId: 'tc-2' });
    expect(
      events.some(
        (e) => e.type === 'status' && e.status === 'waiting_permission',
      ),
    ).toBe(true);

    await session.respondPermission(permEvent.requestId, true);

    const exitResult = await session.waitForExit();
    expect(exitResult).toEqual({ code: 0, signal: null });

    const toolCallEvent = events.find(
      (e): e is Extract<AgentEvent, { type: 'tool_call' }> =>
        e.type === 'tool_call',
    );
    expect(toolCallEvent).toBeDefined();
    expect(toolCallEvent?.name).toBe('read_board');
    expect(toolCallEvent?.status).toBe('completed');
    expect(toolCallEvent?.toolCallId).toBe('tc-1');

    const assistantText = events
      .filter(
        (e): e is Extract<AgentEvent, { type: 'output' }> =>
          e.type === 'output' && e.stream === 'assistant',
      )
      .map((e) => e.text)
      .join('');

    expect(assistantText).toContain('MCP_SERVERS:');
    expect(assistantText).toContain('swarm-blackboard');
    expect(assistantText).toContain(spec.dbPath);
    expect(assistantText).toContain('PERM_OUTCOME:{"outcome":"selected","optionId":"allow_once"}');

    const exitEvent = events.find(
      (e): e is Extract<AgentEvent, { type: 'exit' }> => e.type === 'exit',
    );
    expect(exitEvent?.code).toBe(0);
    expect(session.status).toBe('completed');
  });

  it('sends cancelled outcome when respondPermission denies the request', async () => {
    const spec = makeBaseSpec({
      agentName: 'architect-deny',
      cli: process.execPath,
      driverMode: 'acp',
      extraArgs: [MOCK_ACP_AGENT],
    });

    const driver = new AcpDriver();
    const session = await driver.launch(spec);
    activeSessions.push(session);

    const events: AgentEvent[] = [];
    session.onEvent((event) => events.push(event));

    const permEvent = await waitForEvent(
      events,
      session,
      (e): e is Extract<AgentEvent, { type: 'permission_prompt' }> =>
        e.type === 'permission_prompt',
    );

    await session.respondPermission(permEvent.requestId, false);
    const exitResult = await session.waitForExit();
    expect(exitResult).toEqual({ code: 0, signal: null });

    const assistantText = events
      .filter(
        (e): e is Extract<AgentEvent, { type: 'output' }> =>
          e.type === 'output' && e.stream === 'assistant',
      )
      .map((e) => e.text)
      .join('');
    expect(assistantText).toContain('PERM_OUTCOME:{"outcome":"cancelled"}');
  });

  it('stops a waiting ACP session cleanly without leaving orphan processes', async () => {
    const spec = makeBaseSpec({
      agentName: 'architect-stop',
      cli: process.execPath,
      driverMode: 'acp',
      extraArgs: [MOCK_ACP_AGENT],
    });

    const driver = new AcpDriver();
    const session = await driver.launch(spec);
    activeSessions.push(session);

    const events: AgentEvent[] = [];
    session.onEvent((event) => events.push(event));

    await waitForEvent(
      events,
      session,
      (e): e is Extract<AgentEvent, { type: 'permission_prompt' }> =>
        e.type === 'permission_prompt',
    );

    await session.stop();
    const exitResult = await session.waitForExit();
    expect(session.status).toBe('killed');
    expect(exitResult.code === 0 || exitResult.signal !== null).toBe(true);
  });
});

describe('PtyDriver', () => {
  it('treats PTY prompts as output and accepts direct terminal input', async () => {
    const spec = makeBaseSpec({
      agentName: 'builder-pty',
      cli: process.execPath,
      driverMode: 'pty',
      extraArgs: [MOCK_PTY_AGENT],
    });

    const driver = new PtyDriver();
    const session = await driver.launch(spec);
    activeSessions.push(session);

    const events: AgentEvent[] = [];
    session.onEvent((event) => {
      events.push(event);
    });

    const permEvent = await waitForEvent(
      events,
      session,
      (e): e is Extract<AgentEvent, { type: 'output' }> =>
        e.type === 'output' && e.text.includes('[y/N]'),
    );
    expect(permEvent.text).toContain('Allow edit to src/app.ts? [y/N]');
    expect(
      events.some(
        (e) => e.type === 'status' && e.status === 'running',
      ),
    ).toBe(true);

    expect(events.some(e => e.type === 'permission_prompt')).toBe(false);
    await expect(session.respondPermission(undefined,true)).rejects.toThrow('direct terminal input');
    await session.sendInput('y\n');

    const exitResult = await session.waitForExit();
    expect(exitResult).toEqual({ code: 0, signal: null });
    expect(session.status).toBe('completed');

    const stdoutText = events
      .filter(
        (e): e is Extract<AgentEvent, { type: 'output' }> =>
          e.type === 'output' && e.stream === 'stdout',
      )
      .map((e) => e.text)
      .join('');

    expect(stdoutText).toContain('TTY=true');
    expect(stdoutText).toContain('APPROVED:y');

    const exitEvent = events.find(
      (e): e is Extract<AgentEvent, { type: 'exit' }> => e.type === 'exit',
    );
    expect(exitEvent?.code).toBe(0);
  });

  it('stops a waiting PTY session cleanly without leaving orphan processes', async () => {
    const spec = makeBaseSpec({
      agentName: 'builder-pty-stop',
      cli: process.execPath,
      driverMode: 'pty',
      extraArgs: [MOCK_PTY_AGENT],
    });

    const driver = new PtyDriver();
    const session = await driver.launch(spec);
    activeSessions.push(session);

    const events: AgentEvent[] = [];
    session.onEvent((event) => events.push(event));

    await waitForEvent(
      events,
      session,
      (e): e is Extract<AgentEvent, { type: 'output' }> =>
        e.type === 'output' && e.text.includes('[y/N]'),
    );

    await session.stop();
    const exitResult = await session.waitForExit();
    expect(session.status).toBe('killed');
    expect(exitResult.code === 0 || exitResult.signal !== null).toBe(true);
  });
});

it('denies unclassified read-only ACP permission requests without offering approval', async () => {
  const spec = makeBaseSpec({permissions:'read-only',singleTurn:true});
  spec.cli = join(spec.repoRoot,'gemini');
  writeFileSync(spec.cli, `#!${process.execPath}\nimport(${JSON.stringify(pathToFileURL(MOCK_ACP_AGENT).href)});`);
  chmodSync(spec.cli,0o755);
  const session = await new AcpDriver().launch(spec);
  activeSessions.push(session);
  const events: AgentEvent[] = [];
  session.onEvent(event => events.push(event));
  expect(await session.waitForExit()).toEqual({code:0,signal:null});
  expect(events.some(e => e.type === 'permission_prompt')).toBe(false);
  expect(events.some(e => e.type === 'output' && e.text.includes('"cancelled"'))).toBe(true);
});

it.each([
  ['--fail-prompt', 'fixture rejected task'],
  ['--linger', undefined],
])('interprets the ACP turn result and bounds worker shutdown for %s', async (flag, taskError) => {
  const spec = makeBaseSpec({
    cli:process.execPath,driverMode:'acp',singleTurn:true,
    extraArgs:[resolve(__dirname,'fixtures/phase2-reviewer.mjs'),flag!],
  });
  const session = await new AcpDriver().launch(spec);
  activeSessions.push(session);
  const result = await session.waitForExit();
  expect(result.taskError).toBe(taskError);
  if (!taskError) expect(result.code).toBe(0);
});

it('rejects access-changing read-only arguments and project symlinks in managed config paths', () => {
  const spec = makeBaseSpec({cli:'codex',permissions:'read-only',extraArgs:['-s','workspace-write']});
  expect(() => prepareMcpInjection(spec)).toThrow(/read-only launcher argument/);
  expect(existsSync(join(spec.repoRoot,'.swarm'))).toBe(false);
  spec.extraArgs = [];
  symlinkSync(spec.worktreePath,join(spec.repoRoot,'.swarm'));
  expect(() => prepareMcpInjection(spec)).toThrow(/symbolic link/);
  expect(readdirSync(spec.worktreePath)).toEqual([]);
});

it('plans interactive provider invocations only for an attached PTY', () => {
  for (const [cli, headless] of [['claude','--print'], ['codex','exec']]) {
    const spec = makeBaseSpec({cli,singleTurn:true,driverMode:'pty'});
    expect(prepareMcpInjection(spec).args).toContain(headless);
    expect(prepareMcpInjection({...spec,attached:true}).args).not.toContain(headless);
  }
});

describe('ACP permission classification', () => {
  it('forwards read-only requests only for read kinds without command or edit input', () => {
    expect(isReadOnlyPermissionEligible({toolCall:{kind:'read', rawInput:{path:'README.md'}}})).toBe(true);
    expect(isReadOnlyPermissionEligible({toolCall:{kind:'search', rawInput:{pattern:'TODO'}}})).toBe(true);
    // The declared kind is agent-controlled; command/edit fields reveal the real action.
    expect(isReadOnlyPermissionEligible({toolCall:{kind:'read', title:'Read README.md', rawInput:{command:'rm -rf src'}}})).toBe(false);
    expect(isReadOnlyPermissionEligible({toolCall:{kind:'read', rawInput:{nested:{new_string:'x'}}}})).toBe(false);
    expect(isReadOnlyPermissionEligible({toolCall:{kind:'think', content:[{edits:[1]}]}})).toBe(false);
    expect(isReadOnlyPermissionEligible({toolCall:{kind:'execute', rawInput:{}}})).toBe(false);
    expect(isReadOnlyPermissionEligible({toolCall:{title:'Read'}})).toBe(false);
    expect(isReadOnlyPermissionEligible({})).toBe(false);
  });

  it('extracts bounded structured tool details for operator display', () => {
    const info = extractPermissionToolInfo({
      prompt: 'Read README.md',
      toolCall: {
        kind: 'edit', title: 'Write src/a.ts', toolCallId: 'tc-9',
        rawInput: {path: 'src/a.ts', content: 'x'.repeat(2000)},
        locations: [{path: 'src/a.ts'}, 'src/b.ts', 42],
      },
    });
    expect(info).toMatchObject({kind: 'edit', title: 'Write src/a.ts', toolCallId: 'tc-9', locations: ['src/a.ts', 'src/b.ts']});
    expect(info.input!.length).toBeLessThan(600);
    expect(info.input).toContain('"path":"src/a.ts"');
    expect(extractPermissionToolInfo('nope')).toEqual({});
  });
});
