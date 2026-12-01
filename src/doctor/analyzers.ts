import type { AgentProcessRecord } from '../db/processes.js';
import { stripAnsi } from '../drivers/pty-driver.js';
import type { LoggedAgentEvent } from './event-log.js';

export type AnomalySeverity = 'info' | 'warning' | 'critical';

export type AnomalyKind =
  | 'surviving_process'
  | 'dead_process'
  | 'silent_stall'
  | 'tool_call_loop'
  | 'repeating_error_loop'
  | 'high_burn_no_progress'
  | 'blackboard_thrashing'
  | 'stale_claim'
  | 'locked_run_orphan'
  | 'unmerged_worktree'
  | 'open_escalation'
  | 'stuck_review';

export interface DoctorAnomaly {
  kind: AnomalyKind;
  severity: AnomalySeverity;
  agentId?: string;
  processId?: number;
  pid?: number;
  summary: string;
  detail?: string;
  suggestedAction?: string;
}

export interface DetectLogAnomaliesOptions {
  agentId: string;
  processId?: number;
  pid?: number;
  status?: AgentProcessRecord['status'];
  alive?: boolean;
  lastEventAt?: string;
  nowMs?: number;
  stallThresholdMs?: number;
  outputBytes?: number;
  toolCallCount?: number;
  highBurnBytesThreshold?: number;
  highBurnToolCallsThreshold?: number;
  worktreeChangedFilesCount?: number;
}

