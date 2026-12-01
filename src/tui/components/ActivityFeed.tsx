import { Box, Text } from 'ink';
import { wrapDisplayLines } from '../prompt-layout.js';
import type { TuiFeedItem } from '../state.js';
import { sanitizeTerminalText as clean } from '../sanitize.js';

export interface ActivityFeedProps {
  feed: TuiFeedItem[];
  scrollOffset?: number;
  collapseTools?: boolean;
  maxVisibleItems?: number;
  maxLines?: number;
  contentWidth?: number;
}

interface FeedVisualLine {
  key: string;
  text: string;
  color?: string;
  bold?: boolean;
  dimColor?: boolean;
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
  maxLines = 10,
  contentWidth = 76,
}: ActivityFeedProps) {
  const total = feed.length;
  const maxOffset = Math.max(0, total - 1);
  const clampedOffset = Math.max(0, Math.min(scrollOffset, maxOffset));
  const endIdx = Math.max(0, total - clampedOffset);
  const safeMaxLines = Math.max(1, Math.floor(maxLines));
  const innerWidth = Math.max(16, Math.floor(contentWidth));

  let collapsedToolCount = 0;
  let clipped = false;
  const blocks: FeedVisualLine[][] = [];
  let lineCount = 0;

  for (let idx = endIdx - 1; idx >= 0; idx -= 1) {
    const item = feed[idx]!;
    if (item.kind === 'tool_call' && collapseTools) {
      collapsedToolCount += 1;
      continue;
    }

    let itemLines: FeedVisualLine[];
    if (item.kind === 'tool_call') {
      const label = `⚙ [${clean(item.agentName, { maxLength: 40 })}] ${clean(item.name, { maxLength: 120 })} (${clean(item.status, { maxLength: 30 })})`;
      itemLines = [
        {
          key: `${item.id}-tc`,
          text: label.length > innerWidth ? `${label.slice(0, innerWidth - 1)}…` : label,
          dimColor: true,
        },
      ];
    } else if (item.kind === 'user') {
      const wrapped = wrapDisplayLines(
        `❯ ${clean(item.text, { multiline: true, maxLength: 600 })}`,
        innerWidth,
      );
      itemLines = wrapped.map((text, i) => ({
        key: `${item.id}-u-${i}`,
        text,
        color: 'green',
        bold: true,
      }));
    } else if (item.kind === 'system') {
      const color = systemColor(item.level);
      const wrapped = wrapDisplayLines(
        `[${item.level}] ${clean(item.text, { multiline: true, maxLength: 1000 })}`,
        innerWidth,
      );
      itemLines = wrapped.map((text, i) => ({
        key: `${item.id}-s-${i}`,
        text,
        color,
      }));
    } else if (collapseTools) {
      const prefix = `[${clean(item.agentName, { maxLength: 40 })}] `;
      const single = `${prefix}${clean(item.text)}`;
      itemLines = [
        {
          key: `${item.id}-ac`,
          text: single.length > innerWidth ? `${single.slice(0, innerWidth - 1)}…` : single,
        },
      ];
    } else {
      const header: FeedVisualLine = {
        key: `${item.id}-ah`,
        text: `[${clean(item.agentName, { maxLength: 40 })}]`,
        color: 'cyan',
        bold: true,
      };
      const bodyLines = wrapDisplayLines(
        clean(item.text, { multiline: true, maxLength: 4000 }),
        innerWidth,
      ).map((text, i) => ({
        key: `${item.id}-a-${i}`,
        text,
      }));
      itemLines = [header, ...bodyLines];
    }

    if (lineCount + itemLines.length > safeMaxLines && blocks.length > 0) {
      clipped = true;
      break;
    }

    blocks.unshift(itemLines);
    lineCount += itemLines.length;
    if (lineCount >= safeMaxLines) {
      if (idx > 0) {
        clipped = true;
      }
      break;
    }
  }

  const reserveCollapsedSummary = collapseTools && collapsedToolCount > 0 ? 1 : 0;
  const displayBudget = Math.max(1, safeMaxLines - reserveCollapsedSummary);
  let visibleLines = blocks.flat();
  if (visibleLines.length > displayBudget) {
    clipped = true;
    visibleLines = visibleLines.slice(visibleLines.length - displayBudget);
  }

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
          ) : clipped ? (
            <Text dimColor>↑ clipped (PageUp)</Text>
          ) : null}
        </Box>
      </Box>

      {total === 0 ? (
        <Text dimColor>(no activity yet)</Text>
      ) : (
        <Box flexDirection="column">
          {collapseTools && collapsedToolCount > 0 ? (
            <Text dimColor>
              ⚙ {collapsedToolCount} tool call{collapsedToolCount === 1 ? '' : 's'} collapsed (Ctrl+O to expand)
            </Text>
          ) : null}
          {visibleLines.map((line) => (
            <Text
              key={line.key}
              color={line.color}
              bold={line.bold}
              dimColor={line.dimColor}
              wrap="truncate-end"
            >
              {line.text}
            </Text>
          ))}
        </Box>
      )}
    </Box>
  );
}
