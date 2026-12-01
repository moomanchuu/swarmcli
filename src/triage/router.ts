import type { SwarmConfig } from '../config/schema.js';

export type TriageRoute = 'solo' | 'swarm';
export type TriageConfidence = 'explicit' | 'heuristic';

export interface TriageDecision {
  route: TriageRoute;
  reason: string;
  confidence: TriageConfidence;
  prompt: string;
  suggestedAgents: string[];
  signals: string[];
}

export interface TriageOptions {
  query: string;
  config: SwarmConfig;
  explicitSwarmFlag?: boolean;
  explicitAgents?: string[];
  explicitSoloAgent?: string;
  lastTask?: string;
}

export type SlashCommand =
  | { kind: 'swarm'; text: string }
  | { kind: 'solo'; text: string }
  | { kind: 'model'; args: string[] }
  | { kind: 'doctor'; args: string[] }
  | { kind: 'board' }
  | { kind: 'diff' }
  | { kind: 'approve'; id?: string }
  | { kind: 'deny'; id?: string }
  | { kind: 'resolve'; escalationId: number; answer: string }
  | { kind: 'clear' }
  | { kind: 'help' }
  | { kind: 'exit' }
  | { kind: 'invalid'; command: string; message: string }
  | { kind: 'prompt'; text: string };

/** Command word: a slash followed by a name without further path separators. */
const COMMAND_HEAD_RE = /^\/[a-z][\w-]*$/i;

const SOLO_KEYWORDS_RE =
  /\b(typo|rename|explain|what does|how does|comment|docstring|one-line|single line|spelling|formatting)\b/i;

const SWARM_KEYWORDS_RE =
  /\b(refactor|migrate|architecture|end-to-end|security audit|cross-model|review and test|implement|multiple files|frontend and backend|full[- ]stack|across the codebase|audit and fix)\b/gi;

const FILE_OR_DIR_TOKEN_RE =
  /(?:^|\s)([a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+|[a-zA-Z0-9._-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|json|yaml|yml|md|sql|sh))\b/g;

export function parseSlashCommand(raw: string): SlashCommand {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/')) {
    return { kind: 'prompt', text: trimmed };
  }

  const spaceIdx = trimmed.search(/\s/);
  const head = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const rest = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim();

  switch (head) {
    case '/swarm':
      return { kind: 'swarm', text: rest };
    case '/solo':
      return { kind: 'solo', text: rest };
    case '/model':
      return {
        kind: 'model',
        args: rest ? rest.split(/\s+/).filter(Boolean) : [],
      };
    case '/doctor':
      return {
        kind: 'doctor',
        args: rest ? rest.split(/\s+/).filter(Boolean) : [],
      };
    case '/board':
      return { kind: 'board' };
    case '/diff':
      return { kind: 'diff' };
    case '/approve':
      return { kind: 'approve', id: rest || undefined };
    case '/deny':
      return { kind: 'deny', id: rest || undefined };
    case '/resolve': {
      const parts = rest.split(/\s+/).filter(Boolean);
      const rawId = (parts[0] ?? '').replace(/^#/, '');
      const id = /^\d+$/.test(rawId) ? Number(rawId) : NaN;
      const answer = parts.slice(1).join(' ').trim();
      if (!Number.isSafeInteger(id) || id <= 0 || !answer) {
        return {
          kind: 'invalid',
          command: head,
          message: 'Usage: /resolve <escalation-id> <answer> (for example: /resolve 3 Use JWT)',
        };
      }
      return { kind: 'resolve', escalationId: id, answer };
    }
    case '/clear':
      return { kind: 'clear' };
    case '/help':
      return { kind: 'help' };
    case '/exit':
    case '/quit':
      return { kind: 'exit' };
    default:
      // Text such as "/usr/bin/env is missing" is a prompt, not a command.
      if (!COMMAND_HEAD_RE.test(head)) {
        return { kind: 'prompt', text: trimmed };
      }
      return {
        kind: 'invalid',
        command: head,
        message: `Unknown command ${head}. Type /help for commands; to send text starting with "/", use /solo <text> or /swarm <text>.`,
      };
  }
}

function collectDistinctPaths(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(FILE_OR_DIR_TOKEN_RE)) {
    const token = match[1]?.trim();
    // Dates, versions and ratios such as 2024/01/02 or 1/2 are not paths.
    if (token && /[a-z]/i.test(token)) {
      found.add(token);
    }
  }
  return [...found];
}

/**
 * Layer 1 front-door router evaluating whether a prompt should run solo with
 * `default_agent` or fan out into an isolated multi-agent swarm.
 */
