import { Box, Text } from 'ink';
import type { AutocompleteSuggestion } from '../autocomplete.js';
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
}

export function PromptBar({
  value,
  cursorPos,
  busy,
  suggestions = [],
  selectedSuggestionIndex = 0,
  viewMode = 'dashboard',
  collapseTools = false,
}: PromptBarProps) {
  const safeCursor = Math.max(0, Math.min(cursorPos ?? value.length, value.length));
  const before = sanitizeTerminalText(value.slice(0, safeCursor));
  const atCursor = value.slice(safeCursor, safeCursor + 1);
  const after = sanitizeTerminalText(value.slice(safeCursor + (atCursor ? 1 : 0)));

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
        <Box>
          <Text bold color={busy ? 'yellow' : 'green'}>
            swarm&gt;{' '}
          </Text>
          <Text>{before}</Text>
          <Text backgroundColor="cyan" color="black">
            {atCursor ? sanitizeTerminalText(atCursor) : ' '}
          </Text>
          {after ? <Text>{after}</Text> : null}
        </Box>
        <Text dimColor wrap="wrap">
          Tab: complete/agent | Ctrl+G: diff | Ctrl+B: board | Ctrl+A: inbox | Ctrl+D: doctor | Ctrl+O: fold({collapseTools ? 'on' : 'off'}) | view:{viewMode} | Ctrl+C: cancel/exit
        </Text>
      </Box>
    </Box>
  );
}
