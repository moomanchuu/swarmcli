import { Box, Text } from 'ink';
import type { UnifiedDiffSummary } from '../../gates/index.js';
import { sanitizeTerminalText as clean } from '../sanitize.js';

export interface DiffPanelProps {
  summary: UnifiedDiffSummary | null;
  scrollOffset?: number;
}

const MAX_VISIBLE_DIFF_LINES = 24;

function diffLineColor(line: string): { color?: string; bold?: boolean; dimColor?: boolean } {
  if (line.startsWith('diff --git')) return { color: 'yellow', bold: true };
  if (line.startsWith('+++') || line.startsWith('---')) return { color: 'white', bold: true };
  if (line.startsWith('@@')) return { color: 'cyan' };
  if (line.startsWith('+')) return { color: 'green' };
  if (line.startsWith('-')) return { color: 'red' };
  return { dimColor: true };
}

export function DiffPanel({ summary, scrollOffset = 0 }: DiffPanelProps) {
  if (!summary) {
    return (
      <Box borderStyle="single" borderColor="gray" paddingX={1} flexDirection="column">
        <Text bold color="cyan">
          Unified Diff
        </Text>
        <Text dimColor>Run /diff or press Ctrl+G to inspect cross-agent worktree changes.</Text>
      </Box>
    );
  }

  const rawPatchLines = summary.combinedPatch
    ? clean(summary.combinedPatch, { multiline: true }).split('\n')
    : [];
  const totalLines = rawPatchLines.length;
  const maxOffset = Math.max(0, totalLines - MAX_VISIBLE_DIFF_LINES);
  const clampedOffset = Math.max(0, Math.min(scrollOffset, maxOffset));
  const endIdx = Math.max(0, totalLines - clampedOffset);
  const startIdx = Math.max(0, endIdx - MAX_VISIBLE_DIFF_LINES);
  const visibleLines = rawPatchLines.slice(startIdx, endIdx);

  return (
    <Box
      borderStyle="single"
      borderColor={summary.readyToMerge ? 'green' : 'yellow'}
      paddingX={1}
      flexDirection="column"
      gap={1}
    >
      <Box justifyContent="space-between">
        <Text bold color="cyan">
          Unified Diff (run: {clean(summary.runId, { maxLength: 120 })})
        </Text>
        <Text bold color={summary.readyToMerge ? 'green' : 'red'}>
          [{summary.readyToMerge ? 'READY TO MERGE' : 'BLOCKED'}]
        </Text>
      </Box>

      {summary.agents.length > 0 ? (
        <Box flexDirection="row" gap={1} flexWrap="wrap">
          {summary.agents.map((agent) => (
            <Box
              key={agent.agentName}
              borderStyle="single"
              borderColor={agent.eligibleToMerge ? 'green' : 'yellow'}
              paddingX={1}
              flexDirection="column"
            >
              <Text bold>
                {clean(agent.agentName, { maxLength: 60 })} ({agent.changedFiles.length} file
                {agent.changedFiles.length === 1 ? '' : 's'})
              </Text>
              <Text dimColor>
                verify:{agent.verificationPassed ? 'pass' : 'no'} | review:
                {agent.reviewApproved ? 'ok' : 'no'}
              </Text>
            </Box>
          ))}
        </Box>
      ) : (
        <Text dimColor>No agent changes recorded for this run.</Text>
      )}

      {summary.overlappingFiles.length > 0 ? (
        <Box flexDirection="column">
          <Text bold color="red">
            Overlapping Files ({summary.overlappingFiles.length}):
          </Text>
          {summary.overlappingFiles.slice(0, 6).map((conflict) => (
            <Text key={conflict.file} color="red" wrap="truncate-end">
              {'  '}{clean(conflict.file, { maxLength: 200 })} [{conflict.agents.map((a) => clean(a)).join(', ')}]
            </Text>
          ))}
        </Box>
      ) : null}

      {summary.blockReasons.length > 0 ? (
        <Box flexDirection="column">
          <Text bold color="yellow">
            Block Reasons:
          </Text>
          {summary.blockReasons.slice(0, 5).map((reason, idx) => (
            <Text key={idx} color="yellow" wrap="truncate-end">
              {'  '}- {clean(reason, { maxLength: 300 })}
            </Text>
          ))}
        </Box>
      ) : null}

      {summary.warnings.length > 0 ? (
        <Box flexDirection="column">
          <Text bold color="magenta">
            Warnings:
          </Text>
          {summary.warnings.slice(0, 4).map((warning, idx) => (
            <Text key={idx} color="magenta" wrap="truncate-end">
              {'  '}! {clean(warning, { maxLength: 300 })}
            </Text>
          ))}
        </Box>
      ) : null}

      <Box flexDirection="column">
        <Box justifyContent="space-between">
          <Text bold>Patch Preview:</Text>
          {totalLines > MAX_VISIBLE_DIFF_LINES ? (
            <Text dimColor>
              lines {startIdx + 1}-{endIdx} of {totalLines} (PageUp/PageDown)
            </Text>
          ) : null}
        </Box>
        {visibleLines.length === 0 ? (
          <Text dimColor>  (no patch hunks)</Text>
        ) : (
          visibleLines.map((line, idx) => {
            const style = diffLineColor(line);
            return (
              <Text
                key={startIdx + idx}
                color={style.color}
                bold={style.bold}
                dimColor={style.dimColor}
                wrap="truncate-end"
              >
                {line}
              </Text>
            );
          })
        )}
      </Box>
    </Box>
  );
}
