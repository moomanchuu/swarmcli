import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, describe, expect, it } from 'vitest';

const tempDirs: string[] = [];

function createTempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-mcp-test-'));
  tempDirs.push(dir);
  return join(dir, 'blackboard.db');
}

function parseToolJson(result: { content: Array<{ type: string; text?: string }> }): Record<string, unknown> {
  const first = result.content[0];
  if (!first || first.type !== 'text' || !first.text) {
    throw new Error('Expected text content in MCP tool result');
  }
  return JSON.parse(first.text) as Record<string, unknown>;
}

async function connectAgentClient(dbPath: string, agentId: string): Promise<Client> {
  const binPath = resolve(process.cwd(), 'dist/mcp/bin.js');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [binPath, '--db', dbPath, '--agent', agentId, '--run', 'e2e-run'],
    stderr: 'pipe',
  });

  const client = new Client({
    name: `test-client-${agentId}`,
    version: '0.1.0',
  });
  await client.connect(transport);
  return client;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('MCP Blackboard Server (multi-process stdio)', () => {
  it('coordinates file claims, learnings, reviews, and escalations across two spawned agent processes', async () => {
    const dbPath = createTempDbPath();
    const [claude, codex] = await Promise.all(['claude', 'codex'].map(agent => connectAgentClient(dbPath, agent)));

    try {
      const toolsResult = await claude.listTools();
      const toolNames = toolsResult.tools.map((t) => t.name).sort();
      expect(toolNames).toEqual([
        'claim_files',
        'escalate_to_user',
        'post_learning',
        'read_board',
        'read_review_patch',
        'release_files',
        'request_review',
        'submit_review',
      ]);

      const race = await Promise.all([claude,codex].map(client => client.callTool({name:'claim_files', arguments:{paths:['race']}})));
      expect(race.filter(r => !r.isError)).toHaveLength(1);
      const winner = race[0].isError ? codex : claude;
      const other = winner === codex ? claude : codex;
      expect((await other.callTool({name:'release_files', arguments:{paths:['race'],agent_id:winner === codex ? 'codex' : 'claude'}})).isError).toBe(true);
      await winner.callTool({name:'release_files', arguments:{paths:['race']}});
      // 1. Claude posts a learning and claims src/auth
      const learningRes = await claude.callTool({
        name: 'post_learning',
        arguments: {
          note: 'Auth middleware expects JWT secret in AUTH_SECRET env var',
          category: 'discovery',
          files: ['src/auth/middleware.ts'],
        },
      });
      expect(learningRes.isError).toBeFalsy();

      const claudeClaim = await claude.callTool({
        name: 'claim_files',
        arguments: {
          paths: ['src/auth'],
          reason: 'Refactor auth module',
        },
      });
      expect(claudeClaim.isError).toBeFalsy();
      expect(parseToolJson(claudeClaim as { content: Array<{ type: string; text?: string }> }).ok).toBe(true);

      // 2. Codex reads the board and sees Claude's learning & claim
      const boardRes = await codex.callTool({
        name: 'read_board',
        arguments: {},
      });
      const boardJson = parseToolJson(boardRes as { content: Array<{ type: string; text?: string }> });
      expect((boardJson.claims as Array<unknown>).length).toBe(1);
      expect((boardJson.learnings as Array<unknown>).length).toBe(1);

      // 3. Codex tries to claim overlapping src/auth/login.ts -> receives conflict error
      const conflictRes = await codex.callTool({
        name: 'claim_files',
        arguments: {
          paths: ['src/auth/login.ts'],
        },
      });
      expect(conflictRes.isError).toBe(true);
      const conflictJson = parseToolJson(conflictRes as { content: Array<{ type: string; text?: string }> });
      expect(conflictJson.ok).toBe(false);
      expect((conflictJson.conflicts as Array<unknown>).length).toBe(1);

      // 4. Codex claims non-overlapping src/api/routes.ts and requests review from claude
      const codexClaim = await codex.callTool({
        name: 'claim_files',
        arguments: {
          paths: ['src/api/routes.ts'],
        },
      });
      expect(codexClaim.isError).toBeFalsy();

      const reviewReq = await codex.callTool({
        name: 'request_review',
        arguments: {
          branch: 'swarm/codex-api',
          target_agent: 'claude', revision: 'a'.repeat(40),
          summary: 'Added /health endpoint',
        },
      });
      expect(reviewReq.isError).toBeFalsy();
      const reviewReqJson = parseToolJson(reviewReq as { content: Array<{ type: string; text?: string }> });
      const reviewId = (reviewReqJson.review as { id: number }).id;

      // 5. Claude approves the review
      const reviewSubmit = await claude.callTool({
        name: 'submit_review',
        arguments: {
          review_id: reviewId,
          status: 'approved',
          feedback: 'Clean diff and passes all checks.',
        },
      });
      expect(reviewSubmit.isError).toBeFalsy();

      // 6. Codex escalates a question to the user
      const escRes = await codex.callTool({
        name: 'escalate_to_user',
        arguments: {
          question: 'Should /health check database connectivity too?',
        },
      });
      expect(escRes.isError).toBeFalsy();

      const finalBoard = parseToolJson(
        (await claude.callTool({ name: 'read_board', arguments: {} })) as {
          content: Array<{ type: string; text?: string }>;
        },
      );
      expect((finalBoard.reviews as Array<{ status: string }>)[0]?.status).toBe('approved');
      expect((finalBoard.escalations as Array<{ status: string }>)[0]?.status).toBe('open');
    } finally {
      await Promise.allSettled([claude.close(), codex.close()]);
    }
  });
});
