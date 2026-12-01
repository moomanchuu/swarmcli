import type { ReactNode } from 'react';
import { Box, Text } from 'ink';
import { sanitizeTerminalText } from '../sanitize.js';

export interface MarkdownTextProps {
  text: string;
  dimColor?: boolean;
}

function renderInlineSegments(line: string, keyPrefix: string, dimColor?: boolean): ReactNode[] {
  const tokens: ReactNode[] = [];
  const pattern = /(\*\*[^*\n]+\*\*|`[^`\n]+`)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = pattern.exec(line)) !== null) {
    if (match.index > lastIndex) {
      tokens.push(
        <Text key={`${keyPrefix}-t-${idx++}`} dimColor={dimColor}>
          {line.slice(lastIndex, match.index)}
        </Text>,
      );
    }
    const raw = match[0];
    if (raw.startsWith('**') && raw.endsWith('**')) {
      tokens.push(
        <Text key={`${keyPrefix}-b-${idx++}`} bold dimColor={dimColor}>
          {raw.slice(2, -2)}
        </Text>,
      );
    } else if (raw.startsWith('`') && raw.endsWith('`')) {
      tokens.push(
        <Text key={`${keyPrefix}-c-${idx++}`} color="cyan">
          {raw.slice(1, -1)}
        </Text>,
      );
    }
    lastIndex = match.index + raw.length;
  }

  if (lastIndex < line.length) {
    tokens.push(
      <Text key={`${keyPrefix}-e-${idx++}`} dimColor={dimColor}>
        {line.slice(lastIndex)}
      </Text>,
    );
  }

  if (tokens.length === 0) {
    tokens.push(
      <Text key={`${keyPrefix}-empty`} dimColor={dimColor}>
        {line}
      </Text>,
    );
  }
  return tokens;
}

/**
 * Lightweight Ink Markdown renderer. Sanitizes every line before parsing so
 * untrusted agent output can never inject ANSI/OSC/bidi control sequences.
 */
export function MarkdownText({ text, dimColor }: MarkdownTextProps) {
  const clean = sanitizeTerminalText(text, { multiline: true });
  if (!clean) {
    return null;
  }

  const lines = clean.split('\n');
  const elements: ReactNode[] = [];
  let inFence = false;
  let fenceLines: string[] = [];

  const flushFence = (keyIdx: number) => {
    if (fenceLines.length === 0) return;
    elements.push(
      <Box
        key={`fence-${keyIdx}`}
        flexDirection="column"
        borderStyle="single"
        borderColor="gray"
        paddingX={1}
      >
        {fenceLines.map((codeLine, idx) => (
          <Text key={`fc-${keyIdx}-${idx}`} color="cyan" wrap="wrap">
            {codeLine}
          </Text>
        ))}
      </Box>,
    );
    fenceLines = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const trimmed = line.trimStart();

    if (trimmed.startsWith('```')) {
      if (inFence) {
        flushFence(i);
        inFence = false;
      } else {
        inFence = true;
      }
      continue;
    }

    if (inFence) {
      fenceLines.push(line);
      continue;
    }

    const headingMatch = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      elements.push(
        <Text key={`h-${i}`} bold color="cyan" wrap="wrap">
          {headingMatch[2]}
        </Text>,
      );
      continue;
    }

    const bulletMatch = /^[-*]\s+(.+)$/.exec(trimmed);
    if (bulletMatch) {
      elements.push(
        <Text key={`li-${i}`} wrap="wrap">
          <Text color="cyan">• </Text>
          {renderInlineSegments(bulletMatch[1]!, `li-${i}`, dimColor)}
        </Text>,
      );
      continue;
    }

    if (trimmed.length === 0) {
      elements.push(<Text key={`sp-${i}`}> </Text>);
      continue;
    }

    elements.push(
      <Text key={`p-${i}`} wrap="wrap">
        {renderInlineSegments(line, `p-${i}`, dimColor)}
      </Text>,
    );
  }

  if (inFence) {
    flushFence(lines.length);
  }

  return <Box flexDirection="column">{elements}</Box>;
}
