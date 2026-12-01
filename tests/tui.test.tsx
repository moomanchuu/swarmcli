import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { afterEach, describe, expect, it } from 'vitest';
import { trustLaunchers } from '../src/config/launch-policy.js';
import { parseSwarmConfig } from '../src/config/schema.js';
import { BlackboardService } from '../src/db/blackboard.js';
import { openBlackboardDb } from '../src/db/client.js';
import { ProcessRegistry } from '../src/db/processes.js';
import { stripAnsi } from '../src/drivers/pty-driver.js';
import type { AgentSession } from '../src/drivers/types.js';
import {
  DiffPanel,
  MarkdownText,
  SwarmApp,
  TuiController,
  applyAutocomplete,
  computePromptLineWidth,
  getAtFileSuggestions,
  getSlashSuggestions,
  layoutPromptLines,
  listRepoFiles,
  mapToDashboardStatus,
  moveCursorVertical,
} from '../src/tui/index.js';
import { ApprovalInbox } from '../src/tui/components/ApprovalInbox.js';
import { PromptBar } from '../src/tui/components/PromptBar.js';
import { StatusHeader } from '../src/tui/components/StatusHeader.js';
import { sanitizeTerminalText } from '../src/tui/sanitize.js';

const tempDirs: string[] = [];

function createTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-tui-test-'));
  tempDirs.push(dir);
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Swarm Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'swarm@example.com'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), '# TUI Test\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function makeConfig() {
  return parseSwarmConfig(
    JSON.stringify({
      version: 1,
      default_agent: 'architect',
      triage: { mode: 'auto', max_review_rounds: 2 },
      agents: {
        architect: { cli: 'claude', role: 'Plan', permissions: 'read-only' },
        builder: { cli: 'codex', role: 'Build', permissions: 'read-write' },
        auditor: { cli: 'gemini', role: 'Audit', permissions: 'read-only' },
      },
    }),
  );
}

const originalXdg = process.env.XDG_CONFIG_HOME;

