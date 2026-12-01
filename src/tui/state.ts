import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { checkLaunchTrust, executablePath } from '../config/launch-policy.js';
import {
  discoverModelsForCli,
  normalizeModelSetting,
  normalizeProviderName,
  parseQualifiedModelInput,
  type DiscoveredModels,
  type UnifiedModelDiscovery,
} from '../config/models.js';
import { discoverAllInstalledModelsCached } from '../config/roster.js';
import {
  applyModelOverrides,
  resolveConfiguredAgentName,
  resolveTargetForCliModel,
  updateSwarmConfigFile,
  type SwarmConfig,
} from '../config/schema.js';
import { BlackboardService, type BoardSnapshot } from '../db/blackboard.js';
import { openBlackboardDb, resolveDbPath } from '../db/client.js';
import { ProcessRegistry, type AgentProcessRecord } from '../db/processes.js';
import { detectLogAnomalies, type DoctorAnomaly } from '../doctor/analyzers.js';
import type { LoggedAgentEvent } from '../doctor/event-log.js';
import { SwarmDoctor, type DoctorStatusReport } from '../doctor/service.js';
import { resolveDriverKind } from '../drivers/index.js';
import type {
  AgentEvent,
  AgentSession,
  AgentStatus,
  DriverKind,
  DriverMode,
  PermissionToolInfo,
} from '../drivers/types.js';
import { SwarmRunner } from '../runner/orchestrator.js';
import {
  buildUnifiedDiff,
  formatUnifiedDiffReport,
  loadMergeGateState,
  type MergeGateState,
  type UnifiedDiffSummary,
} from '../gates/index.js';
import { runSolo, soloAgent } from '../runner/solo.js';
import { parseSlashCommand, triageTask, type TriageDecision } from '../triage/router.js';
import { sanitizeLines, sanitizeTerminalText } from './sanitize.js';

export type DashboardAgentStatus =
  | 'idle'
  | 'starting'
  | 'working'
  | 'blocked'
  | 'reviewing'
  | 'completed'
  | 'failed'
  | 'stopped';

export interface AgentPaneState {
  agentName: string;
  cli: string;
  model?: string;
  role: string;
  permissions: 'read-only' | 'read-write';
  stage: 'work' | 'review';
  driverKind: DriverKind;
  status: DashboardAgentStatus;
  outputLines: string[];
  eventCount: number;
  toolCallCount: number;
  outputBytes: number;
  lastEventAt: string | null;
  changedFiles: string[];
  exitCode: number | null;
  error?: string;
}

export type ApprovalInboxItem =
  | {
      kind: 'permission';
      id: string;
      agentName: string;
      /** Agent-supplied (untrusted) prompt text, sanitized for display. */
      prompt: string;
      requestId?: string | number;
      /** Agent-declared tool details, sanitized for display. */
      tool?: PermissionToolInfo;
      /** Operator-configured permissions for the requesting agent. */
      permissions?: 'read-only' | 'read-write';
      createdAt: string;
    }
  | {
      kind: 'escalation';
      id: string;
      escalationId: number;
      agentName: string;
      question: string;
      context: string | null;
      createdAt: string;
    };

export interface TuiLogEntry {
  id: number;
  level: 'info' | 'warn' | 'error' | 'triage' | 'doctor';
  text: string;
  timestamp: string;
}

export type TuiFeedItem =
  | { id: number; kind: 'user'; text: string; timestamp: string }
  | { id: number; kind: 'system'; level: TuiLogEntry['level']; text: string; timestamp: string }
  | { id: number; kind: 'agent_output'; agentName: string; text: string; timestamp: string }
  | { id: number; kind: 'tool_call'; agentName: string; name: string; status: string; timestamp: string };

export type TuiViewMode = 'dashboard' | 'diff' | 'blackboard' | 'inbox' | 'doctor' | 'models';

export interface ModelPickerOption {
  value: string | null;
  cli?: string;
  label: string;
  description: string;
  isCurrent: boolean;
}

export interface TuiState {
  repoRoot: string;
  dbPath: string;
  config: SwarmConfig;
  activeRunId: string | null;
  runPhase: 'idle' | 'solo' | 'swarm';
  lastTask: string;
  lastTriage: TriageDecision | null;
  agents: AgentPaneState[];
  focusedAgentIndex: number;
  modelPickerAgentIndex: number;
  modelPickerOptionIndex: number;
  discoveredModelsByCli: Record<string, DiscoveredModels>;
  loadingModelsForCli: string | null;
  unifiedModels: UnifiedModelDiscovery | null;
  loadingUnifiedModels: boolean;
  viewMode: TuiViewMode;
  inbox: ApprovalInboxItem[];
  selectedInboxIndex: number;
  watchdogAlerts: DoctorAnomaly[];
  board: BoardSnapshot | null;
  diffSummary: UnifiedDiffSummary | null;
  doctorReport: DoctorStatusReport | null;
  messages: TuiLogEntry[];
  feed: TuiFeedItem[];
  feedScrollOffset: number;
  collapseTools: boolean;
}

export interface TuiControllerOptions {
  repoRoot: string;
  config: SwarmConfig;
  configPath?: string;
  dbPath?: string;
  runId?: string;
  driverOverride?: DriverMode;
  keepWorktrees?: boolean;
  stallThresholdMs?: number;
  skipWatchdogTimer?: boolean;
  discoverModels?: (cli: string, options?: { refresh?: boolean }) => Promise<DiscoveredModels>;
  discoverAllModels?: (options?: { refresh?: boolean }) => Promise<UnifiedModelDiscovery>;
}

const MAX_OUTPUT_LINES = 120;
const MAX_RECENT_LOG_EVENTS = 250;
const MAX_MESSAGES = 40;
const MAX_FEED_ITEMS = 200;

