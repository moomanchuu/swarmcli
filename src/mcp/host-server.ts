import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { checkLaunchTrust, executablePath } from '../config/launch-policy.js';
import {
  discoverAllInstalledModels,
  discoverModelsForCli,
  normalizeModelSetting,
  normalizeProviderName,
  parseQualifiedModelInput,
} from '../config/models.js';
import {
  applyModelOverrides,
  loadSwarmConfig,
  parseSwarmConfig,
  resolveConfiguredAgentName,
  resolveTargetForCliModel,
  updateSwarmConfigFile,
  type SwarmConfig,
} from '../config/schema.js';
import {
  buildAdHocSwarmConfig,
  buildRosterOptions,
  discoverAllInstalledModelsCached,
  loadRosterHistory,
  recordRosterSelection,
  resolveRosterSpecs,
  type RosterEntry,
} from '../config/roster.js';
import { BlackboardService } from '../db/blackboard.js';
import { checkoutRoot, openBlackboardDb, repositoryRoot, resolveDbPath, worktreeSession } from '../db/client.js';
import { ProcessRegistry } from '../db/processes.js';
import { SwarmDoctor } from '../doctor/service.js';
import { GitWorktreeManager } from '../git/worktree.js';
import {
  applyMergeGate,
  buildUnifiedDiff,
  loadMergeGateState,
  mergePolicyFromConfig,
  patchRevision,
  runWorktreeVerification,
  type MergeGateState,
  type WorktreeVerificationResult,
} from '../gates/index.js';
import { SwarmRunner, type SwarmRunResult } from '../runner/orchestrator.js';
import { runSolo, soloAgent, soloArgs } from '../runner/solo.js';
import { triageTask } from '../triage/router.js';

export interface CreateHostMcpServerOptions {
  repoRoot?: string;
  configPath?: string;
  dbPath?: string;
  env?: NodeJS.ProcessEnv;
}

export interface StartHostStdioMcpServerOptions extends CreateHostMcpServerOptions {}

