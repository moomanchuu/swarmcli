import { Box, Text } from 'ink';
import type { AgentPaneState, DashboardAgentStatus, TuiFeedItem } from '../state.js';
import { sanitizeTerminalText as clean } from '../sanitize.js';
import { ActivityFeed } from './ActivityFeed.js';
import { MarkdownText } from './MarkdownText.js';

export interface AgentDashboardProps {
  agents: AgentPaneState[];
  focusedIndex: number;
  feed?: TuiFeedItem[];
  scrollOffset?: number;
  collapseTools?: boolean;
}

function badgeLabel(status: DashboardAgentStatus): { text: string; color: string } {
  switch (status) {
    case 'working':
      return { text: 'WORKING', color: 'green' };
    case 'blocked':
      return { text: 'BLOCKED', color: 'yellow' };
    case 'reviewing':
      return { text: 'REVIEWING', color: 'magenta' };
    case 'starting':
      return { text: 'STARTING', color: 'cyan' };
    case 'completed':
      return { text: 'DONE', color: 'blue' };
    case 'failed':
      return { text: 'FAILED', color: 'red' };
    case 'stopped':
      return { text: 'STOPPED', color: 'yellow' };
    case 'idle':
      return { text: 'IDLE', color: 'gray' };
  }
}

export function AgentDashboard({
  agents,
  focusedIndex,
  feed = [],
  scrollOffset = 0,
  collapseTools = false,
}: AgentDashboardProps) {
  if (agents.length === 0) {
    return (
      <Box flexDirection="column" gap={1}>
        <Box paddingX={1} paddingY={1}>
          <Text dimColor>No agents configured in swarm.yaml.</Text>
        </Box>
        {feed.length > 0 ? (
          <ActivityFeed
            feed={feed}
            scrollOffset={scrollOffset}
            collapseTools={collapseTools}
          />
        ) : null}
      </Box>
    );
  }

  const focused = agents[focusedIndex] ?? agents[0]!;
  const tailLines = focused.outputLines.slice(-10);

  return (
    <Box flexDirection="column" gap={1}>
      <Box flexDirection="row" gap={1} flexWrap="wrap">
        {agents.map((agent, index) => {
          const isFocused = index === focusedIndex;
          const badge = badgeLabel(agent.status);
          return (
            <Box
              key={agent.agentName}
              borderStyle="single"
              borderColor={isFocused ? 'cyan' : 'gray'}
              paddingX={1}
              flexDirection="column"
              minWidth={24}
            >
              <Box gap={1}>
                <Text bold color={isFocused ? 'cyan' : 'white'}>
                  {isFocused ? '>' : ' '} {agent.agentName}
                </Text>
                <Text bold color={badge.color}>
                  [{badge.text}]
                </Text>
              </Box>
              <Text dimColor>
                {agent.cli} ({agent.driverKind}) | {agent.permissions}
              </Text>
              <Text dimColor>
                tools:{agent.toolCallCount} files:{agent.changedFiles.length}
              </Text>
            </Box>
          );
        })}
      </Box>

      <Box
        borderStyle="single"
        borderColor="gray"
        paddingX={1}
        flexDirection="column"
      >
        <Box justifyContent="space-between">
          <Text bold color="cyan">
            Pane: {focused.agentName} ({focused.role})
          </Text>
          <Text dimColor>
            {focused.driverKind} | tools:{focused.toolCallCount} | files:{focused.changedFiles.length}
          </Text>
        </Box>
        {focused.error ? (
          <Text color="red" wrap="truncate-end">Error: {clean(focused.error, { maxLength: 1000 })}</Text>
        ) : null}
        {tailLines.length === 0 ? (
          <Text dimColor>(no output yet)</Text>
        ) : collapseTools ? (
          tailLines.map((line, i) => (
            <Text key={i} wrap="truncate-end">
              {clean(line)}
            </Text>
          ))
        ) : (
          <MarkdownText text={tailLines.join('\n')} />
        )}
      </Box>

      <ActivityFeed
        feed={feed}
        scrollOffset={scrollOffset}
        collapseTools={collapseTools}
      />
    </Box>
  );
}
