import { Box, Text, useStdout } from 'ink';
import type { AutocompleteSuggestion } from '../autocomplete.js';
import {
  PROMPT_CONTINUATION_PREFIX,
  PROMPT_PREFIX,
  computePromptLineWidth,
  layoutPromptLines,
} from '../prompt-layout.js';
import type { TuiViewMode } from '../state.js';
import { sanitizeTerminalText } from '../sanitize.js';

export interface PromptBarProps {
  value: string;
  cursorPos?: number;
  busy: boolean;
  suggestions?: AutocompleteSuggestion[];
  selectedSuggestionIndex?: number;
  viewMode?: TuiViewMode;
  collapseTools?: boolean;
  contentWidth?: number;
}

export function PromptBar({
  value,
  cursorPos,
  busy,
  suggestions = [],
  selectedSuggestionIndex = 0,
  viewMode = 'dashboard',
  collapseTools = false,
  contentWidth,
}: PromptBarProps) {
  const { stdout } = useStdout();
  const effectiveWidth =
    contentWidth ??
    computePromptLineWidth((stdout as { columns?: number } | undefined)?.columns);
  const layout = layoutPromptLines(value, cursorPos ?? value.length, effectiveWidth);

  return (
    <Box flexDirection="column">
      {suggestions.length > 0 ? (
        <Box
          borderStyle="single"
          borderColor="cyan"
          paddingX={1}
          flexDirection="column"
        >
          {suggestions.map((item, idx) => {
            const active = idx === selectedSuggestionIndex;
            return (
              <Box key={`${item.kind}-${item.label}`} justifyContent="space-between" gap={2}>
                <Text bold={active} color={active ? 'cyan' : 'white'} wrap="truncate-end">
                  {active ? '▸ ' : '  '}
                  {sanitizeTerminalText(item.label, { maxLength: 60 })}
                </Text>
                <Text dimColor wrap="truncate-end">
                  {sanitizeTerminalText(item.description, { maxLength: 80 })}
                </Text>
              </Box>
            );
          })}
        </Box>
      ) : null}

      <Box
        borderStyle="round"
        borderColor={busy ? 'yellow' : 'green'}
        paddingX={1}
        flexDirection="column"
      >
        <Box flexDirection="column">
          {layout.lines.map((line, rowIdx) => {
            const prefixNode =
              rowIdx === 0 ? (
                <Text bold color={busy ? 'yellow' : 'green'}>
                  {PROMPT_PREFIX}
                </Text>
              ) : (
                <Text>{PROMPT_CONTINUATION_PREFIX}</Text>
              );
            if (rowIdx !== layout.cursorRow) {
              return (
                <Text key={rowIdx}>
                  {prefixNode}
                  {sanitizeTerminalText(line.text)}
                </Text>
              );
            }
            const before = sanitizeTerminalText(line.text.slice(0, layout.cursorCol));
            const atCursor = line.text.slice(layout.cursorCol, layout.cursorCol + 1);
            const after = sanitizeTerminalText(
              line.text.slice(layout.cursorCol + (atCursor ? 1 : 0)),
            );
            return (
              <Text key={rowIdx}>
                {prefixNode}
                {before}
                <Text backgroundColor="cyan" color="black">
                  {atCursor ? sanitizeTerminalText(atCursor) : ' '}
                </Text>
                {after}
              </Text>
            );
          })}
        </Box>
        <Text dimColor wrap="wrap">
          Tab: complete/agent | Ctrl+G: diff | Ctrl+B: board | Ctrl+A: inbox | Ctrl+P: models | Ctrl+D: doctor | Ctrl+O: fold({collapseTools ? 'on' : 'off'}) | view:{viewMode} | Ctrl+C: cancel/exit
        </Text>
      </Box>
    </Box>
  );
}