export interface RecursionGuardStatus {
  blocked: boolean;
  reason?: string;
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

function summarizeAgentOutput(
  output: string,
  maxChars = 4000,
): { text: string; truncated: boolean; totalChars: number } {
  const totalChars = output.length;
  if (totalChars <= maxChars) {
    return { text: output, truncated: false, totalChars };
  }
  return {
    text: `... (truncated earlier ${totalChars - maxChars} chars)\n${output.slice(-maxChars)}`,
    truncated: true,
    totalChars,
  };
}

function buildSwarmHandoffSummary(input: {
  config: SwarmConfig;
  result: SwarmRunResult;
}): string {
  const lines: string[] = [`### Swarm Handoff (${input.result.runId})`, ''];
  lines.push('**Participants:**');
  for (const agent of input.result.agents) {
    const cfg = input.config.agents[agent.agentName];
    const modelTag = cfg
      ? `${cfg.cli}${cfg.model ? `:${cfg.model}` : ':default'}`
      : 'unknown';
    const statusText = agent.error
      ? `FAILED (${agent.error})`
      : `exit ${agent.exit.code ?? 0}`;
    const filesText =
      agent.diff.changedFiles.length > 0
        ? ` — files: ${agent.diff.changedFiles.join(', ')}`
        : ' — no file changes';
    lines.push(`- **${agent.agentName}** (\`${modelTag}\`): ${statusText}${filesText}`);
  }

  const learnings = input.result.board.learnings;
  if (learnings.length > 0) {
    lines.push('', '**Blackboard Learnings:**');
    for (const l of learnings.slice(0, 20)) {
      const filesSuffix = l.files.length > 0 ? ` (${l.files.join(', ')})` : '';
      lines.push(`- [${l.category}] **${l.agentId}**: ${l.note}${filesSuffix}`);
    }
    if (learnings.length > 20) {
      lines.push(`- ... and ${learnings.length - 20} more learning(s).`);
    }
  }

  const reviews = input.result.board.reviews;
  if (reviews.length > 0) {
    lines.push('', '**Reviews:**');
    for (const r of reviews) {
      const feedbackSuffix = r.feedback ? ` — ${r.feedback}` : '';
      lines.push(
        `- ${r.requesterAgent} -> ${r.targetAgent}: **${r.status}** (round ${r.round}/${r.maxRounds})${feedbackSuffix}`,
      );
    }
  }

  const openEscalations = input.result.board.escalations.filter(
    (e) => e.status === 'open',
  );
  if (openEscalations.length > 0) {
    lines.push('', '**Open Escalations:**');
    for (const e of openEscalations) {
      lines.push(`- #${e.id} (**${e.agentId}**): ${e.question}`);
    }
  }

  const readiness = input.result.unifiedDiff
    ? input.result.unifiedDiff.readyToMerge
      ? 'ready'
      : `blocked (${input.result.unifiedDiff.blockReasons.join('; ')})`
    : 'not computed';
  lines.push('', `**Merge Readiness:** ${readiness}`);
  return lines.join('\n');
}

/**
 * Prevent a worker CLI spawned inside a swarm or solo run from recursively
 * orchestrating another swarm via the Host MCP server.
 */
export function checkRecursionGuard(
  env: NodeJS.ProcessEnv = process.env,
): RecursionGuardStatus {
  const workerAgent = env.SWARM_WORKER_AGENT?.trim();
  const depth = Number.parseInt(env.SWARM_NESTING_DEPTH ?? '0', 10);
  if (workerAgent) {
    return {
      blocked: true,
      reason: `Refusing nested swarm orchestration inside worker "${workerAgent}" (SWARM_NESTING_DEPTH=${Number.isFinite(depth) ? depth : 1}).`,
    };
  }
  if (Number.isFinite(depth) && depth > 0) {
    return {
      blocked: true,
      reason: `Refusing nested swarm orchestration at SWARM_NESTING_DEPTH=${depth}.`,
    };
  }
  return { blocked: false };
}

export function createHostMcpServer(
  options: CreateHostMcpServerOptions = {},
): McpServer {
  const serverEnv = options.env ?? process.env;
  const server = new McpServer({
    name: 'swarm-orchestrator',
    version: '0.1.0',
  });

  const resolveContext = (explicitRepo?: string, explicitConfig?: string, explicitDb?: string) => {
    const baseCwd = explicitRepo ? resolve(explicitRepo) : options.repoRoot ? resolve(options.repoRoot) : process.cwd();
    const repoRoot = checkoutRoot(baseCwd);
    const configPath = explicitConfig
      ? resolve(repoRoot, explicitConfig)
      : options.configPath
        ? resolve(repoRoot, options.configPath)
        : existsSync(join(repoRoot, 'swarm.yaml'))
          ? join(repoRoot, 'swarm.yaml')
          : resolve(repositoryRoot(repoRoot), 'swarm.yaml');
    const config: SwarmConfig = existsSync(configPath)
      ? loadSwarmConfig(configPath)
      : parseSwarmConfig('version: 1\n');
    const dbPath = explicitDb
      ? resolveDbPath(explicitDb, repoRoot)
      : options.dbPath
        ? resolveDbPath(options.dbPath, repoRoot)
        : resolveDbPath(undefined, repoRoot);
    return { repoRoot, configPath, config, dbPath };
  };

  const resolveTargetRunId = (repoRoot: string, dbPath: string, explicitRunId?: string): string | undefined => {
    if (explicitRunId?.trim()) return explicitRunId.trim();
    const sessionRun = worktreeSession(repoRoot).runId;
    if (sessionRun) return sessionRun;
    if (dbPath === ':memory:' || existsSync(dbPath)) {
      const db = openBlackboardDb(dbPath);
      try {
        return new ProcessRegistry(db).getLatestRun()?.runId;
      } finally {
        db.close();
      }
    }
    return undefined;
  };

  const loadGateForRun = (
    repoRoot: string,
    dbPath: string,
    config: SwarmConfig,
    explicitRunId?: string,
  ): { runId: string; gate: MergeGateState } => {
    let runId = explicitRunId?.trim() || worktreeSession(repoRoot).runId;
    let gate: MergeGateState | undefined;
    if (dbPath === ':memory:' || existsSync(dbPath)) {
      const db = openBlackboardDb(dbPath);
      try {
        runId ??= new ProcessRegistry(db).getLatestRun()?.runId;
        if (runId) {
          gate = loadMergeGateState(db, runId, config);
        }
      } finally {
        db.close();
      }
    }
    if (!runId) {
      throw new Error('No target run found. Specify run_id or run swarm_run first.');
    }
    return {
      runId,
      gate: gate ?? {
        policy: mergePolicyFromConfig(config),
        reviews: [],
        openEscalations: 0,
        recordedResults: [],
      },
    };
  };

  const guardOrError = () => {
    const status = checkRecursionGuard(serverEnv);
    if (status.blocked) {
      return jsonToolResponse({ ok: false, error: status.reason }, true);
    }
    return null;
  };

  const resolveSwarmExecutionConfig = async (
    ctx: { config: SwarmConfig },
    input: {
      models?: string[] | Record<string, string>;
      useLastRoster?: boolean;
      agents?: string[];
    },
  ): Promise<{
    config: SwarmConfig;
    agentNames?: string[];
    rosterEntries?: RosterEntry[];
  }> => {
    if (Array.isArray(input.models)) {
      const discovery = await discoverAllInstalledModelsCached({ env: serverEnv });
      const entries = resolveRosterSpecs(input.models, discovery);
      const built = buildAdHocSwarmConfig(ctx.config, entries);
      return {
        config: built.config,
        agentNames: built.agentNames,
        rosterEntries: entries,
      };
    }
    if (input.useLastRoster) {
      const history = loadRosterHistory({ env: serverEnv });
      if (!history.lastUsed) {
        throw new Error(
          'No previous swarm model lineup saved. Call swarm_roster_options and pass models.',
        );
      }
      const entries = history.lastUsed.entries;
      const built = buildAdHocSwarmConfig(ctx.config, entries);
      return {
        config: built.config,
        agentNames: built.agentNames,
        rosterEntries: entries,
      };
    }
    if (input.models) {
      return {
        config: applyModelOverrides(ctx.config, { models: input.models }),
        agentNames: input.agents,
      };
    }
    return {
      config: ctx.config,
      agentNames: input.agents,
    };
  };

  server.registerTool(
    'swarm_roster_options',
    {
      description:
        'List disk-cached discovered models across installed CLIs, ready-to-pick presets, and the last used / recent model lineups for prompting which models to plug into a swarm.',
      inputSchema: {
        host: z
          .enum(['claude', 'agy', 'codex', 'gemini', 'standalone'])
          .optional()
          .describe('Host CLI calling the swarm (places external models before the host CLI).'),
        refresh: z
          .boolean()
          .optional()
          .describe('Bypass the disk model cache and re-query installed CLIs.'),
        repo_root: z.string().optional().describe('Optional repository path override.'),
        config_path: z.string().optional().describe('Optional path to swarm.yaml.'),
      },
    },
    async ({ host, refresh, repo_root, config_path }) => {
      try {
        resolveContext(repo_root, config_path);
        const discovery = await discoverAllInstalledModelsCached({
          env: serverEnv,
          refresh,
        });
        const history = loadRosterHistory({ env: serverEnv });
        const { availableModels, presets } = buildRosterOptions({
          host,
          discovery,
          history,
        });
        return jsonToolResponse({
          ok: true,
          host: host ?? 'standalone',
          fromCache: discovery.fromCache,
          cacheUpdatedAt: discovery.updatedAt,
          installedClis: discovery.installedClis,
          lastUsed: history.lastUsed,
          recentRosters: history.recent,
          presets,
          availableModels,
        });
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    'swarm_plan',
    {
      description:
        'Plan a task via SwarmCLI triage and dry-run planning without spawning agent CLIs or modifying files.',
      inputSchema: {
        prompt: z.string().min(1).describe('Task prompt to triage and plan.'),
        mode: z.enum(['auto', 'solo', 'swarm']).optional().describe('Override triage mode.'),
        agents: z.array(z.string().min(1)).optional().describe('Explicit subset of agent names for a swarm.'),
        agent: z.string().min(1).optional().describe('Explicit solo agent name.'),
        model: z.string().optional().describe('Optional one-off model override for solo route (use "default" to clear).'),
        models: z
          .union([z.array(z.string().min(1)).min(1), z.record(z.string().min(1), z.string())])
          .optional()
          .describe('Array of models/CLIs to plug into an ad-hoc swarm, or per-agent model overrides.'),
        use_last_roster: z
          .boolean()
          .optional()
          .describe('Reuse the most recently used multi-model swarm lineup.'),
        driver: z.enum(['auto', 'acp', 'pty']).optional().describe('Override agent driver mode.'),
        repo_root: z.string().optional().describe('Optional repository path override.'),
        config_path: z.string().optional().describe('Optional path to swarm.yaml.'),
      },
    },
    async ({ prompt, mode, agents, agent, model, models, use_last_roster, driver, repo_root, config_path }) => {
      try {
        const ctx = resolveContext(repo_root, config_path);
        const {
          config: effectiveConfig,
          agentNames: resolvedAgents,
          rosterEntries,
        } = await resolveSwarmExecutionConfig(ctx, {
          models,
          useLastRoster: use_last_roster,
          agents,
        });
        const adHocMode = Array.isArray(models) || Boolean(use_last_roster);
        const decision = triageTask({
          query: prompt,
          config: effectiveConfig,
          explicitSwarmFlag: adHocMode || mode === 'swarm',
          explicitAgents: resolvedAgents,
          explicitSoloAgent:
            !adHocMode && mode === 'solo'
              ? agent ?? effectiveConfig.default_agent
              : agent,
        });

        if (!adHocMode && decision.route === 'solo' && mode !== 'swarm') {
          const baseSelected = soloAgent(effectiveConfig, decision.suggestedAgents[0]);
          const selected =
            model !== undefined
              ? { ...baseSelected, model: normalizeModelSetting(model) }
              : baseSelected;
          const args = soloArgs(selected, decision.prompt, '');
          return jsonToolResponse({
            ok: true,
            route: 'solo',
            decision,
            plan: {
              agent: selected.name,
              cli: selected.cli,
              model: selected.model ?? null,
              executable: executablePath(selected.cli, ctx.repoRoot),
              args,
              permissions: selected.permissions,
              cwd: ctx.repoRoot,
            },
          });
        }

        const runner = new SwarmRunner({
          repoRoot: ctx.repoRoot,
          config: effectiveConfig,
          dbPath: ctx.dbPath,
        });
        const plan = runner.planRun({
          prompt: decision.prompt,
          agentNames:
            resolvedAgents && resolvedAgents.length > 0
              ? resolvedAgents
              : decision.suggestedAgents,
          driverOverride: driver,
        });
        return jsonToolResponse({
          ok: true,
          route: 'swarm',
          ...(rosterEntries ? { roster: rosterEntries } : {}),
          decision,
          plan,
        });
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    'swarm_run',
    {
      description:
        'Execute a multi-agent collaborative SwarmCLI run across isolated Git worktrees (using either ad-hoc selected models or swarm.yaml agents) and return a full handoff summary, outputs, blackboard learnings/reviews, and diff status. Refuses recursive calls from inside a worker.',
      inputSchema: {
        prompt: z.string().min(1).describe('Task prompt for the multi-agent team.'),
        agents: z.array(z.string().min(1)).optional().describe('Subset of configured agents to launch.'),
        models: z
          .union([z.array(z.string().min(1)).min(1), z.record(z.string().min(1), z.string())])
          .optional()
          .describe('Direct list of models/CLIs for an ad-hoc multi-model swarm (no swarm.yaml required), or per-agent model overrides.'),
        use_last_roster: z
          .boolean()
          .optional()
          .describe('Reuse the most recently used multi-model swarm lineup.'),
        driver: z.enum(['auto', 'acp', 'pty']).optional().describe('Driver mode override.'),
        keep_worktrees: z.boolean().optional().describe('Keep temporary agent worktrees after run completes.'),
        dry_run: z.boolean().optional().describe('If true, return the planned worktrees/args without launching CLIs.'),
        run_id: z.string().optional().describe('Optional explicit run ID.'),
        repo_root: z.string().optional().describe('Optional repository path override.'),
        config_path: z.string().optional().describe('Optional path to swarm.yaml.'),
        db_path: z.string().optional().describe('Optional path to SQLite blackboard DB.'),
      },
    },
    async ({ prompt, agents, models, use_last_roster, driver, keep_worktrees, dry_run, run_id, repo_root, config_path, db_path }) => {
      const blocked = guardOrError();
      if (blocked) return blocked;

      try {
        const ctx = resolveContext(repo_root, config_path, db_path);
        const {
          config: effectiveConfig,
          agentNames: resolvedAgents,
          rosterEntries,
        } = await resolveSwarmExecutionConfig(ctx, {
          models,
          useLastRoster: use_last_roster,
          agents,
        });
        const runner = new SwarmRunner({
          repoRoot: ctx.repoRoot,
          config: effectiveConfig,
          dbPath: ctx.dbPath,
          runId: run_id,
        });

        if (dry_run) {
          const plan = runner.planRun({
            prompt,
            agentNames: resolvedAgents,
            driverOverride: driver,
          });
          return jsonToolResponse({
            ok: true,
            dryRun: true,
            ...(rosterEntries ? { roster: rosterEntries } : {}),
            plan,
          });
        }

        const selectedNames =
          resolvedAgents && resolvedAgents.length > 0
            ? resolvedAgents
            : Object.keys(effectiveConfig.agents);
        checkLaunchTrust(ctx.repoRoot, effectiveConfig, selectedNames, true);
        if (rosterEntries) {
          recordRosterSelection(rosterEntries, { env: serverEnv });
        }

        const result = await runner.run({
          prompt,
          agentNames: resolvedAgents,
          driverOverride: driver,
          keepWorktrees: keep_worktrees,
        });

        return jsonToolResponse({
          ok: result.agents.every((a) => !a.error && a.exit.code === 0),
          runId: result.runId,
          dbPath: result.dbPath,
          worktreesCleaned: result.worktreesCleaned,
          ...(rosterEntries ? { roster: rosterEntries } : {}),
          handoffSummary: buildSwarmHandoffSummary({
            config: effectiveConfig,
            result,
          }),
          agents: result.agents.map((agent) => {
            const cfg = effectiveConfig.agents[agent.agentName];
            const out = summarizeAgentOutput(agent.output);
            return {
              agentName: agent.agentName,
              cli: cfg?.cli ?? null,
              model: cfg?.model ?? null,
              driverKind: agent.driverKind,
              branch: agent.worktree.branch,
              worktreePath: agent.worktree.path,
              changedFiles: agent.diff.changedFiles,
              diffStat: agent.diff.stat,
              exitCode: agent.exit.code,
              signal: agent.exit.signal,
              output: out.text,
              outputTruncated: out.truncated,
              error: agent.error,
            };
          }),
          boardTotals: result.board.totals,
          learnings: result.board.learnings.map((l) => ({
            id: l.id,
            agentId: l.agentId,
            category: l.category,
            note: l.note,
            files: l.files,
            createdAt: l.createdAt,
          })),
          reviews: result.board.reviews.map((r) => ({
            id: r.id,
            requesterAgent: r.requesterAgent,
            targetAgent: r.targetAgent,
            branch: r.branch,
            status: r.status,
            summary: r.summary,
            feedback: r.feedback,
            round: r.round,
            maxRounds: r.maxRounds,
          })),
          openEscalations: result.board.escalations.filter((e) => e.status === 'open'),
          unifiedDiff: result.unifiedDiff
            ? {
                readyToMerge: result.unifiedDiff.readyToMerge,
                overlappingFiles: result.unifiedDiff.overlappingFiles,
                blockReasons: result.unifiedDiff.blockReasons,
                warnings: result.unifiedDiff.warnings,
                combinedStat: result.unifiedDiff.combinedStat,
              }
            : undefined,
        });
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    'swarm_solo',
    {
      description:
        'Execute a single configured agent CLI cleanly in solo mode (without creating worktrees). Refuses recursive calls from inside a worker.',
      inputSchema: {
        prompt: z.string().min(1).describe('Task prompt for the solo agent.'),
        agent: z.string().optional().describe('Configured agent name (defaults to default_agent in swarm.yaml).'),
        model: z.string().optional().describe('Optional one-off model override (use "default" to clear).'),
        dry_run: z.boolean().optional().describe('If true, return the resolved command/args without running.'),
        repo_root: z.string().optional().describe('Optional repository path override.'),
        config_path: z.string().optional().describe('Optional path to swarm.yaml.'),
      },
    },
    async ({ prompt, agent, model, dry_run, repo_root, config_path }) => {
      const blocked = guardOrError();
      if (blocked) return blocked;

      try {
        const ctx = resolveContext(repo_root, config_path);
        const baseSelected = soloAgent(ctx.config, agent);
        const selected =
          model !== undefined
            ? { ...baseSelected, model: normalizeModelSetting(model) }
            : baseSelected;
        const args = soloArgs(selected, prompt, '');
        if (dry_run) {
          return jsonToolResponse({
            ok: true,
            dryRun: true,
            agent: selected.name,
            cli: selected.cli,
            model: selected.model ?? null,
            executable: executablePath(selected.cli, ctx.repoRoot),
            args,
            cwd: ctx.repoRoot,
          });
        }

        checkLaunchTrust(ctx.repoRoot, ctx.config, [selected.name]);
        const result = await runSolo(selected, prompt, '', true, ctx.repoRoot, {
          captureStderr: true,
        });
        return jsonToolResponse(
          {
            ok: result.code === 0 && !result.aborted,
            agent: selected.name,
            model: selected.model ?? null,
            code: result.code,
            aborted: result.aborted,
            output: result.output,
            stderr: result.stderr,
          },
          result.code !== 0,
        );
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    'swarm_list_models',
    {
      description:
        'List available models discovered across installed CLIs (model-first), active default model, and per-role SwarmCLI agent configs.',
      inputSchema: {
        refresh: z.boolean().optional().describe('Bypass the in-process cache and re-query the installed CLIs.'),
        repo_root: z.string().optional().describe('Optional repository path override.'),
        config_path: z.string().optional().describe('Optional path to swarm.yaml.'),
      },
    },
    async ({ refresh, repo_root, config_path }) => {
      try {
        const ctx = resolveContext(repo_root, config_path);
        const resolvedDefaultAgent = (() => {
          try {
            return resolveConfiguredAgentName(ctx.config);
          } catch {
            return null;
          }
        })();
        const unified = await discoverAllInstalledModels({ refresh, env: serverEnv });
        const uniqueAgentClis = [...new Set(Object.values(ctx.config.agents).map((cfg) => cfg.cli))];
        const extraClis = uniqueAgentClis.filter((cli) => !unified.byCli[cli]);
        const extraDiscovered = await Promise.all(
          extraClis.map((cli) => discoverModelsForCli(cli, { refresh, env: serverEnv })),
        );
        const discoveredByCli = new Map(Object.entries(unified.byCli));
        extraClis.forEach((cli, idx) => discoveredByCli.set(cli, extraDiscovered[idx]!));

        const agents = Object.entries(ctx.config.agents).map(([name, cfg]) => {
          const info = discoveredByCli.get(cfg.cli);
          return {
            agentName: name,
            cli: cfg.cli,
            provider: normalizeProviderName(cfg.cli),
            model: cfg.model ?? null,
            permissions: cfg.permissions,
            availableModels: info?.models ?? [],
            modelSource: info?.source ?? 'none',
            ...(info?.error ? { discoveryError: info.error } : {}),
          };
        });
        return jsonToolResponse({
          ok: true,
          configPath: ctx.configPath,
          configExists: existsSync(ctx.configPath),
          defaultAgent: ctx.config.default_agent,
          resolvedDefaultAgent,
          installedClis: unified.installedClis,
          availableModels: unified.choices,
          agents,
        });
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    'swarm_set_model',
    {
      description:
        'Set or clear the active model (model-first via model + cli or cli:model, or per-role via agent) and/or switch default_agent in swarm.yaml.',
      inputSchema: {
        agent: z.string().min(1).optional().describe('Configured role name to update (omit for model-first default selection).'),
        cli: z.string().min(1).optional().describe('CLI harness for model-first selection (claude|codex|agy|gemini).'),
        model: z.union([z.string(), z.null()]).optional().describe('Model identifier (or cli:model), or null/"default" to clear back to CLI default.'),
        default_agent: z.string().min(1).optional().describe('Optional new default_agent name or CLI name.'),
        persist: z.boolean().optional().describe('Persist changes to swarm.yaml (default true).'),
        repo_root: z.string().optional().describe('Optional repository path override.'),
        config_path: z.string().optional().describe('Optional path to swarm.yaml.'),
      },
    },
    async ({ agent, cli, model, default_agent, persist = true, repo_root, config_path }) => {
      try {
        if (model === undefined && default_agent === undefined && cli === undefined) {
          throw new Error('Specify model, cli, and/or default_agent.');
        }
        const ctx = resolveContext(repo_root, config_path);
        const qualified = typeof model === 'string' ? parseQualifiedModelInput(model) : undefined;
        const effectiveCli = cli ?? qualified?.cli;
        const effectiveModel = qualified ? qualified.model : model;

        let targetAgent = agent;
        let updateCliValue: string | undefined;
        let nextDefaultAgent = default_agent;
        if (!agent && effectiveCli) {
          const target = resolveTargetForCliModel(ctx.config, effectiveCli);
          targetAgent = target.agentName;
          if (target.updateCli) updateCliValue = effectiveCli;
          nextDefaultAgent ??= target.agentName;
        } else if (cli && agent) {
          updateCliValue = cli;
        }

        let nextConfig: SwarmConfig;
        let resolvedAgent: string | undefined;
        if (persist) {
          const updated = updateSwarmConfigFile(ctx.configPath, {
            agent: targetAgent,
            ...(updateCliValue ? { cli: updateCliValue } : {}),
            model: effectiveModel,
            defaultAgent: nextDefaultAgent,
            createIfMissing: true,
          });
          nextConfig = updated.config;
          resolvedAgent = updated.resolvedAgent;
        } else {
          nextConfig = applyModelOverrides(ctx.config, {
            agent: targetAgent,
            ...(updateCliValue ? { cli: updateCliValue } : {}),
            model: effectiveModel,
            defaultAgent: nextDefaultAgent,
          });
          if (effectiveModel !== undefined || targetAgent !== undefined || updateCliValue !== undefined) {
            resolvedAgent = resolveConfiguredAgentName(nextConfig, targetAgent);
          }
        }
        const agents = Object.entries(nextConfig.agents).map(([name, cfg]) => ({
          agentName: name,
          cli: cfg.cli,
          model: cfg.model ?? null,
          permissions: cfg.permissions,
        }));
        return jsonToolResponse({
          ok: true,
          persisted: persist,
          configPath: ctx.configPath,
          defaultAgent: nextConfig.default_agent,
          resolvedAgent: resolvedAgent ?? null,
          cli: resolvedAgent ? (nextConfig.agents[resolvedAgent]?.cli ?? null) : null,
          model: resolvedAgent ? (nextConfig.agents[resolvedAgent]?.model ?? null) : null,
          agents,
        });
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    'swarm_board',
    {
      description:
        'Read the current Swarm Blackboard state (claims, learnings, reviews, escalations) for a run.',
      inputSchema: {
        run_id: z.string().optional().describe('Run ID (defaults to latest run or "default").'),
        offset: z.number().int().nonnegative().optional(),
        limit: z.number().int().positive().max(500).optional(),
        repo_root: z.string().optional(),
        db_path: z.string().optional(),
      },
    },
    async ({ run_id, offset, limit, repo_root, db_path }) => {
      try {
        const ctx = resolveContext(repo_root, undefined, db_path);
        const targetRunId = resolveTargetRunId(ctx.repoRoot, ctx.dbPath, run_id) ?? 'default';
        if (ctx.dbPath !== ':memory:' && !existsSync(ctx.dbPath)) {
          return jsonToolResponse({ ok: false, error: `No blackboard database at ${ctx.dbPath}` }, true);
        }
        const db = openBlackboardDb(ctx.dbPath);
        try {
          const snapshot = new BlackboardService(db, targetRunId).readBoard({ offset, limit });
          return jsonToolResponse({ ok: true, dbPath: ctx.dbPath, ...snapshot });
        } finally {
          db.close();
        }
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    'swarm_diff',
    {
      description:
        'Inspect unified cross-agent worktree diffs, file overlaps, and merge readiness for a run.',
      inputSchema: {
        run_id: z.string().optional().describe('Target run ID (defaults to latest recorded run).'),
        include_patch: z.boolean().optional().describe('Include full unified patch text (default false to keep responses compact).'),
        repo_root: z.string().optional(),
        config_path: z.string().optional(),
        db_path: z.string().optional(),
      },
    },
    async ({ run_id, include_patch = false, repo_root, config_path, db_path }) => {
      try {
        const ctx = resolveContext(repo_root, config_path, db_path);
        const { runId, gate } = loadGateForRun(ctx.repoRoot, ctx.dbPath, ctx.config, run_id);
        const summary = await buildUnifiedDiff({ repoRoot: ctx.repoRoot, runId, gate });
        if (include_patch) {
          return jsonToolResponse({ ok: true, ...summary });
        }
        return jsonToolResponse({
          ok: true,
          runId: summary.runId,
          repoRoot: summary.repoRoot,
          readyToMerge: summary.readyToMerge,
          overlappingFiles: summary.overlappingFiles,
          combinedStat: summary.combinedStat,
          blockReasons: summary.blockReasons,
          warnings: summary.warnings,
          agents: summary.agents.map((a) => ({
            agentName: a.agentName,
            branch: a.branch,
            worktreePath: a.worktreePath,
            changedFiles: a.changedFiles,
            stat: a.stat,
            revision: a.revision,
            verificationPassed: a.verificationPassed,
            reviewApproved: a.reviewApproved,
            eligibleToMerge: a.eligibleToMerge,
            blockReasons: a.blockReasons,
            warnings: a.warnings,
          })),
        });
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    'swarm_verify',
    {
      description:
        'Run configured swarm.yaml verify.commands inside a run worktrees and record verification revisions.',
      inputSchema: {
        run_id: z.string().optional().describe('Target run ID (defaults to latest recorded run).'),
        repo_root: z.string().optional(),
        config_path: z.string().optional(),
        db_path: z.string().optional(),
      },
    },
    async ({ run_id, repo_root, config_path, db_path }) => {
      try {
        const ctx = resolveContext(repo_root, config_path, db_path);
        if (ctx.config.verify.commands.length === 0) {
          return jsonToolResponse({ ok: false, error: 'No verify.commands configured in swarm.yaml' }, true);
        }
        checkLaunchTrust(ctx.repoRoot, ctx.config, Object.keys(ctx.config.agents), true);
        const targetRunId = resolveTargetRunId(ctx.repoRoot, ctx.dbPath, run_id);
        if (!targetRunId) {
          return jsonToolResponse({ ok: false, error: 'Specify run_id or create a run before verifying.' }, true);
        }

        const results = await new GitWorktreeManager({ repoRoot: ctx.repoRoot }).withRunLock(
          targetRunId,
          async () => {
            const summary = await buildUnifiedDiff({ repoRoot: ctx.repoRoot, runId: targetRunId });
            const verified: Array<WorktreeVerificationResult & { revision: string; branch: string }> = [];
            for (const agent of summary.agents) {
              if (!existsSync(agent.worktreePath) || agent.patch.length === 0) {
                continue;
              }
              const verification = await runWorktreeVerification({
                agentName: agent.agentName,
                worktreePath: agent.worktreePath,
                repoRoot: ctx.repoRoot,
                commands: ctx.config.verify.commands,
                timeoutMs: ctx.config.verify.timeout_ms,
                passEnv: ctx.config.verify.env,
              });
              const after = await new GitWorktreeManager({ repoRoot: ctx.repoRoot }).getWorktreeDiff(
                agent.worktreePath,
              );
              verified.push({
                ...verification,
                revision: patchRevision(after.patch, after.patchEncoding),
                branch: agent.branch,
              });
            }
            return verified;
          },
        );

        if (ctx.dbPath !== ':memory:') {
          const db = openBlackboardDb(ctx.dbPath);
          try {
            const registry = new ProcessRegistry(db);
            for (const item of results) {
              registry.recordVerification({
                runId: targetRunId,
                agentId: item.agentName,
                branch: item.branch,
                passed: item.passed,
                summary: item.summary,
                verifiedSha256: item.revision,
              });
            }
          } finally {
            db.close();
          }
        }

        const allPassed = results.length > 0 && results.every((item) => item.passed);
        return jsonToolResponse({ ok: allPassed, runId: targetRunId, results }, !allPassed);
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    'swarm_merge',
    {
      description:
        'Pre-check or apply verified worktree diffs onto the active branch. Defaults to dry_run=true; applying changes requires dry_run=false and confirm=true.',
      inputSchema: {
        run_id: z.string().optional().describe('Target run ID (defaults to latest recorded run).'),
        dry_run: z.boolean().optional().describe('Preview merge eligibility and conflicts without modifying git state (default true).'),
        confirm: z.boolean().optional().describe('Required true when dry_run=false to apply patches to the working tree.'),
        force: z.boolean().optional().describe('Bypass merge gate blockers (still rejects overlapping files).'),
        commit: z.boolean().optional().describe('Commit merged files after applying.'),
        message: z.string().optional().describe('Commit message when commit=true.'),
        keep_worktrees: z.boolean().optional().describe('Keep worktrees after merge instead of cleaning up.'),
        delete_branches: z.boolean().optional().describe('Delete temporary swarm/* branches on cleanup.'),
        repo_root: z.string().optional(),
        config_path: z.string().optional(),
        db_path: z.string().optional(),
      },
    },
    async ({
      run_id,
      dry_run = true,
      confirm = false,
      force = false,
      commit = false,
      message,
      keep_worktrees = false,
      delete_branches = false,
      repo_root,
      config_path,
      db_path,
    }) => {
      try {
        if (!dry_run && !confirm) {
          return jsonToolResponse(
            {
              ok: false,
              error: 'Refusing to mutate the checkout without confirm=true. Run with dry_run=true first to preview, then pass dry_run=false and confirm=true after operator approval.',
            },
            true,
          );
        }
        const ctx = resolveContext(repo_root, config_path, db_path);
        const { runId, gate } = loadGateForRun(ctx.repoRoot, ctx.dbPath, ctx.config, run_id);
        const summary = await buildUnifiedDiff({ repoRoot: ctx.repoRoot, runId, gate });
        const result = await applyMergeGate({
          repoRoot: ctx.repoRoot,
          runId,
          summary,
          dryRun: dry_run,
          force,
          commit,
          commitMessage: message,
          cleanupWorktrees: !keep_worktrees,
          deleteBranches: delete_branches,
        });
        return jsonToolResponse(
          { ok: !result.blocked, warnings: summary.warnings, ...result },
          !dry_run && result.blocked,
        );
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    'swarm_doctor_status',
    {
      description:
        'Run Swarm Doctor diagnostics: inspect environment health, tracked agent PIDs, post-Ctrl+C orphans, stalls, loops, and abandoned claims.',
      inputSchema: {
        run_id: z.string().optional().describe('Target run ID (defaults to latest run).'),
        stall_seconds: z.number().positive().optional().describe('Silent stall threshold in seconds (default 60).'),
        repo_root: z.string().optional(),
        config_path: z.string().optional(),
        db_path: z.string().optional(),
      },
    },
    async ({ run_id, stall_seconds, repo_root, config_path, db_path }) => {
      try {
        const ctx = resolveContext(repo_root, config_path, db_path);
        const doctor = new SwarmDoctor({
          repoRoot: ctx.repoRoot,
          dbPath: ctx.dbPath,
          configPath: ctx.configPath,
          stallThresholdMs: stall_seconds !== undefined ? stall_seconds * 1000 : undefined,
        });
        const report = await doctor.status({ runId: run_id });
        return jsonToolResponse({ ok: true, ...report });
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    'swarm_doctor_control',
    {
      description:
        'Stop stuck agent processes ("stop") or repair stale claims/crashed runs/stalled agents ("fix"). Mutating actions require confirm=true.',
      inputSchema: {
        action: z.enum(['stop', 'fix']).describe('Recovery action to perform.'),
        target: z.string().optional().describe('For action="stop": agent name, PID, or "all".'),
        force: z.boolean().optional().describe('For action="stop": send SIGKILL if SIGTERM does not exit.'),
        release_claims: z.boolean().optional().describe('For action="stop": release active file claims held by stopped agents.'),
        dry_run: z.boolean().optional().describe('For action="fix": preview fixes without mutating (default true).'),
        confirm: z.boolean().optional().describe('Required true for action="stop" or action="fix" with dry_run=false.'),
        restart: z.string().optional().describe('For action="fix": restart one stalled agent in place.'),
        question_token: z.string().optional().describe('For action="fix": pending approval token from dry_run.'),
        answer: z.enum(['allow', 'deny']).optional().describe('For action="fix": approval answer for question_token.'),
        run_id: z.string().optional(),
        stall_seconds: z.number().positive().optional(),
        repo_root: z.string().optional(),
        config_path: z.string().optional(),
        db_path: z.string().optional(),
      },
    },
    async ({
      action,
      target,
      force = false,
      release_claims = false,
      dry_run = true,
      confirm = false,
      restart,
      question_token,
      answer,
      run_id,
      stall_seconds,
      repo_root,
      config_path,
      db_path,
    }) => {
      try {
        const ctx = resolveContext(repo_root, config_path, db_path);
        const doctor = new SwarmDoctor({
          repoRoot: ctx.repoRoot,
          dbPath: ctx.dbPath,
          configPath: ctx.configPath,
          stallThresholdMs: stall_seconds !== undefined ? stall_seconds * 1000 : undefined,
        });

        if (action === 'stop') {
          if (!target?.trim()) {
            return jsonToolResponse({ ok: false, error: 'action="stop" requires target (<agent|pid|all>).' }, true);
          }
          if (!confirm) {
            return jsonToolResponse(
              { ok: false, error: 'action="stop" requires confirm=true after operator approval.' },
              true,
            );
          }
          const results = await doctor.stop({
            target: target.trim(),
            runId: run_id,
            force,
            releaseClaims: release_claims,
          });
          const blocked = results.some((item) => item.action === 'refused_identity_mismatch');
          return jsonToolResponse({ ok: !blocked, results }, blocked);
        }

        if (!dry_run && !confirm) {
          return jsonToolResponse(
            {
              ok: false,
              error: 'action="fix" with dry_run=false requires confirm=true. Preview with dry_run=true first.',
            },
            true,
          );
        }

        const fixed = await doctor.fix({
          runId: run_id,
          dryRun: dry_run,
          restart,
          questionToken: question_token,
          answer,
        });
        return jsonToolResponse({ ok: true, ...fixed });
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  return server;
}

export async function startHostStdioMcpServer(
  options: StartHostStdioMcpServerOptions = {},
): Promise<{ server: McpServer }> {
  const server = createHostMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);

  let closed = false;
  const shutdown = async () => {
    if (closed) return;
    closed = true;
    await server.close();
  };

  process.once('SIGINT', () => {
    void shutdown().finally(() => process.exit(0));
  });
  process.once('SIGTERM', () => {
    void shutdown().finally(() => process.exit(0));
  });

  return { server };
}
