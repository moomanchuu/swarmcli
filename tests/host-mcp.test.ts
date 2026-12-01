import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, describe, expect, it } from 'vitest';
import { BlackboardService } from '../src/db/blackboard.js';
import { openBlackboardDb } from '../src/db/client.js';
import { ProcessRegistry } from '../src/db/processes.js';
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

async function connectHostClient(
  repoRoot: string,
  extraEnv: Record<string, string> = {},
): Promise<Client> {
  const binPath = resolve(process.cwd(), 'dist/mcp/host-bin.js');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [binPath, '--repo', repoRoot],
    env: {
      ...process.env,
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
        'swarm_merge',
        'swarm_plan',
        'swarm_run',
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
});
