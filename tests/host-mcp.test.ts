import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, describe, expect, it } from 'vitest';
import { BlackboardService } from '../src/db/blackboard.js';
import { openBlackboardDb } from '../src/db/client.js';
import { ProcessRegistry } from '../src/db/processes.js';
import { parseSwarmConfig } from '../src/config/schema.js';
import { checkRecursionGuard } from '../src/mcp/host-server.js';

const tempDirs: string[] = [];

function createTempRepo(): { repoRoot: string; dbPath: string } {
  const repoRoot = mkdtempSync(join(tmpdir(), 'swarm-host-mcp-test-'));
  tempDirs.push(repoRoot);
  execFileSync('git', ['init', '-q'], { cwd: repoRoot });
  execFileSync('git', ['config', 'user.name', 'Swarm Test'], { cwd: repoRoot });
  execFileSync('git', ['config', 'user.email', 'swarm@example.com'], { cwd: repoRoot });
  writeFileSync(join(repoRoot, 'README.md'), '# Host MCP Test\n', 'utf8');
  writeFileSync(
    join(repoRoot, 'swarm.yaml'),
    JSON.stringify({
      version: 1,
      default_agent: 'builder',
      triage: { mode: 'manual', max_review_rounds: 2 },
      agents: {
        builder: { cli: process.execPath, args: ['worker.cjs'], role: 'Build', permissions: 'read-write' },
        auditor: { cli: 'gemini', role: 'Audit', permissions: 'read-only' },
      },
    }),
    'utf8',
  );
  execFileSync('git', ['add', '.'], { cwd: repoRoot });
  execFileSync('git', ['commit', '-qm', 'Initial commit'], { cwd: repoRoot });
  return { repoRoot, dbPath: join(repoRoot, '.swarm', 'blackboard.db') };
}

function parseToolJson(result: { content: Array<{ type: string; text?: string }> }): Record<string, unknown> {
  const first = result.content[0];
  if (!first || first.type !== 'text' || !first.text) {
    throw new Error('Expected text content in MCP tool result');
  }
  return JSON.parse(first.text) as Record<string, unknown>;
}

function createMockCliBinDir(): string {
  const binDir = mkdtempSync(join(tmpdir(), 'swarm-host-mcp-bin-'));
  tempDirs.push(binDir);

  const acpStubPath = join(binDir, 'agy-acp.mjs');
  writeFileSync(
    acpStubPath,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const args = process.argv.slice(2);
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
let mcpServers = [];
rl.on('line', (line) => {
  const t = line.trim();
  if (!t) return;
  const msg = JSON.parse(t);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'mock-agy-acp', version: '0.1.0' } } });
  } else if (msg.method === 'session/new') {
    mcpServers = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers : [];
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-session-1' } });
  } else if (msg.method === 'session/prompt') {
    const sid = msg.params?.sessionId ?? 'agy-session-1';
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Swarm findings (args=' + JSON.stringify(args) + ', mcp=' + mcpServers.length + ')' },
        },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    rl.close();
    setImmediate(() => process.exit(0));
  } else if (msg.method === 'session/cancel') {
    rl.close();
    process.exit(0);
  }
});
`,
    'utf8',
  );

  const agyPath = join(binDir, 'agy');
  writeFileSync(
    agyPath,
    `#!/bin/sh
if [ "$1" = "models" ]; then
  printf "%s\\n" "gemini-4-neon-high             Gemini 4 Neon (High)"
  printf "%s\\n" "gemini-4-carbon-medium         Gemini 4 Carbon (Medium)"
  exit 0
fi
if [ "$1" = "acp" ]; then
  exec ${JSON.stringify(process.execPath)} ${JSON.stringify(acpStubPath)} "$@"
fi
exit 1
`,
    'utf8',
  );
  chmodSync(agyPath, 0o755);

  const codexPath = join(binDir, 'codex');
  writeFileSync(
    codexPath,
    `#!/bin/sh
