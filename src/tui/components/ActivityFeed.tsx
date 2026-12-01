import { Box, Text } from 'ink';
import type { TuiFeedItem } from '../state.js';
import { sanitizeTerminalText as clean } from '../sanitize.js';
import { MarkdownText } from './MarkdownText.js';

export interface ActivityFeedProps {
  feed: TuiFeedItem[];
  scrollOffset?: number;
  collapseTools?: boolean;
  maxVisibleItems?: number;
}

function systemColor(level: Extract<TuiFeedItem, { kind: 'system' }>['level']): string {
  switch (level) {
    case 'error':
      return 'red';
    case 'warn':
      return 'yellow';
    case 'triage':
      return 'cyan';
    case 'doctor':
      return 'magenta';
    default:
      return 'gray';
  }
}

export function ActivityFeed({
  feed,
  scrollOffset = 0,
  collapseTools = false,
  maxVisibleItems = 14,
}: ActivityFeedProps) {
  const total = feed.length;
  const maxOffset = Math.max(0, total - 1);
  const clampedOffset = Math.max(0, Math.min(scrollOffset, maxOffset));
  const endIdx = Math.max(0, total - clampedOffset);
  const startIdx = Math.max(0, endIdx - maxVisibleItems);
  const visible = feed.slice(startIdx, endIdx);

  const collapsedToolCount = collapseTools
    ? visible.filter((item) => item.kind === 'tool_call').length
    : 0;

  return (
    <Box borderStyle="single" borderColor="gray" paddingX={1} flexDirection="column">
      <Box justifyContent="space-between">
        <Text bold color="cyan">
          Activity Stream ({total})
        </Text>
        <Box gap={2}>
          {collapseTools ? (
            <Text dimColor>folded (Ctrl+O to expand)</Text>
          ) : null}
          {clampedOffset > 0 ? (
            <Text color="yellow">scrolled -{clampedOffset} (PageUp/PageDown)</Text>
          ) : null}
        </Box>
      </Box>

      {visible.length === 0 ? (
        <Text dimColor>(no activity yet)</Text>
      ) : (
        <Box flexDirection="column">
          {collapseTools && collapsedToolCount > 0 ? (
            <Text dimColor>
              ⚙ {collapsedToolCount} tool call{collapsedToolCount === 1 ? '' : 's'} collapsed (Ctrl+O to expand)
            </Text>
          ) : null}
          {visible.map((item) => {
            if (item.kind === 'tool_call') {
              if (collapseTools) {
                return null;
              }
              return (
                <Text key={item.id} dimColor wrap="truncate-end">
                  ⚙ [{clean(item.agentName, { maxLength: 40 })}] {clean(item.name, { maxLength: 120 })} ({clean(item.status, { maxLength: 30 })})
                </Text>
              );
            }

            if (item.kind === 'user') {
              return (
                <Text key={item.id} bold color="green" wrap="wrap">
                  ❯ {clean(item.text, { maxLength: 600 })}
                </Text>
              );
            }

            if (item.kind === 'system') {
              return (
                <Text key={item.id} color={systemColor(item.level)} wrap="truncate-end">
                  [{item.level}] {clean(item.text, { maxLength: 500 })}
                </Text>
              );
            }

            const firstLine = clean(item.text).slice(0, 140);
            if (collapseTools) {
              return (
                <Text key={item.id} wrap="truncate-end">
                  <Text bold color="cyan">
                    [{clean(item.agentName, { maxLength: 40 })}]
                  </Text>{' '}
                  {firstLine}
                </Text>
              );
            }

            return (
              <Box key={item.id} flexDirection="column">
                <Text bold color="cyan">
                  [{clean(item.agentName, { maxLength: 40 })}]
                </Text>
                <MarkdownText text={item.text} />
              </Box>
            );
          })}
        </Box>
      )}
    </Box>
  );
}
