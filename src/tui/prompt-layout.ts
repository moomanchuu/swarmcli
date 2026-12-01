export const PROMPT_PREFIX = 'swarm> ';
export const PROMPT_CONTINUATION_PREFIX = ' '.repeat(PROMPT_PREFIX.length);

export interface VisualLine {
  text: string;
  startOffset: number;
  endOffset: number;
}

export interface PromptLayout {
  lines: VisualLine[];
  cursorRow: number;
  cursorCol: number;
  cursorPos: number;
}

/**
 * Compute the usable inner text width (in terminal columns) per visual line in PromptBar
 * after subtracting the round border (2), horizontal padding (2), and prompt prefix.
 */
export function computePromptLineWidth(columns?: number): number {
  const safeCols =
    typeof columns === 'number' && Number.isFinite(columns) && columns > 0
      ? columns
      : 80;
  return Math.max(12, Math.floor(safeCols) - 4 - PROMPT_PREFIX.length);
}

/**
 * Lay out `value` into wrapped visual lines matching PromptBar rendering and
 * locate the cursor's `(cursorRow, cursorCol)` in those visual lines.
 */
export function layoutPromptLines(
  value: string,
  cursorPos: number,
  width: number,
): PromptLayout {
  const safeWidth = Math.max(4, Math.floor(width));
  const safeCursor = Math.max(0, Math.min(cursorPos, value.length));
  const lines: VisualLine[] = [];

  const segments = value.split('\n');
  let segStart = 0;

  for (const segment of segments) {
    const segEnd = segStart + segment.length;
    if (segment.length === 0) {
      lines.push({ text: '', startOffset: segStart, endOffset: segStart });
    } else {
      let pos = 0;
      let lastChunkLen = 0;
      while (pos < segment.length) {
        const remaining = segment.length - pos;
        let chunkLen: number;
        if (remaining <= safeWidth) {
          chunkLen = remaining;
        } else {
          const windowStr = segment.slice(pos, pos + safeWidth);
          const lastSpace = windowStr.lastIndexOf(' ');
          chunkLen = lastSpace >= 0 ? lastSpace + 1 : safeWidth;
        }
        lines.push({
          text: segment.slice(pos, pos + chunkLen),
          startOffset: segStart + pos,
          endOffset: segStart + pos + chunkLen,
        });
        lastChunkLen = chunkLen;
        pos += chunkLen;
      }

      // When a segment ends flush on the right edge and the cursor is at the
      // end of that segment, open a continuation line for the 1-cell cursor.
      if (lastChunkLen === safeWidth && safeCursor === segEnd) {
        lines.push({ text: '', startOffset: segEnd, endOffset: segEnd });
      }
    }
    segStart = segEnd + 1;
  }

  let cursorRow = lines.length - 1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (safeCursor >= line.startOffset && safeCursor <= line.endOffset) {
      cursorRow = i;
    }
  }
  const activeLine = lines[cursorRow] ?? { text: '', startOffset: 0, endOffset: 0 };
  const cursorCol = Math.max(0, safeCursor - activeLine.startOffset);

  return {
    lines,
    cursorRow,
    cursorCol,
    cursorPos: safeCursor,
  };
}

/**
 * Move the cursor vertically by `delta` visual rows (`-1` up, `1` down),
 * returning the new character offset in `value` or `null` when already at the edge.
 */
export function moveCursorVertical(
  layout: PromptLayout,
  delta: -1 | 1,
  preferredCol?: number,
): number | null {
  const targetRow = layout.cursorRow + delta;
  if (targetRow < 0 || targetRow >= layout.lines.length) {
    return null;
  }
  const target = layout.lines[targetRow]!;
  const nextLine = layout.lines[targetRow + 1];
  const isSoftWrap = Boolean(
    nextLine &&
      nextLine.startOffset === target.endOffset &&
      target.endOffset > target.startOffset,
  );
  const maxCol = isSoftWrap ? Math.max(0, target.text.length - 1) : target.text.length;
  const col = Math.max(0, Math.min(preferredCol ?? layout.cursorCol, maxCol));
  return target.startOffset + col;
}

export interface DashboardViewportBudget {
  maxPaneLines: number;
  maxFeedLines: number;
  contentWidth: number;
}

/**
 * Wrap plain text onto display lines of at most `width` characters, breaking on
 * spaces when possible while preserving explicit newlines.
 */
export function wrapDisplayLines(text: string, width: number): string[] {
  const safeWidth = Math.max(8, Math.floor(width));
  const out: string[] = [];
  for (const segment of text.split('\n')) {
    if (segment.length === 0) {
      out.push('');
      continue;
    }
    let pos = 0;
    while (pos < segment.length) {
      const remaining = segment.length - pos;
      if (remaining <= safeWidth) {
        out.push(segment.slice(pos));
        break;
      }
      const windowStr = segment.slice(pos, pos + safeWidth);
      const lastSpace = windowStr.lastIndexOf(' ');
      const chunkLen = lastSpace > 0 ? lastSpace : safeWidth;
      out.push(segment.slice(pos, pos + chunkLen).trimEnd());
      pos += lastSpace > 0 ? lastSpace + 1 : chunkLen;
    }
  }
  return out.length > 0 ? out : [''];
}

/**
 * Allocate line budgets for the Focused Pane and Activity Stream so the
 * StatusHeader, Agent Cards, and PromptBar never scroll off-screen.
 */
export function computeDashboardBudgets(input: {
  rows?: number;
  columns?: number;
  agentCount: number;
  promptLineCount: number;
  hasWatchdog: boolean;
}): DashboardViewportBudget {
  const safeRows =
    typeof input.rows === 'number' && Number.isFinite(input.rows) && input.rows > 0
      ? Math.floor(input.rows)
      : 30;
  const safeCols =
    typeof input.columns === 'number' &&
    Number.isFinite(input.columns) &&
    input.columns > 0
      ? Math.floor(input.columns)
      : 80;
  const contentWidth = Math.max(20, safeCols - 4);

  const headerRows = 5;
  const watchdogRows = input.hasWatchdog ? 4 : 0;
  const cardsPerRow = Math.max(1, Math.floor(safeCols / 28));
  const cardsRows =
    input.agentCount > 0 ? Math.ceil(input.agentCount / cardsPerRow) * 5 : 3;
  const promptRows = 4 + Math.min(Math.max(1, input.promptLineCount), 6);
  const paneChrome = input.agentCount > 0 ? 3 : 0;
  const feedChrome = 3;
  const safetyMargin = 1;

  const available = Math.max(
    5,
    safeRows -
      headerRows -
      watchdogRows -
      cardsRows -
      promptRows -
      paneChrome -
      feedChrome -
      safetyMargin,
  );

  if (input.agentCount === 0) {
    return {
      maxPaneLines: 0,
      maxFeedLines: Math.max(4, available),
      contentWidth,
    };
  }

  const maxPaneLines = Math.max(2, Math.min(7, Math.floor(available * 0.35)));
  const maxFeedLines = Math.max(3, available - maxPaneLines);
  return {
    maxPaneLines,
    maxFeedLines,
    contentWidth,
  };
}
