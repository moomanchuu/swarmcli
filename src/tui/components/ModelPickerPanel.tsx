import { Box, Text } from 'ink';
import { resolveConfiguredAgentName, type SwarmConfig } from '../../config/schema.js';
import type { AgentPaneState, ModelPickerOption } from '../state.js';
import { sanitizeTerminalText as clean } from '../sanitize.js';

export interface ModelPickerPanelProps {
  config: SwarmConfig;
  agents: AgentPaneState[];
  selectedAgentIndex: number;
  selectedOptionIndex: number;
  options: ModelPickerOption[];
  loading?: boolean;
  discoveryNote?: string;
}

const MAX_VISIBLE_ROWS = 12;

export function ModelPickerPanel({
  config,
  agents,
  selectedAgentIndex,
  selectedOptionIndex,
  options,
  loading = false,
  discoveryNote,
}: ModelPickerPanelProps) {
  if (agents.length === 0) {
    return (
      <Box borderStyle="single" borderColor="cyan" paddingX={1}>
        <Text dimColor>No agents configured in swarm.yaml.</Text>
      </Box>
    );
  }

  const isUnified = selectedAgentIndex === -1;
  const selectedAgent = isUnified ? undefined : (agents[selectedAgentIndex] ?? agents[0]!);
  const resolvedDefault = (() => {
    try {
      return resolveConfiguredAgentName(config);
    } catch {
      return config.default_agent;
    }
  })();

  const defaultCfg = config.agents[resolvedDefault];
  const activeDefaultLabel = defaultCfg
    ? `${defaultCfg.model ?? 'CLI default'} [${defaultCfg.cli}]`
    : config.default_agent;

  const total = options.length;
  const clampedIdx = Math.max(0, Math.min(selectedOptionIndex, Math.max(0, total - 1)));
  let windowStart = 0;
  if (total > MAX_VISIBLE_ROWS) {
    windowStart = Math.max(
      0,
      Math.min(clampedIdx - Math.floor(MAX_VISIBLE_ROWS / 2), total - MAX_VISIBLE_ROWS),
    );
  }
  const windowEnd = Math.min(total, windowStart + MAX_VISIBLE_ROWS);
  const visibleOptions = options.slice(windowStart, windowEnd);

  return (
    <Box borderStyle="single" borderColor="cyan" paddingX={1} flexDirection="column" gap={1}>
      <Box justifyContent="space-between">
        <Text bold color="cyan">
          Model Picker
        </Text>
        <Text dimColor>active default: {clean(activeDefaultLabel)}</Text>
      </Box>

      <Box gap={1} flexWrap="wrap">
        <Text bold={isUnified} color={isUnified ? 'cyan' : 'gray'}>
          [Default (All Models)]
        </Text>
        {agents.map((agent, idx) => {
          const active = idx === selectedAgentIndex;
          const isDefault = agent.agentName === resolvedDefault;
          return (
            <Text
              key={agent.agentName}
              bold={active}
              color={active ? 'cyan' : isDefault ? 'green' : 'gray'}
            >
              [{isDefault ? '*' : ''}
              {clean(agent.agentName)}: {clean(agent.cli)}
              {agent.model ? `:${clean(agent.model)}` : ''}]
            </Text>
          );
        })}
      </Box>

      <Box flexDirection="column">
        <Text bold>
          {isUnified
            ? 'Select default model across installed CLIs:'
            : `Models for ${clean(selectedAgent!.agentName)} (${clean(selectedAgent!.cli)})${selectedAgent!.agentName === resolvedDefault ? ' [default]' : ''}:`}
        </Text>
        {loading ? (
          <Text color="yellow">
            {isUnified
              ? 'Discovering available models from installed CLIs...'
              : `Fetching available models from ${clean(selectedAgent!.cli)}...`}
          </Text>
        ) : null}
        {windowStart > 0 ? <Text dimColor>  ↑ {windowStart} more above</Text> : null}
        {visibleOptions.map((opt, offset) => {
          const idx = windowStart + offset;
          const highlighted = idx === clampedIdx;
          const cliTag = opt.cli ? ` [${opt.cli}]` : '';
          return (
            <Box key={`${opt.cli ?? ''}-${opt.label}-${idx}`} gap={2}>
              <Text bold={highlighted} color={highlighted ? 'cyan' : opt.isCurrent ? 'green' : 'white'}>
                {highlighted ? '▸ ' : '  '}
                {clean(opt.label)}
                {clean(cliTag)}
                {opt.isCurrent ? ' [active]' : ''}
              </Text>
              <Text dimColor>{clean(opt.description)}</Text>
            </Box>
          );
        })}
        {windowEnd < total ? <Text dimColor>  ↓ {total - windowEnd} more below</Text> : null}
        {!loading && discoveryNote ? (
          <Text dimColor>{clean(discoveryNote)}</Text>
        ) : null}
      </Box>

      <Text dimColor>
        ←/→ or Tab: Default / roles | ↑/↓: pick model | Enter: apply | {isUnified ? '' : 's: set default role | '}r: refresh | Esc: back | /model cli:model
      </Text>
    </Box>
  );
}