if [ "$1" = "debug" ] && [ "$2" = "models" ]; then
  printf '%s\\n' '{"models":[{"slug":"gpt-6.2-astra","display_name":"GPT-6.2-Astra","description":"Deep","visibility":"list","priority":1},{"slug":"gpt-6.2-sol","display_name":"GPT-6.2-Sol","description":"Fast","visibility":"list","priority":2}]}'
  exit 0
fi
exit 1
`,
    'utf8',
  );
  chmodSync(codexPath, 0o755);

  const claudePath = join(binDir, 'claude');
  writeFileSync(
    claudePath,
    `#!/bin/sh
if [ "$1" = "--help" ]; then
  printf '%s\\n' "  --model <model>                       (e.g. 'opus', 'sonnet')"
  exit 0
fi
exit 1
`,
    'utf8',
  );
  chmodSync(claudePath, 0o755);

  return binDir;
}

async function connectHostClient(
  repoRoot: string,
  extraEnv: Record<string, string> = {},
): Promise<Client> {
  const binPath = resolve(process.cwd(), 'dist/mcp/host-bin.js');
  const mockBinDir = createMockCliBinDir();
  const mockConfigHome = mkdtempSync(join(tmpdir(), 'swarm-host-mcp-cfg-'));
  tempDirs.push(mockConfigHome);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [binPath, '--repo', repoRoot],
    env: {
      ...process.env,
      XDG_CONFIG_HOME: mockConfigHome,
      PATH: `${mockBinDir}:/usr/bin:/bin`,
      ...extraEnv,
    } as Record<string, string>,
    stderr: 'pipe',
  });

  const client = new Client({
    name: 'test-host-client',
    version: '0.1.0',
  });
  await client.connect(transport);
  return client;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Host Orchestrator MCP Server (stdio)', () => {
  it('registers all 9 orchestrator tools and handles plan, board, diff, doctor, and safety guards', async () => {
    const { repoRoot, dbPath } = createTempRepo();
    mkdirSync(join(repoRoot, '.swarm'), { recursive: true });
    const db = openBlackboardDb(dbPath);
    try {
      new ProcessRegistry(db).startRun({
        runId: 'host-run-1',
        prompt: 'Add endpoint',
        repoRoot,
      });
      const bb = new BlackboardService(db, 'host-run-1');
      bb.postLearning({ note: 'Schema uses SQLite WAL', agentId: 'builder' });
    } finally {
      db.close();
    }

    const client = await connectHostClient(repoRoot);
    try {
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name).sort()).toEqual([
        'swarm_board',
        'swarm_diff',
        'swarm_doctor_control',
        'swarm_doctor_status',
        'swarm_list_models',
        'swarm_merge',
        'swarm_plan',
        'swarm_roster_options',
        'swarm_run',
        'swarm_set_model',
        'swarm_solo',
        'swarm_verify',
      ]);

      // 1. swarm_plan
      const planRes = await client.callTool({
        name: 'swarm_plan',
        arguments: { prompt: 'Build auth', mode: 'swarm' },
      });
      expect(planRes.isError).toBeFalsy();
      const planJson = parseToolJson(planRes as { content: Array<{ type: string; text?: string }> });
      expect(planJson.route).toBe('swarm');
      expect((planJson.plan as { agents: unknown[] }).agents).toHaveLength(2);

      // 2. swarm_board
      const boardRes = await client.callTool({
        name: 'swarm_board',
        arguments: { run_id: 'host-run-1' },
      });
      expect(boardRes.isError).toBeFalsy();
      const boardJson = parseToolJson(boardRes as { content: Array<{ type: string; text?: string }> });
      expect(boardJson.runId).toBe('host-run-1');
      expect((boardJson.learnings as Array<{ note: string }>)[0]?.note).toContain('SQLite WAL');

      // 3. swarm_diff
      const diffRes = await client.callTool({
        name: 'swarm_diff',
        arguments: { run_id: 'host-run-1' },
      });
      expect(diffRes.isError).toBeFalsy();
      const diffJson = parseToolJson(diffRes as { content: Array<{ type: string; text?: string }> });
      expect(diffJson.runId).toBe('host-run-1');
      expect(diffJson.combinedPatch).toBeUndefined();

      // 4. swarm_doctor_status
      const docRes = await client.callTool({
        name: 'swarm_doctor_status',
        arguments: { run_id: 'host-run-1' },
      });
      expect(docRes.isError).toBeFalsy();
      const docJson = parseToolJson(docRes as { content: Array<{ type: string; text?: string }> });
      expect(docJson.ok).toBe(true);

      // 5. swarm_merge safety guard: refuses dry_run=false without confirm=true
      const unsafeMerge = await client.callTool({
        name: 'swarm_merge',
        arguments: { run_id: 'host-run-1', dry_run: false },
      });
      expect(unsafeMerge.isError).toBe(true);
      expect(parseToolJson(unsafeMerge as { content: Array<{ type: string; text?: string }> }).error).toContain(
        'confirm=true',
      );

      // dry_run=true preview succeeds cleanly
      const previewMerge = await client.callTool({
        name: 'swarm_merge',
        arguments: { run_id: 'host-run-1', dry_run: true },
      });
      expect(previewMerge.isError).toBeFalsy();
      expect(parseToolJson(previewMerge as { content: Array<{ type: string; text?: string }> }).dryRun).toBe(
        true,
      );

      // 6. swarm_doctor_control safety guards
      const unsafeStop = await client.callTool({
        name: 'swarm_doctor_control',
        arguments: { action: 'stop', target: 'all' },
      });
      expect(unsafeStop.isError).toBe(true);

      const dryFix = await client.callTool({
        name: 'swarm_doctor_control',
        arguments: { action: 'fix', run_id: 'host-run-1' },
      });
      expect(dryFix.isError).toBeFalsy();
      expect(parseToolJson(dryFix as { content: Array<{ type: string; text?: string }> }).dryRun).toBe(true);

      // 7. Launch trust enforcement via swarm_run
      const untrustedRun = await client.callTool({
        name: 'swarm_run',
        arguments: { prompt: 'Run untrusted' },
      });
      expect(untrustedRun.isError).toBe(true);
      expect(parseToolJson(untrustedRun as { content: Array<{ type: string; text?: string }> }).error).toContain(
        'swarm trust',
      );
      expect(existsSync(join(repoRoot, '.swarm', 'worktrees'))).toBe(false);

      // 8. Model listing, model-first persistence, and per-call overrides
      const listModelsRes = await client.callTool({
        name: 'swarm_list_models',
        arguments: {},
      });
      expect(listModelsRes.isError).toBeFalsy();
      const listModelsJson = parseToolJson(listModelsRes as { content: Array<{ type: string; text?: string }> });
      expect(listModelsJson.defaultAgent).toBe('builder');
      expect(listModelsJson.installedClis).toEqual(['claude', 'codex', 'agy']);
      expect(
        (listModelsJson.availableModels as Array<{ id: string | null; cli: string }>).some(
          (m) => m.cli === 'agy' && m.id === 'gemini-4-neon-high',
        ),
      ).toBe(true);
      const listedAuditor = (listModelsJson.agents as Array<{ agentName: string; availableModels: unknown[]; modelSource: string }>).find(
        (a) => a.agentName === 'auditor',
      );
      expect(Array.isArray(listedAuditor?.availableModels)).toBe(true);
      expect(listedAuditor?.modelSource).toBe('none');

      // Model-first selection without specifying role name
      const modelFirstRes = await client.callTool({
        name: 'swarm_set_model',
        arguments: { model: 'gemini-4-neon-high', cli: 'agy' },
      });
      expect(modelFirstRes.isError).toBeFalsy();
      const modelFirstJson = parseToolJson(modelFirstRes as { content: Array<{ type: string; text?: string }> });
      expect(modelFirstJson.resolvedAgent).toBe('builder');
      expect(modelFirstJson.cli).toBe('agy');
      expect(modelFirstJson.model).toBe('gemini-4-neon-high');
      expect(modelFirstJson.defaultAgent).toBe('builder');

      const setModelRes = await client.callTool({
        name: 'swarm_set_model',
        arguments: { agent: 'auditor', model: 'gemini-4-neon-high', default_agent: 'auditor' },
      });
      expect(setModelRes.isError).toBeFalsy();
      const setModelJson = parseToolJson(setModelRes as { content: Array<{ type: string; text?: string }> });
      expect(setModelJson.resolvedAgent).toBe('auditor');
      expect(setModelJson.model).toBe('gemini-4-neon-high');
      expect(setModelJson.defaultAgent).toBe('auditor');
      const updatedCfg = parseSwarmConfig(readFileSync(join(repoRoot, 'swarm.yaml'), 'utf8'));
      expect(updatedCfg.default_agent).toBe('auditor');
      expect(updatedCfg.agents.auditor?.model).toBe('gemini-4-neon-high');

      const soloOverrideRes = await client.callTool({
        name: 'swarm_solo',
        arguments: { prompt: 'Check', model: 'gemini-4-carbon-medium', dry_run: true },
      });
      expect(soloOverrideRes.isError).toBeFalsy();
      const soloOverrideJson = parseToolJson(soloOverrideRes as { content: Array<{ type: string; text?: string }> });
      expect(soloOverrideJson.model).toBe('gemini-4-carbon-medium');
      expect(soloOverrideJson.args).toContain('gemini-4-carbon-medium');

      const planOverrideRes = await client.callTool({
        name: 'swarm_plan',
        arguments: { prompt: 'Check team', mode: 'swarm', models: { auditor: 'auto' } },
      });
      expect(planOverrideRes.isError).toBeFalsy();
      const planOverrideJson = parseToolJson(planOverrideRes as { content: Array<{ type: string; text?: string }> });
      const auditorPlan = (planOverrideJson.plan as { agents: Array<{ agentName: string; model?: string; args: string[] }> }).agents.find(
        (a) => a.agentName === 'auditor',
      );
      expect(auditorPlan?.model).toBe('auto');
      expect(auditorPlan?.args).toContain('auto');

      const clearModelRes = await client.callTool({
        name: 'swarm_set_model',
        arguments: { agent: 'auditor', model: null },
      });
      expect(clearModelRes.isError).toBeFalsy();
      expect(parseSwarmConfig(readFileSync(join(repoRoot, 'swarm.yaml'), 'utf8')).agents.auditor?.model).toBeUndefined();
    } finally {
      await client.close();
    }
  });

  it('blocks recursive swarm_run and swarm_solo inside worker environments', async () => {
    expect(checkRecursionGuard({}).blocked).toBe(false);
    expect(checkRecursionGuard({ SWARM_WORKER_AGENT: 'builder' }).blocked).toBe(true);
    expect(checkRecursionGuard({ SWARM_NESTING_DEPTH: '1' }).blocked).toBe(true);

    const { repoRoot } = createTempRepo();
    const workerClient = await connectHostClient(repoRoot, {
      SWARM_WORKER_AGENT: 'builder',
      SWARM_NESTING_DEPTH: '1',
    });

    try {
      const blockedRun = await workerClient.callTool({
        name: 'swarm_run',
        arguments: { prompt: 'Nested swarm' },
      });
      expect(blockedRun.isError).toBe(true);
      expect(parseToolJson(blockedRun as { content: Array<{ type: string; text?: string }> }).error).toContain(
        'worker "builder"',
      );

      const blockedSolo = await workerClient.callTool({
        name: 'swarm_solo',
        arguments: { prompt: 'Nested solo' },
      });
      expect(blockedSolo.isError).toBe(true);
      expect(parseToolJson(blockedSolo as { content: Array<{ type: string; text?: string }> }).error).toContain(
        'worker "builder"',
      );
    } finally {
      await workerClient.close();
    }
  });

  it('provides disk-cached swarm_roster_options with host ordering and presets', async () => {
    const { repoRoot } = createTempRepo();
    const xdgConfigHome = mkdtempSync(join(tmpdir(), 'swarm-host-cache-'));
    tempDirs.push(xdgConfigHome);

    const client = await connectHostClient(repoRoot, { XDG_CONFIG_HOME: xdgConfigHome });
    try {
      const firstRes = await client.callTool({
        name: 'swarm_roster_options',
        arguments: { host: 'claude' },
      });
      expect(firstRes.isError).toBeFalsy();
      const firstJson = parseToolJson(firstRes as { content: Array<{ type: string; text?: string }> });
      expect(firstJson.fromCache).toBe(false);
      expect(firstJson.installedClis).toEqual(['claude', 'codex', 'agy']);
      expect(firstJson.lastUsed).toBeNull();
      expect(existsSync(join(xdgConfigHome, 'swarm', 'model-cache.json'))).toBe(true);

      const available = firstJson.availableModels as Array<{
        cli: string;
        id: string | null;
        spec: string;
        isHostCli: boolean;
      }>;
      const firstClaudeIdx = available.findIndex((m) => m.cli === 'claude');
      const lastNonHostIdx = available.reduce(
        (max, m, idx) => (!m.isHostCli ? idx : max),
        -1,
      );
      expect(firstClaudeIdx).toBeGreaterThan(lastNonHostIdx);
      expect(available[firstClaudeIdx]?.isHostCli).toBe(true);

      const presets = firstJson.presets as Array<{ id: string; specs: string[] }>;
      expect(presets.map((p) => p.id)).toEqual(['external', 'all']);
      expect(presets[0]?.specs).toEqual(['codex:gpt-6.2-astra', 'agy:gemini-4-neon-high']);
      expect(presets[1]?.specs).toEqual([
        'claude:opus',
        'codex:gpt-6.2-astra',
        'agy:gemini-4-neon-high',
      ]);

      const secondRes = await client.callTool({
        name: 'swarm_roster_options',
        arguments: { host: 'claude' },
      });
      const secondJson = parseToolJson(secondRes as { content: Array<{ type: string; text?: string }> });
      expect(secondJson.fromCache).toBe(true);

      const refreshRes = await client.callTool({
        name: 'swarm_roster_options',
        arguments: { host: 'claude', refresh: true },
      });
      const refreshJson = parseToolJson(refreshRes as { content: Array<{ type: string; text?: string }> });
      expect(refreshJson.fromCache).toBe(false);
    } finally {
      await client.close();
    }
  });

  it('plans and runs zero-config ad-hoc model swarms without swarm.yaml, records lastUsed, and returns full handoff', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'swarm-host-adhoc-'));
    tempDirs.push(repoRoot);
    execFileSync('git', ['init', '-q'], { cwd: repoRoot });
    execFileSync('git', ['config', 'user.name', 'Swarm Test'], { cwd: repoRoot });
    execFileSync('git', ['config', 'user.email', 'swarm@example.com'], { cwd: repoRoot });
    writeFileSync(join(repoRoot, 'README.md'), '# Zero Config Test\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repoRoot });
    execFileSync('git', ['commit', '-qm', 'Initial commit'], { cwd: repoRoot });

    const dbPath = join(repoRoot, '.swarm', 'blackboard.db');
    mkdirSync(join(repoRoot, '.swarm'), { recursive: true });
    const db = openBlackboardDb(dbPath);
    try {
      new BlackboardService(db, 'adhoc-run-1').postLearning({
        note: 'Root cause isolated in token parser',
        category: 'discovery',
        files: ['src/auth.ts'],
        agentId: 'agy-gemini-4-neon-high',
      });
    } finally {
      db.close();
    }

    const xdgConfigHome = mkdtempSync(join(tmpdir(), 'swarm-host-adhoc-cfg-'));
    tempDirs.push(xdgConfigHome);

    const client = await connectHostClient(repoRoot, { XDG_CONFIG_HOME: xdgConfigHome });
    try {
      // Shorthand model names work with no swarm.yaml present
      const adhocPlanRes = await client.callTool({
        name: 'swarm_plan',
        arguments: {
          prompt: 'Design and verify auth flow',
          models: ['astra', 'neon'],
        },
      });
      expect(adhocPlanRes.isError).toBeFalsy();
      const adhocPlanJson = parseToolJson(
        adhocPlanRes as { content: Array<{ type: string; text?: string }> },
      );
      expect(adhocPlanJson.route).toBe('swarm');
      expect(adhocPlanJson.roster).toEqual([
        { cli: 'codex', model: 'gpt-6.2-astra', label: 'GPT-6.2-Astra' },
        { cli: 'agy', model: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
      ]);
      const plannedAgents = (
        adhocPlanJson.plan as {
          agents: Array<{ cli: string; model?: string; driverKind: string; args: string[] }>;
        }
      ).agents;
      expect(plannedAgents).toHaveLength(2);
      expect(plannedAgents[0]?.driverKind).toBe('pty');
      expect(plannedAgents[0]?.args).toContain('gpt-6.2-astra');
      expect(plannedAgents[1]?.driverKind).toBe('acp');
      expect(plannedAgents[1]?.args).toContain('gemini-4-neon-high');

      // Real collaborative ACP swarm_run returns outputs, blackboard learnings/reviews, and handoffSummary
      const runRes = await client.callTool({
        name: 'swarm_run',
        arguments: {
          prompt: 'Analyze codebase collaboratively',
          models: ['agy:gemini-4-neon-high'],
          run_id: 'adhoc-run-1',
        },
      });
      expect(runRes.isError, JSON.stringify(runRes)).toBeFalsy();
      const runJson = parseToolJson(
        runRes as { content: Array<{ type: string; text?: string }> },
      );
      expect(runJson.ok).toBe(true);
      expect(runJson.runId).toBe('adhoc-run-1');
      expect(runJson.roster).toEqual([
        { cli: 'agy', model: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
      ]);
      const agents = runJson.agents as Array<{
        cli: string;
        model: string;
        output: string;
        outputTruncated: boolean;
      }>;
      expect(agents).toHaveLength(1);
      expect(agents[0]?.cli).toBe('agy');
      expect(agents[0]?.model).toBe('gemini-4-neon-high');
      expect(agents[0]?.output).toContain('Swarm findings');
      expect(agents[0]?.output).toContain('gemini-4-neon-high');
      expect(agents[0]?.outputTruncated).toBe(false);

      const learnings = runJson.learnings as Array<{ note: string; agentId: string }>;
      expect(learnings.some((l) => l.note.includes('Root cause isolated in token parser'))).toBe(true);
      expect(Array.isArray(runJson.reviews)).toBe(true);
      expect(String(runJson.handoffSummary)).toContain('adhoc-run-1');
      expect(String(runJson.handoffSummary)).toContain('agy:gemini-4-neon-high');
      expect(String(runJson.handoffSummary)).toContain('Root cause isolated in token parser');

      // Roster options now surfaces lastUsed as the top recommended preset
      const optsAfter = await client.callTool({
        name: 'swarm_roster_options',
        arguments: { host: 'claude' },
      });
      const optsAfterJson = parseToolJson(
        optsAfter as { content: Array<{ type: string; text?: string }> },
      );
      expect((optsAfterJson.lastUsed as { specs: string[] }).specs).toEqual([
        'agy:gemini-4-neon-high',
      ]);
      const presetsAfter = optsAfterJson.presets as Array<{
        id: string;
        recommended?: boolean;
        specs: string[];
      }>;
      expect(presetsAfter[0]).toMatchObject({
        id: 'last',
        recommended: true,
        specs: ['agy:gemini-4-neon-high'],
      });

      // use_last_roster replays the saved lineup without specifying models again
      const lastReplay = await client.callTool({
        name: 'swarm_run',
        arguments: {
          prompt: 'Follow-up run with last roster',
          use_last_roster: true,
          dry_run: true,
        },
      });
      expect(lastReplay.isError).toBeFalsy();
      const lastReplayJson = parseToolJson(
        lastReplay as { content: Array<{ type: string; text?: string }> },
      );
      expect(lastReplayJson.roster).toEqual([
        { cli: 'agy', model: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
      ]);
      expect(
        (lastReplayJson.plan as { agents: Array<{ model?: string }> }).agents[0]?.model,
      ).toBe('gemini-4-neon-high');
    } finally {
      await client.close();
    }
  }, 15000);
});