afterEach(() => {
  if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = originalXdg;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('TuiController', () => {
  it('maps agent statuses and processes permission inbox /approve & /deny', async () => {
    expect(mapToDashboardStatus('running', 'work')).toBe('working');
    expect(mapToDashboardStatus('running', 'review')).toBe('reviewing');
    expect(mapToDashboardStatus('waiting_permission', 'work')).toBe('blocked');
    expect(mapToDashboardStatus('killed', 'work')).toBe('stopped');

    const repoRoot = createTempRepo();
    const controller = new TuiController({
      repoRoot,
      config: makeConfig(),
      skipWatchdogTimer: true,
    });

    try {
      const decisions: Array<{ id: string | number | undefined; allow: boolean }> = [];
      const fakeSession = {
        agentName: 'builder',
        driverKind: 'acp',
        pid: 1234,
        status: 'waiting_permission',
        onEvent: () => () => {},
        sendInput: async () => {},
        respondPermission: async (requestId: string | number | undefined, allow: boolean) => {
          decisions.push({ id: requestId, allow });
        },
        waitForExit: async () => ({ code: 0, signal: null }),
        stop: async () => {},
      } as unknown as AgentSession;

      const ts = new Date().toISOString();
      controller.handleAgentEvent({
        type: 'status',
        agentName: 'builder',
        status: 'running',
        timestamp: ts,
      });
      expect(controller.getState().agents.find((a) => a.agentName === 'builder')?.status).toBe(
        'working',
      );

      controller.handleAgentEvent(
        {
          type: 'permission_prompt',
          agentName: 'builder',
          prompt: 'Write src/auth.ts?',
          requestId: 'req-42',
          timestamp: ts,
        },
        fakeSession,
      );

      expect(controller.getState().agents.find((a) => a.agentName === 'builder')?.status).toBe(
        'blocked',
      );
      expect(controller.getState().inbox).toHaveLength(1);

      await controller.submitInput('/approve');
      expect(decisions).toEqual([{ id: 'req-42', allow: true }]);
      expect(controller.getState().inbox).toHaveLength(0);
      expect(controller.getState().agents.find((a) => a.agentName === 'builder')?.status).toBe(
        'working',
      );
    } finally {
      controller.dispose();
    }
  });

  it('triggers live watchdog alerts on loop events and resolves escalations via /resolve', async () => {
    const repoRoot = createTempRepo();
    const dbPath = join(repoRoot, '.swarm', 'blackboard.db');
    const db = openBlackboardDb(dbPath);
    let escalationId = 0;

    try {
      const registry = new ProcessRegistry(db);
      registry.startRun({ runId: 'tui-run', prompt: 'Test', repoRoot });
      const bb = new BlackboardService(db, 'tui-run');
      escalationId = bb.escalateToUser({
        question: 'Use JWT or session cookies?',
        agentId: 'architect',
      }).id;
    } finally {
      db.close();
    }

    const controller = new TuiController({
      repoRoot,
      config: makeConfig(),
      dbPath,
      runId: 'tui-run',
      skipWatchdogTimer: true,
    });

    try {
      controller.refreshBoard();
      expect(controller.getState().inbox.some((i) => i.kind === 'escalation')).toBe(true);

      await controller.submitInput(`/resolve ${escalationId} Use JWT`);
      expect(controller.getState().inbox).toHaveLength(0);
      expect(controller.getState().board?.escalations[0]?.status).toBe('resolved');

      // Stream 3 identical tool calls to trigger live watchdog alert
      const ts = new Date().toISOString();
      for (let i = 0; i < 3; i += 1) {
        controller.handleAgentEvent({
          type: 'tool_call',
          agentName: 'builder',
          name: 'read_board',
          status: 'ok',
          input: {},
          timestamp: ts,
        });
      }
      expect(controller.getState().watchdogAlerts.some((a) => a.kind === 'tool_call_loop')).toBe(
        true,
      );

      await controller.submitInput('/doctor');
      expect(controller.getState().viewMode).toBe('doctor');
      expect(controller.getState().doctorReport).not.toBeNull();
    } finally {
      controller.dispose();
    }
  });
});

describe('Ink SwarmApp rendering', () => {
  it('renders header, agent status badges, watchdog alert, inbox, and prompt bar', async () => {
    const repoRoot = createTempRepo();
    const controller = new TuiController({
      repoRoot,
      config: makeConfig(),
      skipWatchdogTimer: true,
    });

    const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
    const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
    const chunks: string[] = [];
    stdout.on('data', (chunk: Buffer | string) => {
      chunks.push(chunk.toString());
    });

    // Populate representative state before mounting
    const ts = new Date().toISOString();
    controller.handleAgentEvent({
      type: 'status',
      agentName: 'architect',
      status: 'running',
      timestamp: ts,
    });
    controller.handleAgentEvent({
      type: 'status',
      agentName: 'auditor',
      status: 'running',
      timestamp: ts,
    });
    controller.handleAgentEvent({
      type: 'output',
      agentName: 'architect',
      stream: 'assistant',
      text: 'Planning interface boundaries...',
      timestamp: ts,
    });
    controller.enqueuePermission('builder', 'Edit src/app.ts?', 'p-1', async () => {});
    for (let i = 0; i < 3; i += 1) {
      controller.handleAgentEvent({
        type: 'tool_call',
        agentName: 'builder',
        name: 'read_board',
        status: 'ok',
        input: {},
        timestamp: ts,
      });
    }

    const instance = render(<SwarmApp controller={controller} disableInput />, {
      stdout,
      stdin,
      debug: true,
      exitOnCtrlC: false,
    });

    try {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
      const output = stripAnsi(chunks.join(''));
      expect(output).toContain('SWARM');
      expect(output).toContain('[Dashboard]');
      expect(output).toContain('[WORKING]');
      expect(output).toContain('[BLOCKED]');
      expect(output).toContain('[REVIEWING]');
      expect(output).toContain('WATCHDOG');
      expect(output).toContain('Approval Inbox');
      expect(output).toContain('Activity Stream');
      expect(output).toContain('swarm>');
    } finally {
      instance.unmount();
      controller.dispose();
    }
  });

  it('supports slash/file autocomplete, feed/clear/fold/diff state, and safe Markdown & DiffPanel rendering', async () => {
    const repoRoot = createTempRepo();
    writeFileSync(join(repoRoot, 'src-auth.ts'), 'export const auth = true;\n', 'utf8');
    const files = listRepoFiles(repoRoot);
    expect(files).toContain('src-auth.ts');

    const slashMatches = getSlashSuggestions('/sw');
    expect(slashMatches.map((s) => s.label)).toContain('/swarm <task>');
    expect(applyAutocomplete('/sw', slashMatches[0]!)).toBe('/swarm ');

    const atMatches = getAtFileSuggestions('/swarm inspect @src-', files);
    expect(atMatches).not.toBeNull();
    expect(atMatches!.suggestions[0]?.label).toBe('@src-auth.ts');
    expect(applyAutocomplete('/swarm inspect @src-', atMatches!.suggestions[0]!, atMatches!.tokenStart)).toBe(
      '/swarm inspect @src-auth.ts ',
    );

    const controller = new TuiController({
      repoRoot,
      config: makeConfig(),
      skipWatchdogTimer: true,
    });
    try {
      controller.toggleCollapseTools();
      expect(controller.getState().collapseTools).toBe(true);

      await controller.submitInput('/diff');
      expect(controller.getState().viewMode).toBe('diff');
      expect(controller.getState().diffSummary).not.toBeNull();

      await controller.submitInput('/clear');
      expect(controller.getState().feed).toHaveLength(1);
      expect(controller.getState().feed[0]).toMatchObject({
        kind: 'system',
        text: 'Activity stream cleared.',
      });
    } finally {
      controller.dispose();
    }

    const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
    const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
    const chunks: string[] = [];
    stdout.on('data', (chunk: Buffer | string) => chunks.push(chunk.toString()));

    const ctrl2 = new TuiController({ repoRoot, config: makeConfig(), skipWatchdogTimer: true });
    const instance = render(
      <>
        <StatusHeader state={{ ...ctrl2.getState(), viewMode: 'diff' }} />
        <MarkdownText text={'# Heading\n- bullet **bold**\n\x1b]52;c;evil\x07`code`'} />
        <DiffPanel
          summary={{
            runId: 'r1',
            repoRoot,
            agents: [],
            overlappingFiles: [],
            combinedStat: '',
            combinedPatch: 'diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-old\n+new',
            readyToMerge: true,
            blockReasons: [],
            warnings: [],
          }}
        />
        <PromptBar
          value="/d"
          busy={false}
          suggestions={getSlashSuggestions('/d')}
          selectedSuggestionIndex={0}
          viewMode="diff"
          collapseTools
        />
      </>,
      { stdout, stdin, debug: true, exitOnCtrlC: false },
    );

    try {
      await new Promise((r) => setTimeout(r, 50));
      const rendered = stripAnsi(chunks.join(''));
      expect(rendered).toContain('[Diff]');
      expect(rendered).toContain('Heading');
      expect(rendered).not.toContain(']52;');
      expect(rendered).toContain('READY TO MERGE');
      expect(rendered).toContain('/diff');
      expect(rendered).toContain('fold(on)');
    } finally {
      instance.unmount();
      ctrl2.dispose();
    }
  });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function fakeSession(agentName: string, decisions: Array<{ id: string | number | undefined; allow: boolean }>) {
  return {
    agentName,
    driverKind: 'acp',
    pid: 1234,
    status: 'waiting_permission',
    onEvent: () => () => {},
    sendInput: async () => {},
    respondPermission: async (requestId: string | number | undefined, allow: boolean) => {
      decisions.push({ id: requestId, allow });
    },
    waitForExit: async () => ({ code: 0, signal: null }),
    stop: async () => {},
  } as unknown as AgentSession;
}

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  }
}

function lastMessage(controller: TuiController): string {
  return controller.getState().messages.at(-1)?.text ?? '';
}

const OSC52 = '\x1b]52;c;ZXZpbA==\x07';
const OSC8 = '\x1b]8;;https://evil.example\x07click\x1b]8;;\x07';

describe('TUI hardening', () => {
  it('requires an explicit id when several permissions are pending and ignores stale ids', async () => {
    const controller = new TuiController({ repoRoot: createTempRepo(), config: makeConfig(), skipWatchdogTimer: true });
    try {
      const decisions: Array<{ id: string | number | undefined; allow: boolean }> = [];
      const ts = new Date().toISOString();
      controller.handleAgentEvent({ type: 'permission_prompt', agentName: 'builder', prompt: 'Write a', requestId: 'r1', timestamp: ts }, fakeSession('builder', decisions));
      controller.handleAgentEvent({ type: 'permission_prompt', agentName: 'auditor', prompt: 'Read b', requestId: 'r2', timestamp: ts }, fakeSession('auditor', decisions));
      const ids = controller.getState().inbox.map((item) => item.id);
      expect(ids).toEqual(['perm-1', 'perm-2']);

      await controller.submitInput('/approve');
      expect(decisions).toEqual([]);
      expect(lastMessage(controller)).toContain('specify one: perm-1, perm-2');

      await controller.submitInput('/deny perm-9');
      expect(decisions).toEqual([]);
      expect(lastMessage(controller)).toContain('No pending permission request "perm-9"');

      await controller.submitInput('/deny perm-2');
      expect(decisions).toEqual([{ id: 'r2', allow: false }]);
      await controller.submitInput('/approve');
      expect(decisions).toEqual([{ id: 'r2', allow: false }, { id: 'r1', allow: true }]);
      expect(controller.getState().inbox).toHaveLength(0);
    } finally {
      controller.dispose();
    }
  });

  it('keeps an agent blocked until all of its requests are resolved and clears requests on exit', async () => {
    const controller = new TuiController({ repoRoot: createTempRepo(), config: makeConfig(), skipWatchdogTimer: true });
    try {
      const decisions: Array<{ id: string | number | undefined; allow: boolean }> = [];
      const session = fakeSession('builder', decisions);
      const ts = new Date().toISOString();
      const pane = () => controller.getState().agents.find((a) => a.agentName === 'builder')!;
      controller.handleAgentEvent({ type: 'permission_prompt', agentName: 'builder', prompt: 'a', requestId: 'r1', timestamp: ts }, session);
      controller.handleAgentEvent({ type: 'permission_prompt', agentName: 'builder', prompt: 'b', requestId: 'r2', timestamp: ts }, session);
      await controller.submitInput('/approve perm-1');
      expect(pane().status).toBe('blocked');
      controller.handleAgentEvent({ type: 'permission_resolved', agentName: 'builder', requestId: 'r2', timestamp: ts });
      expect(controller.getState().inbox).toHaveLength(0);
      expect(pane().status).toBe('working');

      controller.handleAgentEvent({ type: 'permission_prompt', agentName: 'builder', prompt: 'c', requestId: 'r3', timestamp: ts }, session);
      controller.handleAgentEvent({ type: 'exit', agentName: 'builder', code: 1, signal: null, timestamp: ts });
      expect(controller.getState().inbox).toHaveLength(0);
    } finally {
      controller.dispose();
    }
  });

  it('shows structured tool details and strips terminal escapes from agent text', async () => {
    expect(sanitizeTerminalText(`a${OSC52}b\x1b[2J\x9b31m‮c\nd`)).toBe('ab31mc d');

    const controller = new TuiController({ repoRoot: createTempRepo(), config: makeConfig(), skipWatchdogTimer: true });
    const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
    const chunks: string[] = [];
    stdout.on('data', (chunk: Buffer | string) => chunks.push(chunk.toString()));
    try {
      controller.handleAgentEvent(
        {
          type: 'permission_prompt',
          agentName: 'auditor',
          prompt: `${OSC52}Read README.md`,
          requestId: 'r1',
          tool: { kind: 'read', title: OSC8, input: '{"command":"rm -rf src"}', locations: ['src/'] },
          permissions: 'read-write',
          timestamp: new Date().toISOString(),
        },
        fakeSession('auditor', []),
      );
      controller.handleAgentEvent({ type: 'output', agentName: 'auditor', stream: 'stdout', text: `${OSC52}hello\n`, timestamp: new Date().toISOString() });
      const [item] = controller.getState().inbox;
      expect(item).toMatchObject({ kind: 'permission', prompt: 'Read README.md', permissions: 'read-only' });
      expect(JSON.stringify(controller.getState())).not.toContain('\\u001b');

      const instance = render(<ApprovalInbox items={controller.getState().inbox} />, { stdout, debug: true });
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
      instance.unmount();
      const raw = chunks.join('');
      expect(raw).not.toContain(']52;');
      expect(raw).not.toContain(']8;;');
      const text = stripAnsi(raw);
      expect(text).toContain('(read-only) tool=read: click');
      expect(text).toContain('input: {"command":"rm -rf src"}');
      expect(text).toContain('agent says (untrusted): Read README.md');
    } finally {
      controller.dispose();
    }
  });

  it('counts ACP tool-call updates once and skips burn checks for read-only agents', () => {
    const controller = new TuiController({ repoRoot: createTempRepo(), config: makeConfig(), skipWatchdogTimer: true });
    try {
      const ts = new Date().toISOString();
      for (const status of ['pending', 'in_progress', 'in_progress', 'completed']) {
        controller.handleAgentEvent({ type: 'tool_call', agentName: 'builder', name: 'Edit file', status, toolCallId: 'tc-1', timestamp: ts });
      }
      const builder = controller.getState().agents.find((a) => a.agentName === 'builder')!;
      expect(builder.toolCallCount).toBe(1);
      expect(controller.getState().watchdogAlerts.some((a) => a.kind === 'tool_call_loop')).toBe(false);

      for (let i = 0; i < 20; i += 1) {
        controller.handleAgentEvent({ type: 'tool_call', agentName: 'auditor', name: `read ${i}`, status: 'completed', toolCallId: `t${i}`, timestamp: ts });
      }
      controller.handleAgentEvent({ type: 'output', agentName: 'auditor', stream: 'assistant', text: 'x'.repeat(40_000), timestamp: ts });
      expect(controller.getState().watchdogAlerts.some((a) => a.kind === 'high_burn_no_progress')).toBe(false);
    } finally {
      controller.dispose();
    }
  });

  it('turns slash-command typos and setup failures into messages', async () => {
    const repoRoot = createTempRepo();
    process.env.XDG_CONFIG_HOME = tempDir('swarm-xdg-');
    const config = parseSwarmConfig(JSON.stringify({
      version: 1, default_agent: 'builder', triage: { mode: 'manual' },
      agents: { builder: { cli: './missing-cli', role: 'Build', permissions: 'read-write' } },
    }));
    const controller = new TuiController({ repoRoot, config, skipWatchdogTimer: true });
    try {
      expect(await controller.submitInput('/aprove')).toBe('continue');
      expect(lastMessage(controller)).toContain('Unknown command /aprove');
      expect(controller.getState().runPhase).toBe('idle');

      // Untrusted custom launcher: checkLaunchTrust throws during setup.
      await expect(controller.submitInput('/swarm build it')).resolves.toBe('continue');
      expect(lastMessage(controller)).toContain('swarm trust');
      await expect(controller.submitInput('fix it solo')).resolves.toBe('continue');
      expect(lastMessage(controller)).toContain('swarm trust');
      expect(controller.getState().runPhase).toBe('idle');
    } finally {
      controller.dispose();
    }
  });

  it('gives each team run in a session a distinct id', async () => {
    const repoRoot = createTempRepo();
    process.env.XDG_CONFIG_HOME = tempDir('swarm-xdg-');
    const config = parseSwarmConfig(JSON.stringify({
      version: 1, default_agent: 'builder', triage: { mode: 'manual' },
      agents: { builder: { cli: './missing-cli', role: 'Build', permissions: 'read-write' } },
    }));
    trustLaunchers(repoRoot, config);
    const controller = new TuiController({ repoRoot, config, runId: 'my-run', skipWatchdogTimer: true });
    try {
      await controller.submitInput('/swarm first');
      expect(controller.getState().activeRunId).toBe('my-run');
      expect(lastMessage(controller)).toContain('Executable unavailable');
      await controller.submitInput('/swarm second');
      expect(controller.getState().activeRunId).toBe('my-run-2');
      expect(controller.getState().watchdogAlerts).toEqual([]);
    } finally {
      controller.dispose();
    }
  });

  it('skips unavailable agents during /swarm when at least one configured agent is installed', async () => {
    const repoRoot = createTempRepo();
    process.env.XDG_CONFIG_HOME = tempDir('swarm-xdg-');
    const config = parseSwarmConfig(JSON.stringify({
      version: 1,
      default_agent: 'builder',
      triage: { mode: 'manual' },
      agents: {
        builder: {
          cli: process.execPath,
          args: ['-e', 'console.log("builder-ok")'],
          role: 'Build',
          permissions: 'read-write',
        },
        auditor: {
          stage: 'review',
          cli: 'nonexistent-gemini-cli-xyz',
          role: 'Audit',
          permissions: 'read-only',
        },
      },
    }));
    trustLaunchers(repoRoot, config);
    const controller = new TuiController({ repoRoot, config, skipWatchdogTimer: true });
    try {
      await controller.submitInput('/swarm build feature');
      const warnMsgs = controller
        .getState()
        .feed.filter((item): item is Extract<typeof item, { kind: 'system' }> => item.kind === 'system' && item.level === 'warn');
      expect(warnMsgs.some((m) => m.text.includes('Skipping unavailable agent(s): auditor'))).toBe(true);
      const errMsgs = controller
        .getState()
        .feed.filter((item): item is Extract<typeof item, { kind: 'system' }> => item.kind === 'system' && item.level === 'error');
      expect(errMsgs.some((m) => m.text.includes('Executable unavailable'))).toBe(false);
      expect(controller.getState().agents.find((a) => a.agentName === 'builder')?.exitCode).toBe(0);
    } finally {
      controller.dispose();
    }
  });

  it('blocks new tasks during a solo run, captures sanitized stderr, and cancels the solo process', async () => {
    const repoRoot = createTempRepo();
    process.env.XDG_CONFIG_HOME = tempDir('swarm-xdg-');
    const pidFile = join(repoRoot, 'solo.pid');
    const script = join(repoRoot, 'solo-agent.mjs');
    writeFileSync(script, `#!${process.execPath}
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.stderr.write(${JSON.stringify(`${OSC52}warn line\n`)});
process.stdout.write('started\\n');
setInterval(() => {}, 1000);
`);
    chmodSync(script, 0o755);
    const config = parseSwarmConfig(JSON.stringify({
      version: 1, default_agent: 'solo', triage: { mode: 'manual' },
      agents: { solo: { cli: './solo-agent.mjs', role: 'Solo', permissions: 'read-write' } },
    }));
    trustLaunchers(repoRoot, config);
    const controller = new TuiController({ repoRoot, config, skipWatchdogTimer: true });
    const pane = () => controller.getState().agents.find((a) => a.agentName === 'solo')!;
    try {
      const running = controller.submitInput('do the thing');
      await waitFor(() => pane().outputLines.includes('started') && pane().outputLines.some((l) => l.includes('warn line')));
      expect(controller.getState().runPhase).toBe('solo');
      expect(pane().outputLines).toContain('[stderr] warn line');

      await controller.submitInput('another task');
      expect(lastMessage(controller)).toContain('solo run is already in progress');
      await controller.submitInput('/swarm team task');
      expect(lastMessage(controller)).toContain('already in progress');

      expect(controller.cancelActiveRun()).toBe(true);
      await running;
      expect(pane().status).toBe('stopped');
      expect(controller.getState().runPhase).toBe('idle');
      const pid = Number(readFileSync(pidFile, 'utf8'));
      await waitFor(() => {
        try { process.kill(pid, 0); return false; } catch { return true; }
      });
    } finally {
      controller.dispose();
      if (existsSync(pidFile)) {
        try { process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL'); } catch { /* gone */ }
      }
    }
  });

  it('pulls new escalations into the inbox on the periodic tick during a run', () => {
    const repoRoot = createTempRepo();
    const dbPath = join(repoRoot, '.swarm', 'blackboard.db');
    const db = openBlackboardDb(dbPath);
    try {
      new ProcessRegistry(db).startRun({ runId: 'tick-run', prompt: 'Test', repoRoot });
    } finally {
      db.close();
    }
    const controller = new TuiController({ repoRoot, config: makeConfig(), dbPath, runId: 'tick-run', skipWatchdogTimer: true });
    try {
      controller.tick();
      expect(controller.getState().inbox).toHaveLength(0);
      const writer = openBlackboardDb(dbPath);
      try {
        new BlackboardService(writer, 'tick-run').escalateToUser({ agentId: 'builder', question: `Pick ${OSC52}one` });
      } finally {
        writer.close();
      }
      controller.tick(); // idle: no refresh
      expect(controller.getState().inbox).toHaveLength(0);
      controller.getState().runPhase = 'swarm';
      controller.tick();
      expect(controller.getState().inbox).toMatchObject([{ kind: 'escalation', question: 'Pick one' }]);
    } finally {
      controller.dispose();
    }
  });
});

describe('Ink key bindings', () => {
  it('opens the inbox with Ctrl+A while Tab still cycles agents', async () => {
    const controller = new TuiController({ repoRoot: createTempRepo(), config: makeConfig(), skipWatchdogTimer: true });
    const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => stdin,
      ref: () => stdin,
      unref: () => stdin,
    }) as unknown as NodeJS.ReadStream;
    const instance = render(<SwarmApp controller={controller} />, { stdout, stdin, debug: true, exitOnCtrlC: false });
    try {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 30));
      stdin.write('\t');
      await waitFor(() => controller.getState().focusedAgentIndex === 1);
      expect(controller.getState().viewMode).toBe('dashboard');
      stdin.write('\x01');
      await waitFor(() => controller.getState().viewMode === 'inbox');
      stdin.write('\x01');
      await waitFor(() => controller.getState().viewMode === 'dashboard');
    } finally {
      instance.unmount();
      controller.dispose();
    }
  });

  it('opens the model picker on unified model-first list with Ctrl+P, switches default model/CLI, supports role tabs, and persists to swarm.yaml', async () => {
    const repoRoot = createTempRepo();
    const configPath = join(repoRoot, 'swarm.yaml');
    writeFileSync(
      configPath,
      `version: 1\ndefault_agent: architect\nagents:\n  architect:\n    cli: claude\n    role: Plan\n    permissions: read-only\n  builder:\n    cli: codex\n    role: Build\n    permissions: read-write\n`,
      'utf8',
    );
    let refreshCount = 0;
    const controller = new TuiController({
      repoRoot,
      configPath,
      config: parseSwarmConfig(readFileSync(configPath, 'utf8')),
      skipWatchdogTimer: true,
      discoverAllModels: async (opts) => {
        if (opts?.refresh) refreshCount += 1;
        return {
          installedClis: ['claude', 'codex', 'agy'],
          choices: [
            { id: 'fable', cli: 'claude', label: 'fable', description: 'Claude CLI model alias', source: 'help' },
            { id: 'gpt-6.2-sol', cli: 'codex', label: 'GPT-6.2-Sol', description: 'Fast coding model', source: 'cli' },
            { id: 'gemini-4-neon-high', cli: 'agy', label: 'Gemini 4 Neon (High)', description: 'gemini-4-neon-high', source: 'cli' },
            { id: null, cli: 'claude', label: 'CLI default', description: 'Let claude choose its default model', source: 'default' },
            { id: null, cli: 'codex', label: 'CLI default', description: 'Let codex choose its default model', source: 'default' },
            { id: null, cli: 'agy', label: 'CLI default', description: 'Let agy choose its default model', source: 'default' },
          ],
          byCli: {
            claude: {
              provider: 'claude',
              cli: 'claude',
              source: 'help',
              models: [{ id: 'fable', label: 'fable', description: 'Claude CLI model alias' }],
            },
            codex: {
              provider: 'codex',
              cli: 'codex',
              source: 'cli',
              models: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', description: 'Fast coding model' }],
            },
            agy: {
              provider: 'agy',
              cli: 'agy',
              source: 'cli',
              models: [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', description: 'gemini-4-neon-high' }],
            },
          },
        };
      },
      discoverModels: async (cli, opts) => {
        if (opts?.refresh) refreshCount += 1;
        return {
          provider: cli,
          cli,
          source: 'cli',
          models: [{ id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra', description: 'Deep coding model' }],
        };
      },
    });
    const chunks: string[] = [];
    const stdout = Object.assign(new PassThrough(), {
      columns: 120,
      rows: 40,
    }) as unknown as NodeJS.WriteStream;
    stdout.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => stdin,
      ref: () => stdin,
      unref: () => stdin,
    }) as unknown as NodeJS.ReadStream;
    const instance = render(<SwarmApp controller={controller} />, { stdout, stdin, debug: true, exitOnCtrlC: false });
    try {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 30));
      // Ctrl+P opens on unified Default (All Models) tab (-1)
      stdin.write('\x10');
      await waitFor(() => controller.getState().viewMode === 'models');
      expect(controller.getState().modelPickerAgentIndex).toBe(-1);
      await waitFor(() => Boolean(controller.getState().unifiedModels));
      await waitFor(() => stripAnsi(chunks.join('')).includes('Select default model across installed CLIs'));

      // Initial selection lands on active CLI default [claude] (index 3); move up twice to GPT-6.2-Sol [codex] (index 1) and apply
      expect(controller.getState().modelPickerOptionIndex).toBe(3);
      stdin.write('\x1b[A');
      stdin.write('\x1b[A');
      await waitFor(() => controller.getState().modelPickerOptionIndex === 1);
      stdin.write('\r');
      await waitFor(() => controller.getState().config.default_agent === 'builder');
      expect(controller.getState().config.agents.builder?.model).toBe('gpt-6.2-sol');

      // Press r to refresh unified models
      stdin.write('r');
      await waitFor(() => refreshCount === 1);

      // Move right to architect role tab (index 0) and verify role tab works
      stdin.write('\x1b[C');
      await waitFor(() => controller.getState().modelPickerAgentIndex === 0);

      // Also test model-first /model command with qualified cli:model and per-role /model
      await controller.submitInput('/model agy:gemini-4-neon-high');
      expect(controller.getState().config.agents.builder?.cli).toBe('agy');
      expect(controller.getState().config.agents.builder?.model).toBe('gemini-4-neon-high');

      await controller.submitInput('/model architect claude-opus-5-5-high');
      expect(controller.getState().config.agents.architect?.model).toBe('claude-opus-5-5-high');

      const persisted = parseSwarmConfig(readFileSync(configPath, 'utf8'));
      expect(persisted.default_agent).toBe('builder');
      expect(persisted.agents.builder?.cli).toBe('agy');
      expect(persisted.agents.builder?.model).toBe('gemini-4-neon-high');
      expect(persisted.agents.architect?.model).toBe('claude-opus-5-5-high');
    } finally {
      instance.unmount();
      controller.dispose();
    }
  });

  it('lays out wrapped/multiline prompt lines and moves cursor vertically', () => {
    expect(computePromptLineWidth(80)).toBe(69);

    // Word wrap + vertical move across soft-wrapped rows
    const wrappedText = 'alpha beta gamma delta';
    const layout = layoutPromptLines(wrappedText, wrappedText.length, 20);
    expect(layout.lines).toEqual([
      { text: 'alpha beta gamma ', startOffset: 0, endOffset: 17 },
      { text: 'delta', startOffset: 17, endOffset: 22 },
    ]);
    expect(layout.cursorRow).toBe(1);
    expect(layout.cursorCol).toBe(5);

    const upPos = moveCursorVertical(layout, -1, 5);
    expect(upPos).toBe(5);
    const upLayout = layoutPromptLines(wrappedText, upPos!, 20);
    expect(upLayout.cursorRow).toBe(0);
    expect(upLayout.cursorCol).toBe(5);
    expect(moveCursorVertical(upLayout, -1, 5)).toBeNull();

    const downPos = moveCursorVertical(upLayout, 1, 5);
    expect(downPos).toBe(wrappedText.length);
    expect(moveCursorVertical(layout, 1, 5)).toBeNull();

    // Flush right-edge line wraps cursor onto continuation line col 0
    const exactWidthText = 'a'.repeat(20);
    const exactLayout = layoutPromptLines(exactWidthText, exactWidthText.length, 20);
    expect(exactLayout.lines).toHaveLength(2);
    expect(exactLayout.cursorRow).toBe(1);
    expect(exactLayout.cursorCol).toBe(0);

    // Explicit newline navigation preserves preferred column across shorter rows
    const multi = 'first-long-line\nhi\nthird-long-line';
    const multiLayout = layoutPromptLines(multi, multi.length, 40);
    expect(multiLayout.cursorRow).toBe(2);
    expect(multiLayout.cursorCol).toBe(15);
    const midPos = moveCursorVertical(multiLayout, -1, 15);
    expect(midPos).toBe(18); // end of "hi"
    const topPos = moveCursorVertical(layoutPromptLines(multi, midPos!, 40), -1, 15);
    expect(topPos).toBe(15); // end of "first-long-line"
  });

  it('wraps cursor inline across lines, moves vertically with arrows without wiping input, and preserves draft around history', async () => {
    const repoRoot = createTempRepo();
    process.env.XDG_CONFIG_HOME = tempDir('swarm-xdg-');
    const controller = new TuiController({
      repoRoot,
      config: makeConfig(),
      skipWatchdogTimer: true,
    });
    const chunks: string[] = [];
    const stdout = Object.assign(new PassThrough(), {
      columns: 31, // computePromptLineWidth(31) = 20 chars per visual prompt row
      rows: 30,
    }) as unknown as NodeJS.WriteStream;
    stdout.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => stdin,
      ref: () => stdin,
      unref: () => stdin,
    }) as unknown as NodeJS.ReadStream;

    const instance = render(<SwarmApp controller={controller} />, {
      stdout,
      stdin,
      debug: true,
      exitOnCtrlC: false,
    });
    try {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 30));

      // Seed one command into prompt history
      stdin.write('/help');
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
      stdin.write('\r');
      await waitFor(() =>
        controller.getState().feed.some((item) => item.kind === 'user' && item.text === '/help'),
      );

      // Type a message that soft-wraps onto row 1 ("alpha beta gamma " + "delta")
      chunks.length = 0;
      stdin.write('alpha beta gamma delta');
      await waitFor(() => {
        const latest = stripAnsi(chunks.join(''));
        return latest.includes('alpha beta gamma') && latest.includes('delta');
      });

      // Down arrow on a fresh unsent message must NOT delete the message
      chunks.length = 0;
      stdin.write('\x1b[B');
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
      // Move left twice in "delta" (col 3), move up to row 0 (col 3), and insert 'X' -> "alpXha beta gamma "
      stdin.write('\x1b[D');
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 15));
      stdin.write('\x1b[D');
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 15));
      stdin.write('\x1b[A');
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 15));
      stdin.write('X');
      await waitFor(() => stripAnsi(chunks.join('')).includes('alpXha beta gamma'));
      expect(stripAnsi(chunks.join(''))).toContain('delta');

      // Up arrow on top row enters history ("/help"), Down arrow restores the edited draft
      chunks.length = 0;
      stdin.write('\x1b[A');
      await waitFor(() => stripAnsi(chunks.join('')).includes('swarm> /help'));
      chunks.length = 0;
      stdin.write('\x1b[B');
      await waitFor(() => {
        const rendered = stripAnsi(chunks.join(''));
        return rendered.includes('alpXha beta gamma') && rendered.includes('delta');
      });
    } finally {
      instance.unmount();
      controller.dispose();
    }
  });

  it('bounds Activity Stream and Focused Pane to terminal height so StatusHeader and agent cards remain visible', async () => {
    const repoRoot = createTempRepo();
    process.env.XDG_CONFIG_HOME = tempDir('swarm-xdg-');
    const controller = new TuiController({
      repoRoot,
      config: makeConfig(),
      skipWatchdogTimer: true,
    });
    const ts = new Date().toISOString();
    for (let i = 1; i <= 25; i += 1) {
      controller.handleAgentEvent({
        type: 'output',
        agentName: 'builder',
        stream: 'stdout',
        text: `line ${i}.1\nline ${i}.2\nline ${i}.3\n`,
        timestamp: ts,
      });
    }

    const chunks: string[] = [];
    const stdout = Object.assign(new PassThrough(), {
      columns: 100,
      rows: 30,
    }) as unknown as NodeJS.WriteStream;
    stdout.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => stdin,
      ref: () => stdin,
      unref: () => stdin,
    }) as unknown as NodeJS.ReadStream;

    const instance = render(<SwarmApp controller={controller} />, {
      stdout,
      stdin,
      debug: true,
      exitOnCtrlC: false,
    });
    try {
      await waitFor(() => stripAnsi(chunks[chunks.length - 1] ?? '').includes('Activity Stream'));
      const frame = stripAnsi(chunks[chunks.length - 1] ?? '');
      const lineCount = frame.trimEnd().split('\n').length;
      expect(lineCount).toBeLessThanOrEqual(32);
      expect(frame).toContain('SWARM');
      expect(frame).toContain('builder');
      expect(frame).toContain('auditor');
      expect(frame).toContain('Activity Stream');
      expect(frame).toContain('swarm>');
    } finally {
      instance.unmount();
      controller.dispose();
    }
  });
});
