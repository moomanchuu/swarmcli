import { describe, expect, it } from 'vitest';
import { parseSwarmConfig } from '../src/config/schema.js';
import { parseSlashCommand, triageTask } from '../src/triage/router.js';

function makeConfig(mode: 'auto' | 'manual' = 'auto') {
  return parseSwarmConfig(
    JSON.stringify({
      version: 1,
      default_agent: 'architect',
      triage: { mode, max_review_rounds: 2 },
      agents: {
        architect: { cli: 'claude', role: 'Plan', permissions: 'read-only' },
        builder: { cli: 'codex', role: 'Build', permissions: 'read-write' },
        auditor: { cli: 'gemini', role: 'Audit', permissions: 'read-only' },
      },
    }),
  );
}

describe('parseSlashCommand', () => {
  it('parses all supported slash commands and falls back to prompt otherwise', () => {
    expect(parseSlashCommand('/swarm build auth')).toEqual({ kind: 'swarm', text: 'build auth' });
    expect(parseSlashCommand('/solo fix typo')).toEqual({ kind: 'solo', text: 'fix typo' });
    expect(parseSlashCommand('/model')).toEqual({ kind: 'model', args: [] });
    expect(parseSlashCommand('/model opus')).toEqual({ kind: 'model', args: ['opus'] });
    expect(parseSlashCommand('/model builder gpt-6.2-sol')).toEqual({
      kind: 'model',
      args: ['builder', 'gpt-6.2-sol'],
    });
    expect(parseSlashCommand('/doctor stop builder --force')).toEqual({
      kind: 'doctor',
      args: ['stop', 'builder', '--force'],
    });
    expect(parseSlashCommand('/board')).toEqual({ kind: 'board' });
    expect(parseSlashCommand('/approve perm-1')).toEqual({ kind: 'approve', id: 'perm-1' });
    expect(parseSlashCommand('/deny')).toEqual({ kind: 'deny', id: undefined });
    expect(parseSlashCommand('/resolve 3 Use JWT')).toEqual({
      kind: 'resolve',
      escalationId: 3,
      answer: 'Use JWT',
    });
    expect(parseSlashCommand('/clear')).toEqual({ kind: 'clear' });
    expect(parseSlashCommand('/help')).toEqual({ kind: 'help' });
    expect(parseSlashCommand('/exit')).toEqual({ kind: 'exit' });
    expect(parseSlashCommand('plain task')).toEqual({ kind: 'prompt', text: 'plain task' });
  });
});

describe('triageTask', () => {
  it('respects explicit /swarm, --swarm, --agents, /solo, and --agent overrides', () => {
    const manualConfig = makeConfig('manual');
    const autoConfig = makeConfig('auto');

    const slashSwarm = triageTask({
      query: '/swarm',
      lastTask: 'Refactor auth',
      config: manualConfig,
    });
    expect(slashSwarm.route).toBe('swarm');
    expect(slashSwarm.confidence).toBe('explicit');
    expect(slashSwarm.prompt).toBe('Refactor auth');
    expect(slashSwarm.suggestedAgents).toEqual(['architect', 'builder', 'auditor']);

    const flagSwarm = triageTask({
      query: 'Fix typo',
      explicitSwarmFlag: true,
      config: manualConfig,
    });
    expect(flagSwarm.route).toBe('swarm');

    const flagAgents = triageTask({
      query: 'Fix typo',
      explicitAgents: ['builder'],
      config: manualConfig,
    });
    expect(flagAgents.route).toBe('swarm');
    expect(flagAgents.suggestedAgents).toEqual(['builder']);

    const slashSolo = triageTask({
      query: '/solo refactor src/a.ts and src/b.ts',
      config: autoConfig,
    });
    expect(slashSolo.route).toBe('solo');
    expect(slashSolo.confidence).toBe('explicit');

    const flagSolo = triageTask({
      query: 'Refactor architecture end-to-end across src/a.ts and src/b.ts',
      explicitSoloAgent: 'architect',
      config: autoConfig,
    });
    expect(flagSolo.route).toBe('solo');
    expect(flagSolo.suggestedAgents).toEqual(['architect']);
  });

  it('stays solo in manual mode for complex prompts unless explicitly requested', () => {
    const manualConfig = makeConfig('manual');
    const decision = triageTask({
      query: 'Refactor src/auth/login.ts and src/api/routes.ts and run security audit',
      config: manualConfig,
    });
    expect(decision.route).toBe('solo');
    expect(decision.confidence).toBe('explicit');
  });

  it('auto-routes localized tasks to solo and multi-file complex tasks to swarm', () => {
    const autoConfig = makeConfig('auto');

    const typoDecision = triageTask({
      query: 'Fix typo in README.md',
      config: autoConfig,
    });
    expect(typoDecision.route).toBe('solo');
    expect(typoDecision.confidence).toBe('heuristic');
    expect(typoDecision.signals).toContain('solo:localized_keyword');

    const explainDecision = triageTask({
      query: 'Explain what does src/db/client.ts do',
      config: autoConfig,
    });
    expect(explainDecision.route).toBe('solo');

    const swarmDecision = triageTask({
      query:
        'Refactor src/auth/login.ts, src/api/routes.ts, and tests/auth.test.ts end-to-end with security audit and unit tests',
      config: autoConfig,
    });
    expect(swarmDecision.route).toBe('swarm');
    expect(swarmDecision.confidence).toBe('heuristic');
    expect(swarmDecision.signals.some((s) => s.startsWith('swarm:multi_path'))).toBe(true);
    expect(swarmDecision.signals.some((s) => s.startsWith('swarm:keywords'))).toBe(true);
  });
});

describe('slash command validation', () => {
  it('reports unknown and malformed commands instead of treating them as tasks', () => {
    expect(parseSlashCommand('/aprove perm-1')).toMatchObject({ kind: 'invalid', command: '/aprove' });
    expect(parseSlashCommand('/resolve 3')).toMatchObject({ kind: 'invalid', command: '/resolve' });
    expect(parseSlashCommand('/resolve abc yes')).toMatchObject({ kind: 'invalid' });
    expect(parseSlashCommand('/resolve 0 yes')).toMatchObject({ kind: 'invalid' });
    expect(parseSlashCommand('/resolve #3 Use JWT')).toEqual({ kind: 'resolve', escalationId: 3, answer: 'Use JWT' });
    // Leading paths remain prompts.
    expect(parseSlashCommand('/usr/bin/env is missing, fix the script')).toEqual({
      kind: 'prompt',
      text: '/usr/bin/env is missing, fix the script',
    });
  });

  it('refuses to send invalid or interactive-only commands to an agent', () => {
    const config = makeConfig('manual');
    expect(() => triageTask({ query: '/aprove', config })).toThrow(/Unknown command \/aprove/);
    expect(() => triageTask({ query: '/resolve 3', config })).toThrow(/Usage: \/resolve/);
    expect(() => triageTask({ query: '/board', config })).toThrow(/only available in the swarm TUI/);
    expect(triageTask({ query: '/solo /tmp is full', config }).prompt).toBe('/tmp is full');
  });

  it('does not count dates or ratios as file paths', () => {
    const decision = triageTask({
      query: 'Summarize the 2024/01/02 and 2024/02/03 incidents',
      config: makeConfig('auto'),
    });
    expect(decision.signals.some((s) => s.startsWith('swarm:multi_path'))).toBe(false);
  });
});
