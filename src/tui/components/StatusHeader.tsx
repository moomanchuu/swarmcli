import { basename } from 'node:path';
import { Box, Text } from 'ink';
import { resolveConfiguredAgentName } from '../../config/schema.js';
import type { TuiState, TuiViewMode } from '../state.js';
import { sanitizeTerminalText as clean } from '../sanitize.js';

export interface StatusHeaderProps {
  state: TuiState;
}

export function StatusHeader({ state }: StatusHeaderProps) {
  const workingCount = state.agents.filter((a) => a.status === 'working').length;
  const blockedCount = state.agents.filter((a) => a.status === 'blocked').length;
  const reviewingCount = state.agents.filter((a) => a.status === 'reviewing').length;
  const doneCount = state.agents.filter((a) => a.status === 'completed').length;

  const defaultSummary = (() => {
    try {
      const name = resolveConfiguredAgentName(state.config);
      const agent = state.config.agents[name];
      const model = agent?.model ?? 'default';
      return agent ? `${model} [${agent.cli}]` : name;
    } catch {
      return state.config.default_agent;
    }
  })();

  const tabs: Array<{ mode: TuiViewMode; label: string }> = [
    { mode: 'dashboard', label: 'Dashboard' },
    { mode: 'diff', label: 'Diff' },
    { mode: 'blackboard', label: 'Board' },
    { mode: 'inbox', label: `Inbox(${state.inbox.length})` },
    { mode: 'models', label: 'Models' },
    { mode: 'doctor', label: 'Doctor' },
  ];

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="cyan"
      paddingX={1}
    >
      <Box justifyContent="space-between">
        <Box gap={1}>
          <Box flexShrink={0}>
            <Text bold color="cyan">
              SWARM
            </Text>
          </Box>
          <Text dimColor wrap="truncate-end">
            {basename(state.repoRoot)}
          </Text>
        </Box>
        <Box gap={2} flexShrink={0}>
          <Text color={state.runPhase === 'idle' ? 'gray' : 'green'}>
            [{state.runPhase.toUpperCase()}]
          </Text>
          <Text dimColor>model:{clean(defaultSummary)}</Text>
          <Text dimColor>triage:{state.config.triage.mode}</Text>
        </Box>
      </Box>
      <Box justifyContent="space-between">
        <Box gap={2} flexShrink={0}>
          <Text color="green">working:{workingCount}</Text>
          <Text color={blockedCount > 0 ? 'yellow' : 'gray'}>
            blocked:{blockedCount}
          </Text>
          <Text color="magenta">reviewing:{reviewingCount}</Text>
          <Text color="blue">done:{doneCount}</Text>
          <Text color={state.inbox.length > 0 ? 'red' : 'gray'} bold={state.inbox.length > 0}>
            inbox:{state.inbox.length}
          </Text>
        </Box>
        <Box flexShrink={0}>
          <Text dimColor>
            view:{state.viewMode}
            {state.activeRunId ? ` | run:${clean(state.activeRunId, { maxLength: 120 })}` : ''}
          </Text>
        </Box>
      </Box>
      <Box gap={1}>
        {tabs.map((tab) => {
          const active = tab.mode === state.viewMode;
          return (
            <Text key={tab.mode} bold={active} color={active ? 'cyan' : 'gray'}>
              [{tab.label}]
            </Text>
          );
        })}
      </Box>
    </Box>
  );
}
