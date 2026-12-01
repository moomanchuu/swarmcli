import { Box, Text } from 'ink';
import type { BoardSnapshot } from '../../db/blackboard.js';
import { sanitizeTerminalText as clean } from '../sanitize.js';

export interface BlackboardPanelProps {
  board: BoardSnapshot | null;
}

export function BlackboardPanel({ board }: BlackboardPanelProps) {
  if (!board) {
    return (
      <Box borderStyle="single" borderColor="gray" paddingX={1} flexDirection="column">
        <Text bold color="cyan">
          Shared Blackboard
        </Text>
        <Text dimColor>No blackboard state recorded yet.</Text>
      </Box>
    );
  }

  return (
    <Box borderStyle="single" borderColor="cyan" paddingX={1} flexDirection="column" gap={1}>
      <Text bold color="cyan">
        Shared Blackboard (run: {clean(board.runId, { maxLength: 120 })})
      </Text>

      <Box flexDirection="column">
        <Text bold>Active Claims ({board.claims.length}):</Text>
        {board.claims.length === 0 ? (
          <Text dimColor>  (none)</Text>
        ) : (
          board.claims.slice(0, 8).map((c) => (
            <Text key={c.id}>
              {'  '}#{c.id} [{clean(c.agentId, { maxLength: 80 })}] {clean(c.path, { maxLength: 300 })}
            </Text>
          ))
        )}
      </Box>

      <Box flexDirection="column">
        <Text bold>Recent Learnings ({board.learnings.length}):</Text>
        {board.learnings.length === 0 ? (
          <Text dimColor>  (none)</Text>
        ) : (
          board.learnings.slice(-5).map((l) => (
            <Text key={l.id} wrap="truncate-end">
              {'  '}#{l.id} [{clean(l.agentId, { maxLength: 80 })}/{clean(l.category, { maxLength: 40 })}] {clean(l.note, { maxLength: 500 })}
            </Text>
          ))
        )}
      </Box>

      <Box flexDirection="column">
        <Text bold>
          Reviews ({board.reviews.length}) | Escalations ({board.escalations.length}):
        </Text>
        {board.reviews.slice(0, 4).map((r) => (
          <Text key={`rev-${r.id}`}>
            {'  '}Review #{r.id} [{clean(r.status)}] {clean(r.requesterAgent, { maxLength: 80 })} -&gt; {clean(r.targetAgent, { maxLength: 80 })} ({r.round}/{r.maxRounds})
          </Text>
        ))}
        {board.escalations.slice(0, 4).map((e) => (
          <Text key={`esc-${e.id}`} color={e.status === 'open' ? 'yellow' : 'gray'}>
            {'  '}Escalation #{e.id} [{clean(e.status)}] ({clean(e.agentId, { maxLength: 80 })}) {clean(e.question, { maxLength: 500 })}
          </Text>
        ))}
      </Box>
    </Box>
  );
}
