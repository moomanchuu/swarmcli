import { Box, Text } from 'ink';
import type { DoctorAnomaly } from '../../doctor/analyzers.js';
import { sanitizeTerminalText as clean } from '../sanitize.js';

export interface WatchdogBannerProps {
  alerts: DoctorAnomaly[];
}

export function WatchdogBanner({ alerts }: WatchdogBannerProps) {
  if (alerts.length === 0) {
    return null;
  }

  const top = alerts[0]!;
  const borderColor = top.severity === 'critical' ? 'red' : 'yellow';

  return (
    <Box borderStyle="single" borderColor={borderColor} paddingX={1} flexDirection="column">
      <Text bold color={borderColor}>
        WATCHDOG [{top.severity.toUpperCase()}] ({alerts.length} alert{alerts.length === 1 ? '' : 's'}): {clean(top.summary, { maxLength: 300 })}
      </Text>
      {top.suggestedAction ? (
        <Text dimColor>Suggested: {clean(top.suggestedAction, { maxLength: 300 })}</Text>
      ) : null}
    </Box>
  );
}
