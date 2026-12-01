import { Box, Text } from 'ink';
import type { DoctorStatusReport } from '../../doctor/service.js';
import { sanitizeTerminalText as clean } from '../sanitize.js';

export interface DoctorPanelProps {
  report: DoctorStatusReport | null;
}

export function DoctorPanel({ report }: DoctorPanelProps) {
  if (!report) {
    return (
      <Box borderStyle="single" borderColor="gray" paddingX={1} flexDirection="column">
        <Text bold color="cyan">
          Swarm Doctor
        </Text>
        <Text dimColor>Run /doctor or press Ctrl+D to inspect runtime health.</Text>
      </Box>
    );
  }

  return (
    <Box
      borderStyle="single"
      borderColor={report.healthy ? 'green' : 'yellow'}
      paddingX={1}
      flexDirection="column"
      gap={1}
    >
      <Text bold color={report.healthy ? 'green' : 'yellow'}>
        Swarm Doctor — {report.healthy ? 'HEALTHY' : `${report.anomalies.length} ISSUE(S)`}
      </Text>

      <Text dimColor>
        Target Run:{' '}
        {report.targetRun
          ? `${clean(report.targetRun.runId, { maxLength: 120 })} (${report.targetRun.terminationReason})`
          : '(none)'}
      </Text>

      <Box flexDirection="column">
        <Text bold>Processes ({report.processes.length}):</Text>
        {report.processes.length === 0 ? (
          <Text dimColor>  (none)</Text>
        ) : (
          report.processes.slice(0, 6).map((item) => (
            <Text key={item.process.id}>
              {'  '}#{item.process.id} {clean(item.process.agentId, { maxLength: 80 })} pid={item.process.pid}{' '}
              status={item.process.status} os={item.os.alive ? 'ALIVE' : 'dead'}
            </Text>
          ))
        )}
      </Box>

      <Box flexDirection="column">
        <Text bold>Anomalies ({report.anomalies.length}):</Text>
        {report.anomalies.length === 0 ? (
          <Text dimColor>  (none)</Text>
        ) : (
          report.anomalies.slice(0, 6).map((a, idx) => (
            <Text key={idx} color={a.severity === 'critical' ? 'red' : 'yellow'}>
              {'  '}[{a.severity.toUpperCase()}] {a.kind}: {clean(a.summary, { maxLength: 300 })}
            </Text>
          ))
        )}
      </Box>
    </Box>
  );
}
