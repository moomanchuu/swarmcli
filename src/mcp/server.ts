import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadSwarmConfig } from '../config/schema.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { BlackboardService } from '../db/blackboard.js';
import { openBlackboardDb, repositoryRoot, resolveDbPath, worktreeSession } from '../db/client.js';

export interface CreateBlackboardMcpServerOptions {
  blackboard: BlackboardService;
  defaultAgentId?: string;
  defaultRunId?: string;
}

export interface StartStdioMcpServerOptions {
  dbPath?: string;
  agentId?: string;
  runId?: string;
}

function jsonToolResponse(payload: unknown, isError = false) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
    ...(isError ? { isError: true } : {}),
  };
}

function formatToolError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return jsonToolResponse({ ok: false, error: message }, true);
}

export function createBlackboardMcpServer(
  options: CreateBlackboardMcpServerOptions,
): McpServer {
  const { blackboard } = options;
  const fallbackAgent = options.defaultAgentId?.trim();
  const fallbackRun = options.defaultRunId?.trim() || undefined;

  const resolveAgent = (explicit?: string): string => {
    if (!fallbackAgent) throw new Error('Configure --agent before writing to the board');
    if (explicit !== undefined && explicit !== fallbackAgent) throw new Error('Agent identity differs from session');
    return fallbackAgent;
  };

  const server = new McpServer({
    name: 'swarm-blackboard',
    version: '0.1.0',
  });

  server.registerTool(
    'claim_files',
    {
      description:
        'Register exclusive write ownership over one or more file or directory paths before editing. Rejects overlapping claims held by other agents.',
      inputSchema: {
        paths: z
          .array(z.string().min(1))
          .min(1)
          .describe('Relative file or directory paths to claim exclusively.'),
        reason: z
          .string()
          .optional()
          .describe('Short explanation of what you are editing in these paths.'),
        agent_id: z
          .string()
          .optional()
          .describe('Agent identifier (defaults to server --agent).'),
      },
    },
    async ({ paths, reason, agent_id }) => {
      try {
        const result = blackboard.claimFiles({
          paths,
          reason,
          agentId: resolveAgent(agent_id),
          runId: fallbackRun,
        });
        return jsonToolResponse(result, !result.ok);
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    'release_files',
    {
      description:
        'Release active file claims owned by this agent so other agents can edit those paths.',
      inputSchema: {
        paths: z
          .array(z.string().min(1))
          .optional()
          .describe('Specific paths to release.'),
        release_all: z
          .boolean()
          .optional()
          .describe('Set true to release all active claims owned by this agent.'),
        agent_id: z
          .string()
          .optional()
          .describe('Agent identifier (defaults to server --agent).'),
      },
    },
    async ({ paths, release_all, agent_id }) => {
      try {
        const result = blackboard.releaseFiles({
          paths,
          releaseAll: release_all,
          agentId: resolveAgent(agent_id),
          runId: fallbackRun,
        });
        return jsonToolResponse(result);
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    'post_learning',
    {
      description:
        'Post a discovery, dead end, schema quirk, decision, or warning to the shared blackboard so other agents learn asynchronously.',
      inputSchema: {
        note: z
          .string()
          .min(1)
          .describe('Concise, actionable note for teammate agents.'),
        category: z
          .enum(['discovery', 'dead_end', 'schema_quirk', 'decision', 'warning'])
          .optional()
          .describe('Category of note (defaults to discovery).'),
        files: z
          .array(z.string().min(1))
          .optional()
          .describe('Related file paths.'),
        agent_id: z
          .string()
          .optional()
          .describe('Agent identifier (defaults to server --agent).'),
      },
    },
    async ({ note, category, files, agent_id }) => {
      try {
        const learning = blackboard.postLearning({
          note,
          category,
          files,
          agentId: resolveAgent(agent_id),
          runId: fallbackRun,
        });
        return jsonToolResponse({ ok: true, learning });
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    'read_board',
    {
      description:
        'Read the current shared blackboard state: active file claims, learnings, pending/completed reviews, and user escalations.',
      inputSchema: {
        since_learning_id: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe('Only return learnings with id greater than this value.'),
        category: z
          .enum(['discovery', 'dead_end', 'schema_quirk', 'decision', 'warning'])
          .optional()
          .describe('Filter learnings by category.'),
        include_released_claims: z
          .boolean()
          .optional()
          .describe('Include released file claims in addition to active ones.'),
        offset: z.number().int().nonnegative().optional().describe('Review and escalation page offset'),
        limit: z
          .number()
          .int()
          .positive()
          .max(500)
          .optional()
          .describe('Page size for learnings, reviews and escalations (default 100). Active claims are returned in full.'),
      },
    },
    async ({
      offset,
      since_learning_id,
      category,
      include_released_claims,
      limit,
    }) => {
      try {
        const snapshot = blackboard.readBoard({
          runId: fallbackRun,
          offset,
          sinceLearningId: since_learning_id,
          category,
          includeReleasedClaims: include_released_claims,
          limit,
        });
        return jsonToolResponse(snapshot);
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    'request_review',
    {
      description:
        'Request a cross-model code review from another agent on a completed branch diff. Enforces convergence caps and escalates to the user when exceeded.',
      inputSchema: {
        branch: z
          .string()
          .min(1)
          .describe('Git branch name containing the diff to review.'),
        target_agent: z
          .string()
          .min(1)
          .describe('Target reviewer agent (must differ from requester).'),
        summary: z
          .string()
          .optional()
          .describe('Summary of changes and test results for the reviewer.'),
        revision: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i).describe('Full commit or diff hash under review'),
        agent_id: z
          .string()
          .optional()
          .describe('Requester agent identifier (defaults to server --agent).'),
      },
    },
    async ({
      branch,
      target_agent,
      summary,
      revision,
      agent_id,
    }) => {
      try {
        const result = blackboard.requestReview({
          branch,
          targetAgent: target_agent,
          requesterAgent: resolveAgent(agent_id),
          summary,
          revision,
          runId: fallbackRun,
        });
        return jsonToolResponse(result, !result.ok);
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool('read_review_patch', {
    description: 'Read the exact revision assigned for review. Follow nextOffset until null.',
    inputSchema: {review_id: z.number().int().positive(), offset: z.number().int().nonnegative().optional()},
  }, async ({review_id, offset}) => {
    try { return jsonToolResponse(blackboard.readReviewPatch(review_id, resolveAgent(), offset, fallbackRun)); }
    catch (error) { return formatToolError(error); }
  });

  server.registerTool(
    'submit_review',
    {
      description:
        'Submit review feedback and approval status for an assigned review request.',
      inputSchema: {
        amend_version: z.number().int().nonnegative().optional().describe('Explicit amendment: expected number of prior amendments'),
        review_id: z
          .number()
          .int()
          .positive()
          .describe('ID of the review request to update.'),
        status: z
          .enum(['approved', 'changes_requested'])
          .describe('Review outcome.'),
        feedback: z
          .string()
          .min(1)
          .describe('Detailed findings or approval notes.'),
        agent_id: z
          .string()
          .optional()
          .describe('Reviewer agent identifier (defaults to server --agent).'),
      },
    },
    async ({ review_id, status, feedback, agent_id, amend_version }) => {
      try {
        const review = blackboard.submitReview({
          reviewId: review_id, amendVersion: amend_version,
          status,
          feedback,
          reviewerAgent: resolveAgent(agent_id),
          runId: fallbackRun,
        });
        return jsonToolResponse({ ok: true, review });
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    'escalate_to_user',
    {
      description:
        'Escalate a blocking question, deadlock, or design choice to the human operator.',
      inputSchema: {
        question: z
          .string()
          .min(1)
          .describe('Clear question for the developer to answer.'),
        context: z
          .string()
          .optional()
          .describe('Optional context, options considered, or diff references.'),
        agent_id: z
          .string()
          .optional()
          .describe('Agent identifier (defaults to server --agent).'),
      },
    },
    async ({ question, context, agent_id }) => {
      try {
        const escalation = blackboard.escalateToUser({
          question,
          context,
          agentId: resolveAgent(agent_id),
          runId: fallbackRun,
        });
        return jsonToolResponse({ ok: true, escalation });
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  return server;
}

export async function startStdioMcpServer(
  options: StartStdioMcpServerOptions = {},
): Promise<{ server: McpServer; blackboard: BlackboardService }> {
  const dbPath = resolveDbPath(options.dbPath);
  const db = openBlackboardDb(dbPath);
  const runId = options.runId ?? worktreeSession().runId ?? 'default';
  const blackboard = new BlackboardService(db, runId);
  const configPath = join(repositoryRoot(), 'swarm.yaml');
  if (!blackboard.hasRunPolicy()) {
    const maxRounds = existsSync(configPath) ? loadSwarmConfig(configPath).triage.max_review_rounds : 2;
    blackboard.configureRun(maxRounds);
  }
  const server = createBlackboardMcpServer({
    blackboard,
    defaultAgentId: options.agentId,
    defaultRunId: options.runId,
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);

  let closed = false;
  const shutdown = async () => {
    if (closed) {
      return;
    }
    closed = true;
    try {
      await server.close();
    } finally {
      blackboard.close();
    }
  };

  process.once('SIGINT', () => {
    void shutdown().finally(() => process.exit(0));
  });
  process.once('SIGTERM', () => {
    void shutdown().finally(() => process.exit(0));
  });

  return { server, blackboard };
}
