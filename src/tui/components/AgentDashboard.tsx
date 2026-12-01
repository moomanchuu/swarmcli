import { Box, Text } from 'ink';
import { wrapDisplayLines } from '../prompt-layout.js';
import type { AgentPaneState, DashboardAgentStatus, TuiFeedItem } from '../state.js';
import { sanitizeTerminalText as clean } from '../sanitize.js';
import { ActivityFeed } from './ActivityFeed.js';

export interface AgentDashboardProps {
  agents: AgentPaneState[];
  focusedIndex: number;
  feed?: TuiFeedItem[];
  scrollOffset?: number;
  collapseTools?: boolean;
  maxPaneLines?: number;
  maxFeedLines?: number;
  contentWidth?: number;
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
  maxPaneLines = 6,
  maxFeedLines = 10,
  contentWidth = 76,
}: AgentDashboardProps) {
  if (agents.length === 0) {
    return (
      <Box flexDirection="column">
        <Box paddingX={1}>
          <Text dimColor>No agents configured in swarm.yaml.</Text>
        </Box>
        {feed.length > 0 ? (
          <ActivityFeed
            feed={feed}
            scrollOffset={scrollOffset}
            collapseTools={collapseTools}
            maxLines={maxFeedLines}
            contentWidth={contentWidth}
          />
        ) : null}
      </Box>
    );
  }

  const focused = agents[focusedIndex] ?? agents[0]!;
  const safePaneLines = Math.max(1, Math.floor(maxPaneLines));
  const errorLines = focused.error
    ? wrapDisplayLines(
        `Error: ${clean(focused.error, { multiline: true, maxLength: 1000 })}`,
        contentWidth,
      ).slice(0, safePaneLines)
    : [];
  const remainingOutputBudget = Math.max(0, safePaneLines - errorLines.length);
  const wrappedOutput = focused.outputLines.flatMap((line) =>
    wrapDisplayLines(clean(line), contentWidth),
  );
  const tailLines =
    remainingOutputBudget > 0 ? wrappedOutput.slice(-remainingOutputBudget) : [];

  return (
    <Box flexDirection="column">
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
                {agent.cli}
                {agent.model ? `:${clean(agent.model)}` : ''} ({agent.driverKind}) | {agent.permissions}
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
            {focused.cli}
            {focused.model ? `:${clean(focused.model)}` : ''} | {focused.driverKind} | tools:{focused.toolCallCount} | files:{focused.changedFiles.length}
          </Text>
        </Box>
        {errorLines.map((errLine, i) => (
          <Text key={`err-${i}`} color="red" wrap="truncate-end">
            {errLine}
          </Text>
        ))}
        {tailLines.length === 0 && errorLines.length === 0 ? (
          <Text dimColor>(no output yet)</Text>
        ) : (
          tailLines.map((line, i) => (
            <Text key={i} wrap="truncate-end">
              {line}
            </Text>
          ))
        )}
      </Box>

      <ActivityFeed
        feed={feed}
        scrollOffset={scrollOffset}
        collapseTools={collapseTools}
        maxLines={maxFeedLines}
        contentWidth={contentWidth}
      />
    </Box>
  );
}