export function triageTask(options: TriageOptions): TriageDecision {
  const allAgentNames = Object.keys(options.config.agents);
  const parsed = parseSlashCommand(options.query);

  if (parsed.kind === 'invalid') {
    throw new Error(parsed.message);
  }
  if (parsed.kind !== 'swarm' && parsed.kind !== 'solo' && parsed.kind !== 'prompt') {
    // Interactive-only commands must never be sent to an agent as task text.
    throw new Error(`${options.query.trim().split(/\s+/)[0]} is only available in the swarm TUI.`);
  }

  if (parsed.kind === 'swarm') {
    const prompt = parsed.text || options.lastTask?.trim() || '';
    return {
      route: 'swarm',
      confidence: 'explicit',
      reason: 'Explicit /swarm command',
      prompt,
      suggestedAgents:
        options.explicitAgents && options.explicitAgents.length > 0
          ? options.explicitAgents
          : allAgentNames,
      signals: ['slash:/swarm'],
    };
  }

  if (parsed.kind === 'solo') {
    const prompt = parsed.text || options.lastTask?.trim() || '';
    return {
      route: 'solo',
      confidence: 'explicit',
      reason: 'Explicit /solo command',
      prompt,
      suggestedAgents: [options.explicitSoloAgent ?? options.config.default_agent],
      signals: ['slash:/solo'],
    };
  }

  const prompt = options.query.trim();

  if (options.explicitAgents && options.explicitAgents.length > 0) {
    return {
      route: 'swarm',
      confidence: 'explicit',
      reason: `Explicit agent selection (${options.explicitAgents.join(', ')})`,
      prompt,
      suggestedAgents: options.explicitAgents,
      signals: ['flag:--agents'],
    };
  }

  if (options.explicitSwarmFlag) {
    return {
      route: 'swarm',
      confidence: 'explicit',
      reason: 'Explicit --swarm flag',
      prompt,
      suggestedAgents: allAgentNames,
      signals: ['flag:--swarm'],
    };
  }

  if (options.explicitSoloAgent) {
    return {
      route: 'solo',
      confidence: 'explicit',
      reason: `Explicit solo agent (${options.explicitSoloAgent})`,
      prompt,
      suggestedAgents: [options.explicitSoloAgent],
      signals: ['flag:--agent'],
    };
  }

  if (options.config.triage.mode === 'manual') {
    return {
      route: 'solo',
      confidence: 'explicit',
      reason: 'triage.mode is "manual" (use /swarm or --swarm to start the team)',
      prompt,
      suggestedAgents: [options.config.default_agent],
      signals: ['config:manual'],
    };
  }

  if (allAgentNames.length < 2) {
    return {
      route: 'solo',
      confidence: 'explicit',
      reason: 'Fewer than 2 agents configured',
      prompt,
      suggestedAgents: [options.config.default_agent],
      signals: ['config:single_agent'],
    };
  }

  // Heuristic auto-triage evaluation
  const signals: string[] = [];
  let soloScore = 0;
  let swarmScore = 0;

  if (prompt.length < 80 && SOLO_KEYWORDS_RE.test(prompt)) {
    soloScore += 2;
    signals.push('solo:localized_keyword');
  } else if (prompt.length < 40 && !prompt.includes('\n')) {
    soloScore += 1;
    signals.push('solo:short_prompt');
  }

  const swarmKeywordMatches = prompt.match(SWARM_KEYWORDS_RE) ?? [];
  if (swarmKeywordMatches.length > 0) {
    swarmScore += Math.min(3, swarmKeywordMatches.length * 2);
    signals.push(`swarm:keywords(${swarmKeywordMatches.slice(0, 3).join(',')})`);
  }

  const paths = collectDistinctPaths(prompt);
  if (paths.length >= 2) {
    swarmScore += 2;
    signals.push(`swarm:multi_path(${paths.length})`);
  }

  const bulletLines = prompt
    .split('\n')
    .filter((line) => /^\s*(?:[-*]|\d+\.)\s+/.test(line)).length;
  const clauses = prompt.split(/[;\n]+|\band\b/i).filter((c) => c.trim().length > 0).length;
  if (bulletLines >= 2 || clauses >= 3 || prompt.length >= 220) {
    swarmScore += 1;
    signals.push('swarm:multi_part');
  }

  if (swarmScore >= 2 && swarmScore > soloScore) {
    return {
      route: 'swarm',
      confidence: 'heuristic',
      reason: `Auto-triage selected swarm (${signals.join(', ')})`,
      prompt,
      suggestedAgents: allAgentNames,
      signals,
    };
  }

  return {
    route: 'solo',
    confidence: 'heuristic',
    reason:
      signals.length > 0
        ? `Auto-triage stayed solo (${signals.join(', ')})`
        : 'Auto-triage stayed solo (localized or single-step task)',
    prompt,
    suggestedAgents: [options.config.default_agent],
    signals: signals.length > 0 ? signals : ['solo:default'],
  };
}
