import { Box, Text } from 'ink';
import type { ApprovalInboxItem } from '../state.js';
import { sanitizeTerminalText } from '../sanitize.js';

export interface ApprovalInboxProps {
  items: ApprovalInboxItem[];
  compact?: boolean;
  selectedIndex?: number;
}

type PermissionItem = Extract<ApprovalInboxItem, { kind: 'permission' }>;

function PermissionEntry({
  item,
  compact,
  selected,
}: {
  item: PermissionItem;
  compact: boolean;
  selected: boolean;
}) {
  const permissions = item.permissions ?? 'unknown permissions';
  const kind = sanitizeTerminalText(item.tool?.kind ?? 'undeclared', { maxLength: 40 });
  const title = sanitizeTerminalText(item.tool?.title ?? '(no tool title)', { maxLength: 200 });
  const prompt = sanitizeTerminalText(item.prompt, { maxLength: 300 });
  const input = item.tool?.input ? sanitizeTerminalText(item.tool.input, { maxLength: 500 }) : '';
  const locations = (item.tool?.locations ?? []).map((loc) => sanitizeTerminalText(loc, { maxLength: 200 }));
  return (
    <Box flexDirection="column">
      <Text color="yellow" bold={selected} wrap="truncate-end">
        {selected ? '▸ ' : '  '}[{item.id}] PERMISSION {sanitizeTerminalText(item.agentName, { maxLength: 80 })} ({permissions}) tool={kind}: {title}
      </Text>
      {input ? (
        <Text wrap={compact ? 'truncate-end' : 'wrap'}>
          {'    '}input: {input}
        </Text>
      ) : null}
      {!compact && locations.length > 0 ? (
        <Text wrap="truncate-end">
          {'    '}locations: {locations.join(', ')}
        </Text>
      ) : null}
      {!compact || !input ? (
        <Text dimColor wrap="truncate-end">
          {'    '}agent says (untrusted): {prompt}
        </Text>
      ) : null}
    </Box>
  );
}

export function ApprovalInbox({
  items,
  compact = false,
  selectedIndex = 0,
}: ApprovalInboxProps) {
  if (items.length === 0) {
    if (compact) {
      return null;
    }
    return (
      <Box borderStyle="single" borderColor="gray" paddingX={1} flexDirection="column">
        <Text bold color="cyan">
          Approval Inbox (0)
        </Text>
        <Text dimColor>No pending permission prompts or escalations.</Text>
      </Box>
    );
  }

  const visible = compact ? items.slice(0, 2) : items;
  const permissionCount = items.filter((item) => item.kind === 'permission').length;

  return (
    <Box borderStyle="single" borderColor="yellow" paddingX={1} flexDirection="column">
      <Box justifyContent="space-between">
        <Text bold color="yellow">
          Approval Inbox ({items.length}) — {permissionCount > 1 ? '/approve <perm-id>, /deny <perm-id>' : '/approve, /deny'}, or /resolve &lt;id&gt; &lt;answer&gt;
        </Text>
        {!compact ? (
          <Text dimColor>↑/↓ select | a: approve | d: deny | Esc: back</Text>
        ) : null}
      </Box>
      {visible.map((item, idx) => {
        const selected = !compact && idx === selectedIndex;
        return item.kind === 'permission' ? (
          <PermissionEntry
            key={item.id}
            item={item}
            compact={compact}
            selected={selected}
          />
        ) : (
          <Box key={item.id} flexDirection="column">
            <Text color="cyan" bold={selected} wrap="truncate-end">
              {selected ? '▸ ' : '  '}[#{item.escalationId}] ESCALATION ({sanitizeTerminalText(item.agentName, { maxLength: 80 })}): {sanitizeTerminalText(item.question, { maxLength: 500 })}
            </Text>
            {!compact && item.context ? (
              <Text dimColor wrap="wrap">
                {'    '}context: {sanitizeTerminalText(item.context, { maxLength: 1000 })}
              </Text>
            ) : null}
          </Box>
        );
      })}
      {compact && items.length > visible.length ? (
        <Text dimColor>… {items.length - visible.length} more (Ctrl+A to open the inbox)</Text>
      ) : null}
    </Box>
  );
}