const ERROR_LINE_RE =
  /\b(error|failed|exception|denied|conflict|enoent|eperm|timeout|timed out|traceback|exit code|fatal)\b/i;

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(',')}}`;
}

function normalizeOutputLine(line: string): string {
  return stripAnsi(line)
    .replace(/\r/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Run deterministic, zero-token loop/stall/burn heuristics over a single
 * agent's `.jsonl` event log and process/worktree metrics.
 */
export function detectLogAnomalies(
  events: LoggedAgentEvent[],
  options: DetectLogAnomaliesOptions,
): DoctorAnomaly[] {
  const anomalies: DoctorAnomaly[] = [];
  const nowMs = options.nowMs ?? Date.now();
  const stallThresholdMs = options.stallThresholdMs ?? 60_000;
  const highBurnBytesThreshold = options.highBurnBytesThreshold ?? 32_768;
  const highBurnToolCallsThreshold = options.highBurnToolCallsThreshold ?? 12;

  // 1. Silent stall detection
  const isActiveStatus =
    options.status === 'starting' ||
    options.status === 'running' ||
    options.status === 'waiting_permission';

  if (options.alive !== false && isActiveStatus) {
    const lastTimestampStr =
      options.lastEventAt ??
      (events.length > 0 ? events[events.length - 1]!.timestamp : undefined);
    if (lastTimestampStr) {
      const lastEventMs = Date.parse(lastTimestampStr);
      if (Number.isFinite(lastEventMs)) {
        const idleMs = nowMs - lastEventMs;
        if (idleMs >= stallThresholdMs) {
          const idleSec = Math.round(idleMs / 1000);
          anomalies.push({
            kind: 'silent_stall',
            severity: options.status === 'waiting_permission' ? 'critical' : 'warning',
            agentId: options.agentId,
            processId: options.processId,
            pid: options.pid,
            summary:
              options.status === 'waiting_permission'
                ? `Agent "${options.agentId}" stalled waiting for permission for ${idleSec}s`
                : `Agent "${options.agentId}" produced no output/tool events for ${idleSec}s`,
            detail: `Last event at ${lastTimestampStr} (status=${options.status}).`,
            suggestedAction: `Inspect .jsonl log or run "swarm doctor stop ${options.agentId}" if wedged.`,
          });
        }
      }
    }
  }

  // 2. Tool-call cycle detection (>=3 consecutive identical or >=4 alternating A-B-A-B)
  const toolSignatures: Array<{ name: string; sig: string }> = [];
  for (const event of distinctToolCalls(events)) {
    {
      toolSignatures.push({
        name: event.name,
        sig: `${event.name}:${stableJson(event.input ?? null)}`,
      });
    }
  }

  if (toolSignatures.length >= 3) {
    let maxRun = 1;
    let currentRun = 1;
    let repeatedToolName = toolSignatures[0]!.name;

    for (let i = 1; i < toolSignatures.length; i += 1) {
      if (toolSignatures[i]!.sig === toolSignatures[i - 1]!.sig) {
        currentRun += 1;
        if (currentRun > maxRun) {
          maxRun = currentRun;
          repeatedToolName = toolSignatures[i]!.name;
        }
      } else {
        currentRun = 1;
      }
    }

    let alternatingAB = false;
    if (toolSignatures.length >= 4) {
      for (let i = 3; i < toolSignatures.length; i += 1) {
        const a1 = toolSignatures[i - 3]!;
        const b1 = toolSignatures[i - 2]!;
        const a2 = toolSignatures[i - 1]!;
        const b2 = toolSignatures[i]!;
        if (a1.sig !== b1.sig && a1.sig === a2.sig && b1.sig === b2.sig) {
          alternatingAB = true;
          repeatedToolName = `${a1.name} <-> ${b1.name}`;
          break;
        }
      }
    }

    if (maxRun >= 3 || alternatingAB) {
      anomalies.push({
        kind: 'tool_call_loop',
        severity: maxRun >= 5 ? 'critical' : 'warning',
        agentId: options.agentId,
        processId: options.processId,
        pid: options.pid,
        summary: alternatingAB
          ? `Alternating tool-call cycle detected for "${options.agentId}" (${repeatedToolName})`
          : `Repeated identical tool call "${repeatedToolName}" (${maxRun}x in a row) for "${options.agentId}"`,
        suggestedAction: `Stop "${options.agentId}" if still running and inspect recent tool inputs in the log.`,
      });
    }
  }

  // 3. Repeating error/output line loop detection
  const lineCounts = new Map<string, number>();
  for (const event of events) {
    if (event.type !== 'output') {
      continue;
    }
    for (const rawLine of event.text.split(/\r?\n/)) {
      const normalized = normalizeOutputLine(rawLine);
      if (normalized.length < 12) {
        continue;
      }
      if (!ERROR_LINE_RE.test(normalized) && normalized.length < 20) {
        continue;
      }
      if (ERROR_LINE_RE.test(normalized) || normalized.length >= 20) {
        lineCounts.set(normalized, (lineCounts.get(normalized) ?? 0) + 1);
      }
    }
  }

  let topRepeatedLine: string | null = null;
  let topRepeatedCount = 0;
  for (const [line, count] of lineCounts.entries()) {
    const threshold = ERROR_LINE_RE.test(line) ? 3 : 4;
    if (count >= threshold && count > topRepeatedCount) {
      topRepeatedLine = line;
      topRepeatedCount = count;
    }
  }

  if (topRepeatedLine !== null) {
    anomalies.push({
      kind: 'repeating_error_loop',
      severity: topRepeatedCount >= 5 ? 'critical' : 'warning',
      agentId: options.agentId,
      processId: options.processId,
      pid: options.pid,
      summary: `Repeating output/error loop (${topRepeatedCount}x) in "${options.agentId}"`,
      detail: topRepeatedLine.slice(0, 200),
      suggestedAction: `Check "${options.agentId}" log for the underlying failure before retrying.`,
    });
  }

  // 4. High token/output burn with zero worktree diff progress
  let outputBytes = options.outputBytes ?? 0;
  let toolCallCount = options.toolCallCount ?? 0;
  if (options.outputBytes === undefined) {
    outputBytes = events.reduce(
      (sum, ev) => sum + (ev.type === 'output' ? Buffer.byteLength(ev.text, 'utf8') : 0),
      0,
    );
  }
  if (options.toolCallCount === undefined) {
    toolCallCount = distinctToolCalls(events).length;
  }

  if (
    options.worktreeChangedFilesCount === 0 &&
    (outputBytes >= highBurnBytesThreshold || toolCallCount >= highBurnToolCallsThreshold)
  ) {
    anomalies.push({
      kind: 'high_burn_no_progress',
      severity: 'warning',
      agentId: options.agentId,
      processId: options.processId,
      pid: options.pid,
      summary: `High activity (${outputBytes} bytes, ${toolCallCount} tool calls) with 0 changed files in "${options.agentId}"`,
      suggestedAction: 'Review the agent prompt/logs to verify it is not spinning without making edits.',
    });
  }

  return anomalies;
}

/**
 * ACP streams a `tool_call` event per `tool_call_update`; count each
 * `toolCallId` once so progress updates do not look like repeated calls.
 */
function distinctToolCalls<E extends { type: string }>(events: E[]): Array<Extract<E, { type: 'tool_call' }>> {
  const seen = new Set<string>();
  const calls: Array<Extract<E, { type: 'tool_call' }>> = [];
  for (const event of events) {
    if (event.type !== 'tool_call') continue;
    const id = (event as { toolCallId?: string }).toolCallId;
    if (id) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    calls.push(event as Extract<E, { type: 'tool_call' }>);
  }
  return calls;
}