export function mapToDashboardStatus(
  status: AgentStatus,
  stage: 'work' | 'review',
): DashboardAgentStatus {
  switch (status) {
    case 'waiting_permission':
      return 'blocked';
    case 'running':
      return stage === 'review' ? 'reviewing' : 'working';
    case 'killed':
      return 'stopped';
    case 'starting':
      return 'starting';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sanitizeToolInfo(tool: PermissionToolInfo | undefined): PermissionToolInfo | undefined {
  if (!tool) return undefined;
  const clean: PermissionToolInfo = {};
  if (tool.kind) clean.kind = sanitizeTerminalText(tool.kind, { maxLength: 40 });
  if (tool.title) clean.title = sanitizeTerminalText(tool.title, { maxLength: 200 });
  if (tool.toolCallId) clean.toolCallId = sanitizeTerminalText(tool.toolCallId, { maxLength: 80 });
  if (tool.input) clean.input = sanitizeTerminalText(tool.input, { maxLength: 500 });
  if (tool.locations?.length) {
    clean.locations = tool.locations.map((loc) => sanitizeTerminalText(loc, { maxLength: 200 }));
  }
  return clean;
}

function createInitialAgentPanes(
  repoRoot: string,
  config: SwarmConfig,
  driverOverride?: DriverMode,
): AgentPaneState[] {
  return Object.entries(config.agents).map(([agentName, cfg]) => {
    const stage =
      cfg.stage ?? (agentName === 'auditor' && cfg.permissions === 'read-only' ? 'review' : 'work');
    const driverKind = resolveDriverKind({
      agentName,
      cli: cfg.cli,
      role: cfg.role,
      permissions: cfg.permissions,
      worktreePath: repoRoot,
      repoRoot,
      prompt: '',
      dbPath: '',
      runId: '',
      driverMode: driverOverride ?? cfg.driver,
    });

    return {
      agentName,
      cli: cfg.cli,
      ...(cfg.model ? { model: cfg.model } : {}),
      role: cfg.role,
      permissions: cfg.permissions,
      stage,
      driverKind,
      status: 'idle',
      outputLines: [],
      eventCount: 0,
      toolCallCount: 0,
      outputBytes: 0,
      lastEventAt: null,
      changedFiles: [],
      exitCode: null,
    };
  });
}

function appendLines(existing: string[], addition: string[]): string[] {
  const merged = [...existing, ...addition];
  return merged.length > MAX_OUTPUT_LINES
    ? merged.slice(merged.length - MAX_OUTPUT_LINES)
    : merged;
}

/**
 * Stateful controller backing the Ink TUI dashboard, approval inbox,
 * front-door triage router, and live loop/stall watchdog.
 */
export class TuiController {
  private state: TuiState;
  private readonly listeners = new Set<(state: TuiState) => void>();
  private readonly permissionResolvers = new Map<
    string,
    (allow: boolean) => Promise<void> | void
  >();
  private readonly recentEventsByAgent = new Map<string, LoggedAgentEvent[]>();
  private readonly driverOverride?: DriverMode;
  private readonly configPath?: string;
  private readonly keepWorktrees: boolean;
  private readonly stallThresholdMs: number;
  private readonly configuredRunId?: string;
  private readonly discoverModels: (
    cli: string,
    options?: { refresh?: boolean },
  ) => Promise<DiscoveredModels>;
  private readonly discoverAllModels: (
    options?: { refresh?: boolean },
  ) => Promise<UnifiedModelDiscovery>;

  private activeAbort: AbortController | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private readonly seenToolCallIds = new Map<string, Set<string>>();
  private swarmRunCount = 0;
  private disposed = false;
  private soloHistory = '';
  private nextMessageId = 1;
  private nextFeedId = 1;
  private nextInboxId = 1;

  constructor(options: TuiControllerOptions) {
    const repoRoot = resolve(options.repoRoot);
    const dbPath = resolveDbPath(options.dbPath, repoRoot);
    this.driverOverride = options.driverOverride;
    this.configPath = options.configPath;
    this.keepWorktrees = options.keepWorktrees ?? false;
    this.stallThresholdMs = options.stallThresholdMs ?? 60_000;
    this.configuredRunId = options.runId;
    this.discoverModels = options.discoverModels ?? ((cli, opts) => discoverModelsForCli(cli, opts));
    this.discoverAllModels =
      options.discoverAllModels ?? ((opts) => discoverAllInstalledModelsCached(opts));

    const initialNotice = `Ready in ${repoRoot} (triage.mode=${options.config.triage.mode}). Type a task, /swarm, /doctor, or /help.`;
    const initialTimestamp = nowIso();

    this.state = {
      repoRoot,
      dbPath,
      config: options.config,
      activeRunId: options.runId ?? null,
      runPhase: 'idle',
      lastTask: '',
      lastTriage: null,
      agents: createInitialAgentPanes(repoRoot, options.config, options.driverOverride),
      focusedAgentIndex: 0,
      modelPickerAgentIndex: -1,
      modelPickerOptionIndex: 0,
      discoveredModelsByCli: {},
      loadingModelsForCli: null,
      unifiedModels: null,
      loadingUnifiedModels: false,
      viewMode: 'dashboard',
      inbox: [],
      selectedInboxIndex: 0,
      watchdogAlerts: [],
      board: null,
      diffSummary: null,
      doctorReport: null,
      messages: [
        {
          id: this.nextMessageId++,
          level: 'info',
          text: initialNotice,
          timestamp: initialTimestamp,
        },
      ],
      feed: [
        {
          id: this.nextFeedId++,
          kind: 'system',
          level: 'info',
          text: initialNotice,
          timestamp: initialTimestamp,
        },
      ],
      feedScrollOffset: 0,
      collapseTools: false,
    };

    if (!options.skipWatchdogTimer) {
      this.watchdogTimer = setInterval(() => {
        this.tick();
      }, 5000);
      this.watchdogTimer.unref();
    }
  }

  getState(): TuiState {
    return this.state;
  }

  /**
   * Periodic refresh during an active swarm: pull new escalations into the
   * inbox and re-evaluate the watchdog.
   */
  tick(): void {
    if (this.state.runPhase !== 'swarm' || this.disposed) {
      return;
    }
    try {
      this.refreshBoard(false);
    } catch (error) {
      // The board can be briefly locked by agents; the next tick retries.
      this.pushMessage('warn', `Blackboard refresh failed: ${errorText(error)}`);
    }
    this.evaluateWatchdog();
  }

  subscribe(listener: (state: TuiState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    this.clampInboxIndex();
    this.state = { ...this.state };
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  private clampInboxIndex(): void {
    if (this.state.inbox.length === 0) {
      this.state.selectedInboxIndex = 0;
      return;
    }
    this.state.selectedInboxIndex = Math.max(
      0,
      Math.min(this.state.selectedInboxIndex, this.state.inbox.length - 1),
    );
  }

  private appendFeedItem(item: TuiFeedItem): void {
    const next = [...this.state.feed, item];
    this.state.feed =
      next.length > MAX_FEED_ITEMS ? next.slice(next.length - MAX_FEED_ITEMS) : next;
  }

  private appendAgentOutputFeed(agentName: string, rawText: string, timestamp: string): void {
    const cleanText = sanitizeTerminalText(rawText, { multiline: true, maxLength: 4000 }).trim();
    if (!cleanText) return;
    const prev = this.state.feed[this.state.feed.length - 1];
    if (
      prev &&
      prev.kind === 'agent_output' &&
      prev.agentName === agentName &&
      prev.text.length + cleanText.length + 1 <= 4000
    ) {
      const prevMs = Date.parse(prev.timestamp);
      const curMs = Date.parse(timestamp);
      if (Number.isFinite(prevMs) && Number.isFinite(curMs) && curMs - prevMs < 3000) {
        const updated = [...this.state.feed];
        updated[updated.length - 1] = {
          ...prev,
          text: `${prev.text}\n${cleanText}`,
          timestamp,
        };
        this.state.feed = updated;
        return;
      }
    }
    this.appendFeedItem({
      id: this.nextFeedId++,
      kind: 'agent_output',
      agentName,
      text: cleanText,
      timestamp,
    });
  }

  clearFeed(): void {
    const ts = nowIso();
    const notice = 'Activity stream cleared.';
    this.state.feed = [
      {
        id: this.nextFeedId++,
        kind: 'system',
        level: 'info',
        text: notice,
        timestamp: ts,
      },
    ];
    this.state.feedScrollOffset = 0;
    this.emit();
  }

  scrollFeed(delta: number): void {
    const maxOffset = Math.max(0, this.state.feed.length - 1);
    const next = Math.max(0, Math.min(maxOffset, this.state.feedScrollOffset + delta));
    if (next === this.state.feedScrollOffset) return;
    this.state.feedScrollOffset = next;
    this.emit();
  }

  resetFeedScroll(): void {
    if (this.state.feedScrollOffset === 0) return;
    this.state.feedScrollOffset = 0;
    this.emit();
  }

  toggleCollapseTools(): void {
    this.state.collapseTools = !this.state.collapseTools;
    this.emit();
  }

  moveInboxSelection(delta: number): void {
    if (this.state.inbox.length === 0) {
      this.state.selectedInboxIndex = 0;
      return;
    }
    const maxIdx = this.state.inbox.length - 1;
    const next = Math.max(0, Math.min(maxIdx, this.state.selectedInboxIndex + delta));
    if (next === this.state.selectedInboxIndex) return;
    this.state.selectedInboxIndex = next;
    this.emit();
  }

  async respondToSelectedInboxItem(allow: boolean): Promise<boolean> {
    if (this.state.inbox.length === 0) {
      this.pushMessage('warn', 'No pending items in approval inbox.');
      return false;
    }
    this.clampInboxIndex();
    const selected = this.state.inbox[this.state.selectedInboxIndex];
    if (!selected) {
      this.pushMessage('warn', 'No pending items in approval inbox.');
      return false;
    }
    if (selected.kind === 'escalation') {
      this.pushMessage(
        'warn',
        `Selected item #${selected.escalationId} is an escalation. Answer with /resolve ${selected.escalationId} <answer>.`,
      );
      return false;
    }
    return this.respondToPermission(selected.id, allow);
  }

  async refreshDiff(): Promise<UnifiedDiffSummary | null> {
    this.refreshBoard(false);
    let targetRunId = this.state.activeRunId ?? this.state.board?.runId;
    let gate: MergeGateState | undefined;
    if (this.state.dbPath === ':memory:' || existsSync(this.state.dbPath)) {
      const db = openBlackboardDb(this.state.dbPath);
      try {
        targetRunId ??= new ProcessRegistry(db).getLatestRun()?.runId;
        if (targetRunId) {
          gate = loadMergeGateState(db, targetRunId, this.state.config);
        }
      } finally {
        db.close();
      }
    }
    targetRunId ??= 'default';
    try {
      const summary = await buildUnifiedDiff({
        repoRoot: this.state.repoRoot,
        runId: targetRunId,
        gate,
      });
      this.state.diffSummary = summary;
      this.state.viewMode = 'diff';
      this.pushMessage('info', formatUnifiedDiffReport(summary).trimEnd());
      return summary;
    } catch (error) {
      this.pushMessage('error', errorText(error));
      return null;
    }
  }

  pushMessage(
    level: TuiLogEntry['level'],
    text: string,
  ): void {
    const cleanText = sanitizeTerminalText(text, { multiline: true, maxLength: 4000 });
    const ts = nowIso();
    const entry: TuiLogEntry = {
      id: this.nextMessageId++,
      level,
      text: cleanText,
      timestamp: ts,
    };
    const next = [...this.state.messages, entry];
    this.state.messages = next.length > MAX_MESSAGES ? next.slice(next.length - MAX_MESSAGES) : next;
    this.appendFeedItem({
      id: this.nextFeedId++,
      kind: 'system',
      level,
      text: cleanText,
      timestamp: ts,
    });
    this.emit();
  }

  setViewMode(mode: TuiViewMode): void {
    if (this.state.viewMode === mode) {
      return;
    }
    this.state.viewMode = mode;
    if (mode === 'blackboard') {
      this.refreshBoard(false);
    }
    this.emit();
  }

  cycleFocusedAgent(delta = 1): void {
    if (this.state.agents.length === 0) {
      return;
    }
    const len = this.state.agents.length;
    this.state.focusedAgentIndex =
      ((this.state.focusedAgentIndex + delta) % len + len) % len;
    this.emit();
  }

  selectAgent(index: number): void {
    if (index < 0 || index >= this.state.agents.length) {
      return;
    }
    this.state.focusedAgentIndex = index;
    this.emit();
  }

  private activeDefaultModelInfo(): { agentName?: string; cli?: string; model?: string } {
    try {
      const name = resolveConfiguredAgentName(this.state.config);
      const agent = this.state.config.agents[name];
      return {
        agentName: name,
        cli: agent ? normalizeProviderName(agent.cli) : undefined,
        model: agent?.model,
      };
    } catch {
      return {};
    }
  }

  getModelPickerOptions(agentIndex = this.state.modelPickerAgentIndex): ModelPickerOption[] {
    if (agentIndex === -1) {
      const active = this.activeDefaultModelInfo();
      const choices = this.state.unifiedModels?.choices ?? [];
      const options: ModelPickerOption[] = choices.map((choice) => ({
        value: choice.id,
        cli: choice.cli,
        label: choice.id
          ? choice.label !== choice.id
            ? `${choice.label} (${choice.id})`
            : choice.id
          : 'CLI default',
        description: choice.id ? choice.description : `Let ${choice.cli} choose its default model`,
        isCurrent:
          choice.cli === active.cli && (choice.id ?? undefined) === active.model,
      }));
      if (active.cli && !options.some((opt) => opt.isCurrent)) {
        options.unshift({
          value: active.model ?? null,
          cli: active.cli,
          label: active.model ?? 'CLI default',
          description: 'Active default configuration',
          isCurrent: true,
        });
      }
      return options;
    }

    const pane = this.state.agents[agentIndex];
    if (!pane) return [];
    const currentModel = this.state.config.agents[pane.agentName]?.model ?? pane.model;
    const discovered = this.state.discoveredModelsByCli[pane.cli]?.models ?? [];
    const options: ModelPickerOption[] = [
      {
        value: null,
        label: 'CLI default',
        description: `Let ${pane.cli} choose its default model`,
        isCurrent: !currentModel,
      },
      ...discovered.map((m) => ({
        value: m.id,
        label: m.id,
        description: m.label !== m.id ? m.label : m.description,
        isCurrent: currentModel === m.id,
      })),
    ];
    if (currentModel && !discovered.some((m) => m.id === currentModel)) {
      options.push({
        value: currentModel,
        label: currentModel,
        description: 'Configured / custom model',
        isCurrent: true,
      });
    }
    return options;
  }

  private syncModelPickerOptionIndex(agentIndex: number): void {
    const options = this.getModelPickerOptions(agentIndex);
    const currentIdx = options.findIndex((opt) => opt.isCurrent);
    this.state.modelPickerOptionIndex = currentIdx >= 0 ? currentIdx : 0;
  }

  async loadUnifiedModels(refresh = false): Promise<void> {
    if (!refresh && this.state.unifiedModels) {
      return;
    }
    this.state.loadingUnifiedModels = true;
    this.emit();
    const result = await this.discoverAllModels({ refresh });
    if (this.disposed) return;
    this.state.unifiedModels = result;
    this.state.discoveredModelsByCli = {
      ...this.state.discoveredModelsByCli,
      ...result.byCli,
    };
    this.state.loadingUnifiedModels = false;
    if (this.state.viewMode === 'models' && this.state.modelPickerAgentIndex === -1) {
      this.syncModelPickerOptionIndex(-1);
    }
    this.emit();
  }

  async loadModelsForCli(cli: string, refresh = false): Promise<void> {
    if (!refresh && this.state.discoveredModelsByCli[cli]) {
      return;
    }
    this.state.loadingModelsForCli = cli;
    this.emit();
    const result = await this.discoverModels(cli, { refresh });
    if (this.disposed) return;
    this.state.discoveredModelsByCli = {
      ...this.state.discoveredModelsByCli,
      [cli]: result,
    };
    if (this.state.loadingModelsForCli === cli) {
      this.state.loadingModelsForCli = null;
    }
    const activePane = this.state.agents[this.state.modelPickerAgentIndex];
    if (this.state.viewMode === 'models' && activePane?.cli === cli) {
      this.syncModelPickerOptionIndex(this.state.modelPickerAgentIndex);
    }
    this.emit();
  }

  refreshModelPickerModels(): void {
    if (this.state.modelPickerAgentIndex === -1) {
      void this.loadUnifiedModels(true);
      return;
    }
    const pane = this.state.agents[this.state.modelPickerAgentIndex];
    if (!pane) return;
    void this.loadModelsForCli(pane.cli, true);
  }

  openModelPicker(agentNameOrCli?: string): void {
    if (this.state.agents.length === 0) {
      this.pushMessage('warn', 'No agents configured in swarm.yaml.');
      return;
    }
    let idx = -1;
    if (agentNameOrCli) {
      const matched = this.state.agents.findIndex(
        (pane) => pane.agentName === agentNameOrCli || pane.cli === agentNameOrCli,
      );
      if (matched >= 0) idx = matched;
    }
    this.state.modelPickerAgentIndex = idx;
    this.syncModelPickerOptionIndex(idx);
    this.state.viewMode = 'models';
    this.emit();
    if (idx === -1) {
      void this.loadUnifiedModels();
    } else {
      const selected = this.state.agents[idx];
      if (selected) {
        void this.loadModelsForCli(selected.cli);
      }
    }
  }

  moveModelPickerAgent(delta: number): void {
    if (this.state.agents.length === 0) return;
    // Cycle across [-1 (Default model-first), 0 .. agents.length - 1]
    const total = this.state.agents.length + 1;
    const shifted = this.state.modelPickerAgentIndex + 1;
    const next = (((shifted + delta) % total) + total) % total - 1;
    this.state.modelPickerAgentIndex = next;
    this.syncModelPickerOptionIndex(next);
    this.emit();
    if (next === -1) {
      void this.loadUnifiedModels();
    } else {
      const selected = this.state.agents[next];
      if (selected) {
        void this.loadModelsForCli(selected.cli);
      }
    }
  }

  moveModelPickerOption(delta: number): void {
    const options = this.getModelPickerOptions();
    if (options.length === 0) return;
    const len = options.length;
    this.state.modelPickerOptionIndex =
      ((this.state.modelPickerOptionIndex + delta) % len + len) % len;
    this.emit();
  }

  applySelectedModelPickerOption(): void {
    const options = this.getModelPickerOptions();
    const chosen = options[this.state.modelPickerOptionIndex];
    if (!chosen) return;
    if (this.state.modelPickerAgentIndex === -1) {
      if (chosen.cli) {
        this.selectDefaultModel(chosen.cli, chosen.value);
      } else {
        this.setAgentModel(undefined, chosen.value);
      }
      this.syncModelPickerOptionIndex(-1);
      this.emit();
      return;
    }
    const pane = this.state.agents[this.state.modelPickerAgentIndex];
    if (!pane) return;
    this.setAgentModel(pane.agentName, chosen.value);
    this.syncModelPickerOptionIndex(this.state.modelPickerAgentIndex);
    this.emit();
  }

  setSelectedPickerAgentAsDefault(): void {
    if (this.state.modelPickerAgentIndex < 0) return;
    const pane = this.state.agents[this.state.modelPickerAgentIndex];
    if (!pane) return;
    this.setDefaultAgent(pane.agentName);
  }

  private syncPanesWithConfig(config: SwarmConfig): void {
    this.state.config = config;
    this.state.agents = this.state.agents.map((pane) => {
      const cfg = config.agents[pane.agentName];
      if (!cfg) return pane;
      const driverKind = resolveDriverKind({
        agentName: pane.agentName,
        cli: cfg.cli,
        role: cfg.role,
        permissions: cfg.permissions,
        worktreePath: this.state.repoRoot,
        repoRoot: this.state.repoRoot,
        prompt: '',
        dbPath: this.state.dbPath,
        runId: this.state.activeRunId ?? '',
        driverMode: this.driverOverride ?? cfg.driver,
      });
      const next: AgentPaneState = { ...pane, cli: cfg.cli, driverKind };
      if (cfg.model) next.model = cfg.model;
      else delete next.model;
      return next;
    });
  }

  selectDefaultModel(cli: string, modelInput: string | null): void {
    const target = resolveTargetForCliModel(this.state.config, cli);
    const normalized = normalizeModelSetting(modelInput);
    const shouldPersist = Boolean(this.configPath && existsSync(this.configPath));
    const nextConfig = shouldPersist
      ? updateSwarmConfigFile(this.configPath!, {
          agent: target.agentName,
          ...(target.updateCli ? { cli } : {}),
          model: normalized ?? null,
          defaultAgent: target.agentName,
        }).config
      : applyModelOverrides(this.state.config, {
          agent: target.agentName,
          ...(target.updateCli ? { cli } : {}),
          model: normalized ?? null,
          defaultAgent: target.agentName,
        });
    this.syncPanesWithConfig(nextConfig);
    const effectiveCli = nextConfig.agents[target.agentName]?.cli ?? cli;
    this.pushMessage(
      'info',
      `Active default model: ${normalized ?? 'CLI default'} [${effectiveCli}] (role: ${target.agentName}${shouldPersist ? ', saved to swarm.yaml' : ''}).`,
    );
  }

  setAgentModel(agentTarget: string | undefined, modelInput: string | null): void {
    const resolved = resolveConfiguredAgentName(this.state.config, agentTarget);
    const normalized = normalizeModelSetting(modelInput);
    const shouldPersist = Boolean(this.configPath && existsSync(this.configPath));
    const nextConfig = shouldPersist
      ? updateSwarmConfigFile(this.configPath!, {
          agent: resolved,
          model: normalized ?? null,
        }).config
      : applyModelOverrides(this.state.config, {
          agent: resolved,
          model: normalized ?? null,
        });
    this.syncPanesWithConfig(nextConfig);
    const cli = nextConfig.agents[resolved]?.cli ?? resolved;
    this.pushMessage(
      'info',
      `Set model for ${resolved} (${cli}) to ${normalized ?? 'CLI default'}${shouldPersist ? ' (saved to swarm.yaml)' : ''}.`,
    );
  }

  setDefaultAgent(agentTarget: string): void {
    const resolved = resolveConfiguredAgentName(this.state.config, agentTarget);
    const shouldPersist = Boolean(this.configPath && existsSync(this.configPath));
    const nextConfig = shouldPersist
      ? updateSwarmConfigFile(this.configPath!, {
          defaultAgent: resolved,
        }).config
      : applyModelOverrides(this.state.config, {
          defaultAgent: resolved,
        });
    this.syncPanesWithConfig(nextConfig);
    this.pushMessage(
      'info',
      `Set default_agent to ${resolved}${shouldPersist ? ' (saved to swarm.yaml)' : ''}.`,
    );
  }

  enqueuePermission(
    agentName: string,
    prompt: string,
    requestId: string | number | undefined,
    resolver: (allow: boolean) => Promise<void> | void,
    details: { tool?: PermissionToolInfo; permissions?: 'read-only' | 'read-write' } = {},
  ): string {
    const id = `perm-${this.nextInboxId++}`;
    this.permissionResolvers.set(id, resolver);
    const cleanPrompt = sanitizeTerminalText(prompt, { maxLength: 300 });
    const tool = sanitizeToolInfo(details.tool);
    const permissions =
      this.state.agents.find((pane) => pane.agentName === agentName)?.permissions ?? details.permissions;
    // Oldest first, so the item an operator has been reading never shifts position.
    this.state.inbox = [
      ...this.state.inbox,
      {
        kind: 'permission',
        id,
        agentName,
        prompt: cleanPrompt,
        requestId,
        ...(tool ? { tool } : {}),
        ...(permissions ? { permissions } : {}),
        createdAt: nowIso(),
      },
    ];
    this.updateAgentPane(agentName, (pane) => ({
      ...pane,
      status: 'blocked',
      outputLines: appendLines(pane.outputLines, [
        `[permission ${id}] ${tool?.kind ?? 'unknown'}: ${tool?.title ?? cleanPrompt}`,
      ]),
    }));
    this.emit();
    return id;
  }

  async respondToPermission(
    itemIdOrLatest: string | undefined,
    allow: boolean,
  ): Promise<boolean> {
    const pending = this.state.inbox.filter(
      (item): item is Extract<ApprovalInboxItem, { kind: 'permission' }> =>
        item.kind === 'permission',
    );
    let target: Extract<ApprovalInboxItem, { kind: 'permission' }> | undefined;
    if (itemIdOrLatest) {
      target = pending.find((item) => item.id === itemIdOrLatest);
      if (!target) {
        this.pushMessage(
          'warn',
          `No pending permission request "${itemIdOrLatest}".${pending.length ? ` Pending: ${pending.map((item) => item.id).join(', ')}` : ''}`,
        );
        return false;
      }
    } else if (pending.length === 1) {
      target = pending[0];
    } else if (pending.length === 0) {
      this.pushMessage('warn', 'No pending permission request in inbox.');
      return false;
    } else {
      // Never guess: a request can arrive between reading the inbox and pressing Enter.
      this.pushMessage(
        'warn',
        `${pending.length} permission requests are pending; specify one: ${pending.map((item) => item.id).join(', ')}`,
      );
      return false;
    }

    const resolver = this.permissionResolvers.get(target.id);
    this.permissionResolvers.delete(target.id);
    this.state.inbox = this.state.inbox.filter((item) => item.id !== target.id);

    this.markUnblockedIfClear(target.agentName);
    this.emit();

    if (resolver) {
      try {
        await resolver(allow);
      } catch (error) {
        this.pushMessage('error', `Could not deliver decision for ${target.id}: ${errorText(error)}`);
        return false;
      }
    }
    this.pushMessage(
      'info',
      `${allow ? 'Approved' : 'Denied'} permission ${target.id} for ${target.agentName}.`,
    );
    return true;
  }

  private markUnblockedIfClear(agentName: string): void {
    const stillPending = this.state.inbox.some(
      (item) => item.kind === 'permission' && item.agentName === agentName,
    );
    if (stillPending) {
      return;
    }
    this.updateAgentPane(agentName, (pane) => {
      if (pane.status !== 'blocked') {
        return pane;
      }
      return {
        ...pane,
        status: pane.stage === 'review' ? 'reviewing' : 'working',
      };
    });
  }

  resolveEscalation(escalationId: number, answer: string): void {
    if (this.state.dbPath !== ':memory:' && !existsSync(this.state.dbPath)) {
      throw new Error(`No blackboard database at ${this.state.dbPath}`);
    }
    const db = openBlackboardDb(this.state.dbPath);
    try {
      const registry = new ProcessRegistry(db);
      const runId =
        this.state.activeRunId ??
        registry.getLatestRun()?.runId ??
        'default';
      const blackboard = new BlackboardService(db, runId);
      blackboard.resolveEscalation({ escalationId, answer });
    } finally {
      db.close();
    }
    this.pushMessage('info', `Resolved escalation #${escalationId}: ${answer}`);
    this.refreshBoard(true);
  }

  refreshBoard(notify = true): void {
    if (this.state.dbPath !== ':memory:' && !existsSync(this.state.dbPath)) {
      this.state.board = null;
      if (notify) {
        this.emit();
      }
      return;
    }

    const db = openBlackboardDb(this.state.dbPath);
    try {
      const registry = new ProcessRegistry(db);
      const runId =
        this.state.activeRunId ??
        registry.getLatestRun()?.runId ??
        'default';
      const blackboard = new BlackboardService(db, runId);
      const snapshot = blackboard.readBoard();
      this.state.board = snapshot;

      const permissionItems = this.state.inbox.filter(
        (item) => item.kind === 'permission',
      );
      const escalationItems: ApprovalInboxItem[] = snapshot.escalations
        .filter((esc) => esc.status === 'open')
        .map((esc) => ({
          kind: 'escalation',
          id: `esc-${esc.id}`,
          escalationId: esc.id,
          agentName: sanitizeTerminalText(esc.agentId, { maxLength: 80 }),
          question: sanitizeTerminalText(esc.question, { maxLength: 500 }),
          context: esc.context === null ? null : sanitizeTerminalText(esc.context, { maxLength: 1000 }),
          createdAt: esc.createdAt,
        }));
      this.state.inbox = [...permissionItems, ...escalationItems];
    } finally {
      db.close();
    }

    if (notify) {
      this.emit();
    }
  }

  async runDoctorStatus(): Promise<DoctorStatusReport> {
    const doctor = new SwarmDoctor({
      repoRoot: this.state.repoRoot,
      dbPath: this.state.dbPath,
      stallThresholdMs: this.stallThresholdMs,
    });
    const report = await doctor.status({ runId: this.state.activeRunId ?? undefined });
    this.state.doctorReport = report;
    this.state.watchdogAlerts = report.anomalies;
    this.pushMessage(
      report.healthy ? 'doctor' : 'warn',
      `Doctor status: ${report.healthy ? 'HEALTHY' : `${report.anomalies.length} issue(s) detected`}`,
    );
    this.emit();
    return report;
  }

  handleAgentEvent(event: AgentEvent, session?: AgentSession): void {
    // ACP streams tool_call then several tool_call_update events for one call.
    // Only the first event per toolCallId counts as a new call.
    let repeatToolUpdate = false;
    if (event.type === 'tool_call' && event.toolCallId) {
      const seen = this.seenToolCallIds.get(event.agentName) ?? new Set<string>();
      repeatToolUpdate = seen.has(event.toolCallId);
      if (!repeatToolUpdate) {
        seen.add(event.toolCallId);
        if (seen.size > 2048) {
          seen.delete(seen.values().next().value!);
        }
        this.seenToolCallIds.set(event.agentName, seen);
      }
    }

    if (!repeatToolUpdate) {
      const events = this.recentEventsByAgent.get(event.agentName) ?? [];
      events.push(event);
      if (events.length > MAX_RECENT_LOG_EVENTS) {
        events.splice(0, events.length - MAX_RECENT_LOG_EVENTS);
      }
      this.recentEventsByAgent.set(event.agentName, events);
    }

    this.ensureAgentPane(event.agentName);
    this.updateAgentPane(event.agentName, (pane) => {
      const next: AgentPaneState = {
        ...pane,
        eventCount: pane.eventCount + 1,
        lastEventAt: event.timestamp,
      };

      switch (event.type) {
        case 'status':
          next.status = mapToDashboardStatus(event.status, pane.stage);
          break;
        case 'tool_call':
          if (!repeatToolUpdate) {
            next.toolCallCount += 1;
            this.appendFeedItem({
              id: this.nextFeedId++,
              kind: 'tool_call',
              agentName: event.agentName,
              name: sanitizeTerminalText(event.name, { maxLength: 200 }),
              status: sanitizeTerminalText(event.status, { maxLength: 40 }),
              timestamp: event.timestamp,
            });
          }
          next.outputLines = appendLines(pane.outputLines, [
            `[tool] ${sanitizeTerminalText(event.name, { maxLength: 200 })} (${sanitizeTerminalText(event.status, { maxLength: 40 })})`,
          ]);
          break;
        case 'output': {
          next.outputBytes += Buffer.byteLength(event.text, 'utf8');
          const splitLines = sanitizeLines(event.text);
          if (splitLines.length > 0) {
            next.outputLines = appendLines(pane.outputLines, splitLines);
          }
          this.appendAgentOutputFeed(event.agentName, event.text, event.timestamp);
          break;
        }
        case 'permission_prompt':
          next.status = 'blocked';
          break;
        case 'exit':
          next.exitCode = event.code;
          next.status =
            event.code === 0 ? 'completed' : event.signal ? 'stopped' : 'failed';
          break;
      }

      return next;
    });

    if (event.type === 'permission_resolved' || event.type === 'exit') {
      this.state.inbox = this.state.inbox.filter(item => {
        if (item.kind !== 'permission' || item.agentName !== event.agentName ||
            (event.type === 'permission_resolved' && item.requestId !== event.requestId)) return true;
        this.permissionResolvers.delete(item.id);
        return false;
      });
      if (event.type === 'permission_resolved') {
        this.markUnblockedIfClear(event.agentName);
      }
    }
    if (event.type === 'permission_prompt' && session) {
      this.enqueuePermission(
        event.agentName,
        event.prompt,
        event.requestId,
        async (allow) => {
          await session.respondPermission(event.requestId, allow);
        },
        { tool: event.tool, permissions: event.permissions },
      );
    } else {
      this.evaluateWatchdog(false);
      this.emit();
    }
  }

  evaluateWatchdog(notify = true): void {
    const alerts: DoctorAnomaly[] = [];
    const nowMs = Date.now();

    for (const pane of this.state.agents) {
      const events = this.recentEventsByAgent.get(pane.agentName) ?? [];
      if (events.length === 0 && pane.status === 'idle') {
        continue;
      }
      const mappedStatus: AgentProcessRecord['status'] | undefined =
        pane.status === 'idle'
          ? undefined
          : pane.status === 'blocked'
            ? 'waiting_permission'
            : pane.status === 'working' || pane.status === 'reviewing'
              ? 'running'
              : pane.status;

      const alive =
        pane.status === 'starting' ||
        pane.status === 'working' ||
        pane.status === 'reviewing' ||
        pane.status === 'blocked';

      const found = detectLogAnomalies(events, {
        agentId: pane.agentName,
        status: mappedStatus,
        alive,
        lastEventAt: pane.lastEventAt ?? undefined,
        nowMs,
        stallThresholdMs: this.stallThresholdMs,
        outputBytes: pane.outputBytes,
        toolCallCount: pane.toolCallCount,
        // Read-only agents never change files by design, and live runs only learn
        // the changed-file count after diff collection, so skip burn checks then.
        worktreeChangedFilesCount:
          pane.permissions === 'read-only' || this.state.runPhase === 'swarm'
            ? undefined
            : pane.changedFiles.length,
      });
      alerts.push(...found);
    }

    this.state.watchdogAlerts = alerts;
    if (notify) {
      this.emit();
    }
  }

  private ensureAgentPane(agentName: string): void {
    if (this.state.agents.some((pane) => pane.agentName === agentName)) {
      return;
    }
    this.state.agents = [
      ...this.state.agents,
      {
        agentName,
        cli: agentName,
        role: 'Agent',
        permissions: 'read-only',
        stage: 'work',
        driverKind: 'pty',
        status: 'idle',
        outputLines: [],
        eventCount: 0,
        toolCallCount: 0,
        outputBytes: 0,
        lastEventAt: null,
        changedFiles: [],
        exitCode: null,
      },
    ];
  }

  private updateAgentPane(
    agentName: string,
    updater: (pane: AgentPaneState) => AgentPaneState,
  ): void {
    this.state.agents = this.state.agents.map((pane) =>
      pane.agentName === agentName ? updater(pane) : pane,
    );
  }

  cancelActiveRun(): boolean {
    if (!this.activeAbort) {
      return false;
    }
    this.activeAbort.abort('sigint');
    this.pushMessage('warn', 'Aborting active run (SIGINT)...');
    return true;
  }

  async submitInput(rawInput: string): Promise<'continue' | 'exit'> {
    const trimmed = rawInput.trim();
    if (!trimmed) {
      return 'continue';
    }

    const command = parseSlashCommand(trimmed);
    if (command.kind !== 'clear' && command.kind !== 'exit') {
      this.appendFeedItem({
        id: this.nextFeedId++,
        kind: 'user',
        text: sanitizeTerminalText(trimmed, { multiline: true, maxLength: 4000 }),
        timestamp: nowIso(),
      });
      this.state.feedScrollOffset = 0;
    }

    switch (command.kind) {
      case 'invalid':
        this.pushMessage('warn', command.message);
        return 'continue';

      case 'clear':
        this.clearFeed();
        return 'continue';

      case 'exit':
        this.cancelActiveRun();
        return 'exit';

      case 'help':
        this.pushMessage(
          'info',
          'Commands: /swarm <task>, /solo <task>, /model [agent] [model|default], /board, /diff, /doctor [status|stop <target>|fix], /approve [perm-id], /deny [perm-id], /resolve <id> <answer>, /clear, /exit. Keys: Tab complete/next agent, Ctrl+G diff, Ctrl+B board, Ctrl+A inbox, Ctrl+D doctor, Ctrl+P models, Ctrl+O fold tools, PageUp/PageDown scroll, Esc back, Ctrl+C cancel/exit',
        );
        return 'continue';

      case 'model':
        try {
          if (command.args.length === 0) {
            this.openModelPicker();
          } else if (
            command.args.length === 1 &&
            Object.prototype.hasOwnProperty.call(this.state.config.agents, command.args[0]!)
          ) {
            this.openModelPicker(command.args[0]!);
          } else if (command.args.length === 1) {
            const parsed = parseQualifiedModelInput(command.args[0]!);
            if (parsed.cli) {
              this.selectDefaultModel(parsed.cli, parsed.model);
            } else {
              const matches = (this.state.unifiedModels?.choices ?? []).filter(
                (choice) => choice.id === parsed.model && parsed.model !== null,
              );
              const distinctClis = [...new Set(matches.map((m) => m.cli))];
              if (distinctClis.length === 1) {
                this.selectDefaultModel(distinctClis[0]!, parsed.model);
              } else {
                this.setAgentModel(undefined, command.args[0]!);
              }
            }
          } else if (command.args.length === 2) {
            this.setAgentModel(command.args[0]!, command.args[1]!);
          } else {
            this.pushMessage('warn', 'Usage: /model [agent] [model|default]');
          }
        } catch (error) {
          this.pushMessage('error', errorText(error));
        }
        return 'continue';

      case 'board':
        this.refreshBoard(false);
        this.state.viewMode = 'blackboard';
        this.emit();
        return 'continue';

      case 'diff': {
        await this.refreshDiff();
        return 'continue';
      }

      case 'approve':
        await this.respondToPermission(command.id, true);
        return 'continue';

      case 'deny':
        await this.respondToPermission(command.id, false);
        return 'continue';

      case 'resolve':
        try {
          this.resolveEscalation(command.escalationId, command.answer);
        } catch (error) {
          this.pushMessage(
            'error',
            error instanceof Error ? error.message : String(error),
          );
        }
        return 'continue';

      case 'doctor': {
        const sub = command.args[0] ?? 'status';
        const doctor = new SwarmDoctor({
          repoRoot: this.state.repoRoot,
          dbPath: this.state.dbPath,
          stallThresholdMs: this.stallThresholdMs,
        });
        try {
          if (sub === 'status') {
            await this.runDoctorStatus();
          } else if (sub === 'stop' && command.args[1]) {
            const force = command.args.includes('--force');
            const releaseClaims = command.args.includes('--release-claims');
            const res = await doctor.stop({
              target: command.args[1],
              runId: this.state.activeRunId ?? undefined,
              force,
              releaseClaims,
            });
            for (const item of res) {
              this.pushMessage('doctor', `[${item.action}] ${item.detail}`);
            }
            await this.runDoctorStatus();
          } else if (sub === 'fix') {
            const [, ...args] = command.args;
            const confirmed = args.includes('--yes');
            const dryRun = args.includes('--dry-run') || !confirmed;
            const settings = args.filter(arg => arg !== '--yes' && arg !== '--dry-run');
            const restart = settings.length === 2 && settings[0] === '--restart' ? settings[1] : undefined;
            const answering = settings.length === 4 && settings[0] === '--question' && settings[2] === '--answer';
            const answer = answering ? settings[3] : undefined;
            if (settings.length && !restart && answer !== 'allow' && answer !== 'deny') throw new Error('Use /doctor fix [--restart <agent> | --question <token> --answer allow|deny] [--yes]');
            const fixRes = await doctor.fix({
              restart, answer: answer as 'allow' | 'deny' | undefined, questionToken: answering ? settings[1] : undefined,
              runId: this.state.activeRunId ?? undefined,
              dryRun,
            });
            this.pushMessage(
              'doctor',
              `Doctor fix (${dryRun ? 'dry-run' : 'applied'}): ${fixRes.markedCrashedProcessIds.length} crashed, ${fixRes.releasedClaimPaths.length} claim(s) released.`,
            );
            for (const note of fixRes.notes) this.pushMessage('doctor', sanitizeTerminalText(note));
            if (dryRun) this.pushMessage('doctor','Use /approve or /deny for an inbox question. Use /doctor fix --restart <agent> --yes to restart one quiet agent, or /doctor fix --yes to release verified stale claims.');
            await this.runDoctorStatus();
          } else {
            this.pushMessage('warn', 'Usage: /doctor [status | stop <agent|pid|all> | fix]');
          }
          this.state.viewMode = 'doctor';
          this.emit();
        } catch (error) {
          this.pushMessage(
            'error',
            error instanceof Error ? error.message : String(error),
          );
        }
        return 'continue';
      }

      case 'swarm':
      case 'solo':
      case 'prompt': {
        if (this.activeAbort || this.state.runPhase !== 'idle') {
          this.pushMessage(
            'warn',
            `A ${this.state.runPhase === 'idle' ? '' : `${this.state.runPhase} `}run is already in progress. Approve/deny inbox items or press Ctrl+C to cancel first.`,
          );
          return 'continue';
        }

        try {
          const decision = triageTask({
            query: trimmed,
            config: this.state.config,
            lastTask: this.state.lastTask,
          });
          if (!decision.prompt) {
            this.pushMessage('warn', 'Provide a task prompt.');
            return 'continue';
          }

          this.state.lastTask = decision.prompt;
          this.state.lastTriage = decision;
          this.pushMessage('triage', `[${decision.route.toUpperCase()}] ${decision.reason}`);

          if (decision.route === 'solo') {
            await this.executeSolo(decision.prompt);
          } else {
            await this.executeSwarm(decision.prompt, decision.suggestedAgents);
          }
        } catch (error) {
          // Setup failures (trust checks, unknown agents, triage errors) are shown, never thrown.
          this.pushMessage('error', errorText(error));
        }
        return 'continue';
      }
    }
  }

  private async executeSolo(prompt: string): Promise<void> {
    const agent = soloAgent(this.state.config);
    checkLaunchTrust(this.state.repoRoot, this.state.config, [agent.name]);

    const abort = new AbortController();
    this.activeAbort = abort;
    this.state.runPhase = 'solo';
    this.ensureAgentPane(agent.name);
    this.updateAgentPane(agent.name, (pane) => ({
      ...pane,
      status: 'working',
      outputLines: [],
      exitCode: null,
      error: undefined,
    }));
    this.emit();

    let pendingStdout = '';
    let pendingStderr = '';
    const flushLines = (chunk: string, stream: 'stdout' | 'stderr', final = false) => {
      const buffered = (stream === 'stdout' ? pendingStdout : pendingStderr) + chunk;
      const cut = final ? buffered.length : buffered.lastIndexOf('\n') + 1;
      const complete = buffered.slice(0, cut);
      const rest = buffered.slice(cut).slice(-8192);
      if (stream === 'stdout') pendingStdout = rest; else pendingStderr = rest;
      const lines = sanitizeLines(complete).map((line) => (stream === 'stderr' ? `[stderr] ${line}` : line));
      if (lines.length > 0 && !this.disposed) {
        this.updateAgentPane(agent.name, (pane) => ({
          ...pane,
          outputLines: appendLines(pane.outputLines, lines),
        }));
        if (stream === 'stdout') {
          this.appendAgentOutputFeed(agent.name, lines.join('\n'), nowIso());
        }
        this.emit();
      }
    };

    try {
      const result = await runSolo(
        agent,
        prompt,
        this.soloHistory,
        true,
        this.state.repoRoot,
        {
          signal: abort.signal,
          captureStderr: true,
          onOutput: (chunk, stream) => flushLines(chunk, stream),
        },
      );
      flushLines('', 'stdout', true);
      flushLines('', 'stderr', true);
      this.updateAgentPane(agent.name, (pane) => ({
        ...pane,
        status: result.aborted ? 'stopped' : result.code === 0 ? 'completed' : 'failed',
        exitCode: result.code,
      }));
      if (result.aborted) {
        this.pushMessage('warn', `Solo agent "${agent.name}" was cancelled.`);
      } else if (result.code === 0) {
        this.soloHistory = (
          this.soloHistory + `\nUser: ${prompt}\nAssistant: ${result.output}\n`
        ).slice(-24000);
      } else {
        this.pushMessage('error', `Solo agent "${agent.name}" exited with code ${result.code}`);
      }
    } catch (error) {
      const msg = errorText(error);
      this.updateAgentPane(agent.name, (pane) => ({
        ...pane,
        status: abort.signal.aborted ? 'stopped' : 'failed',
        error: sanitizeTerminalText(msg, { maxLength: 1000 }),
      }));
      this.pushMessage('error', msg);
    } finally {
      if (this.activeAbort === abort) {
        this.activeAbort = null;
      }
      this.state.runPhase = 'idle';
      this.emit();
    }
  }

  private async executeSwarm(
    prompt: string,
    agentNames: string[],
  ): Promise<void> {
    const available: string[] = [];
    const unavailable: Array<{ name: string; cli: string }> = [];
    for (const name of agentNames) {
      const cfg = this.state.config.agents[name];
      if (!cfg) {
        available.push(name);
        continue;
      }
      try {
        executablePath(cfg.cli, this.state.repoRoot, true);
        available.push(name);
      } catch {
        unavailable.push({ name, cli: cfg.cli });
      }
    }
    const effectiveAgentNames =
      unavailable.length > 0 && available.length > 0 ? available : agentNames;
    if (unavailable.length > 0 && available.length > 0) {
      this.pushMessage(
        'warn',
        `Skipping unavailable agent(s): ${unavailable.map((u) => `${u.name} (${u.cli} not installed)`).join(', ')}. Running: ${effectiveAgentNames.join(', ')}.`,
      );
    }

    checkLaunchTrust(this.state.repoRoot, this.state.config, effectiveAgentNames, true);
    // A configured --run id names the first team run only; later runs in the same
    // session get distinct ids so their blackboard state never merges.
    const runOrdinal = ++this.swarmRunCount;
    const runId = this.configuredRunId
      ? runOrdinal === 1
        ? this.configuredRunId
        : `${this.configuredRunId}-${runOrdinal}`
      : undefined;
    const runner = new SwarmRunner({
      repoRoot: this.state.repoRoot,
      config: this.state.config,
      dbPath: this.state.dbPath,
      runId,
    });

    this.activeAbort = new AbortController();
    this.state.activeRunId = runner.runId;
    this.state.runPhase = 'swarm';
    this.state.watchdogAlerts = [];
    this.recentEventsByAgent.clear();
    this.seenToolCallIds.clear();
    this.state.agents = createInitialAgentPanes(
      this.state.repoRoot,
      this.state.config,
      this.driverOverride,
    );
    this.emit();

    try {
      const result = await runner.run({
        prompt,
        agentNames: effectiveAgentNames,
        driverOverride: this.driverOverride,
        keepWorktrees: this.keepWorktrees,
        signal: this.activeAbort.signal,
        onEvent: (event, session) => {
          this.handleAgentEvent(event, session);
        },
      });

      this.state.board = result.board;
      if (result.unifiedDiff) {
        this.state.diffSummary = result.unifiedDiff;
      }
      for (const agentRes of result.agents) {
        this.updateAgentPane(agentRes.agentName, (pane) => ({
          ...pane,
          changedFiles: agentRes.diff.changedFiles.map((file) => sanitizeTerminalText(file, { maxLength: 300 })),
          exitCode: agentRes.exit.code,
          error: agentRes.error === undefined ? undefined : sanitizeTerminalText(agentRes.error, { maxLength: 1000 }),
          status:
            agentRes.error || agentRes.exit.code !== 0
              ? pane.status === 'stopped'
                ? 'stopped'
                : 'failed'
              : 'completed',
        }));
      }
      this.pushMessage(
        'info',
        `Swarm run "${result.runId}" finished (worktreesCleaned=${result.worktreesCleaned ? 'yes' : 'no'}).`,
      );
    } catch (error) {
      this.pushMessage('error', errorText(error));
    } finally {
      this.activeAbort = null;
      this.state.runPhase = 'idle';
      // Live alerts describe the finished run; keep a pointer instead of a stale banner.
      const alertCount = this.state.watchdogAlerts.length;
      this.state.watchdogAlerts = [];
      if (alertCount > 0) {
        this.pushMessage('warn', `${alertCount} watchdog alert(s) were active when the run ended. Use /doctor for details.`);
      }
      try {
        this.refreshBoard(false);
      } catch {
        // Board refresh is best effort after a failed run.
      }
      this.emit();
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    this.activeAbort?.abort('sigint');
    this.listeners.clear();
  }
}
