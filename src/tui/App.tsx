import { useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, useApp, useInput, useStdout } from 'ink';
import {
  applyAutocomplete,
  getAtFileSuggestions,
  getSlashSuggestions,
  listRepoFiles,
  type AutocompleteSuggestion,
} from './autocomplete.js';
import { AgentDashboard } from './components/AgentDashboard.js';
import { ApprovalInbox } from './components/ApprovalInbox.js';
import { BlackboardPanel } from './components/BlackboardPanel.js';
import { DiffPanel } from './components/DiffPanel.js';
import { DoctorPanel } from './components/DoctorPanel.js';
import { ModelPickerPanel } from './components/ModelPickerPanel.js';
import { PromptBar } from './components/PromptBar.js';
import { StatusHeader } from './components/StatusHeader.js';
import { WatchdogBanner } from './components/WatchdogBanner.js';
import {
  computeDashboardBudgets,
  computePromptLineWidth,
  layoutPromptLines,
  moveCursorVertical,
} from './prompt-layout.js';
import type { TuiController, TuiState } from './state.js';
import { sanitizeTerminalText } from './sanitize.js';

export interface SwarmAppProps {
  controller: TuiController;
  disableInput?: boolean;
}

export function SwarmApp({ controller, disableInput = false }: SwarmAppProps) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [terminalSize, setTerminalSize] = useState<{ columns: number; rows: number }>(() => ({
    columns: (stdout as { columns?: number } | undefined)?.columns ?? 80,
    rows: (stdout as { rows?: number } | undefined)?.rows ?? 30,
  }));
  const [state, setState] = useState<TuiState>(() => controller.getState());
  const [inputBuffer, setInputBuffer] = useState('');
  const [cursorPos, setCursorPos] = useState(0);
  const [selectedSuggestionIndex, setSelectedSuggestionIndex] = useState(0);
  const [dismissedAutocomplete, setDismissedAutocomplete] = useState(false);
  const [diffScrollOffset, setDiffScrollOffset] = useState(0);
  const historyRef = useRef<string[]>([]);
  const historyIdxRef = useRef<number>(-1);
  const draftRef = useRef<string>('');
  const preferredColRef = useRef<number | null>(null);

  useEffect(() => {
    setState(controller.getState());
    return controller.subscribe((next) => {
      setState(next);
    });
  }, [controller]);

  useEffect(() => {
    if (!stdout || typeof stdout.on !== 'function') {
      return;
    }
    const handleResize = () => {
      const tty = stdout as { columns?: number; rows?: number };
      setTerminalSize({
        columns: tty.columns ?? 80,
        rows: tty.rows ?? 30,
      });
    };
    handleResize();
    stdout.on('resize', handleResize);
    return () => {
      if (typeof stdout.off === 'function') {
        stdout.off('resize', handleResize);
      } else {
        stdout.removeListener('resize', handleResize);
      }
    };
  }, [stdout]);

  const promptLineWidth = computePromptLineWidth(terminalSize.columns);

  const repoFiles = useMemo(() => listRepoFiles(state.repoRoot), [state.repoRoot]);

  const autocomplete = useMemo<{
    suggestions: AutocompleteSuggestion[];
    tokenStart: number;
  }>(() => {
    if (dismissedAutocomplete) {
      return { suggestions: [], tokenStart: 0 };
    }
    const prefix = inputBuffer.slice(0, cursorPos);
    const slash = getSlashSuggestions(prefix);
    if (slash.length > 0 && cursorPos === inputBuffer.length) {
      return { suggestions: slash, tokenStart: 0 };
    }
    const atMatch = getAtFileSuggestions(prefix, repoFiles);
    if (atMatch && atMatch.suggestions.length > 0) {
      return { suggestions: atMatch.suggestions, tokenStart: atMatch.tokenStart };
    }
    return { suggestions: [], tokenStart: 0 };
  }, [cursorPos, dismissedAutocomplete, inputBuffer, repoFiles]);

  useEffect(() => {
    if (autocomplete.suggestions.length === 0) {
      setSelectedSuggestionIndex(0);
    } else if (selectedSuggestionIndex >= autocomplete.suggestions.length) {
      setSelectedSuggestionIndex(0);
    }
  }, [autocomplete.suggestions.length, selectedSuggestionIndex]);

  useInput(
    (input, key) => {
      if (key.ctrl && input.toLowerCase() === 'c') {
        const cancelled = controller.cancelActiveRun();
        if (!cancelled) {
          exit();
        }
        return;
      }

      if (key.ctrl && input.toLowerCase() === 'g') {
        setDiffScrollOffset(0);
        void controller.refreshDiff();
        return;
      }

      if (key.ctrl && input.toLowerCase() === 'b') {
        controller.setViewMode(
          state.viewMode === 'blackboard' ? 'dashboard' : 'blackboard',
        );
        return;
      }

      // Ctrl+I is indistinguishable from Tab in terminals, so the inbox uses Ctrl+A.
      if (key.ctrl && input.toLowerCase() === 'a') {
        controller.setViewMode(
          state.viewMode === 'inbox' ? 'dashboard' : 'inbox',
        );
        return;
      }

      if (key.ctrl && input.toLowerCase() === 'p') {
        if (state.viewMode === 'models') {
          controller.setViewMode('dashboard');
        } else {
          controller.openModelPicker();
        }
        return;
      }

      if (key.ctrl && input.toLowerCase() === 'd') {
        if (state.viewMode === 'doctor') {
          controller.setViewMode('dashboard');
        } else {
          controller.runDoctorStatus().then(
            () => {
              controller.setViewMode('doctor');
            },
            (error: unknown) => {
              controller.pushMessage(
                'error',
                `Doctor status failed: ${error instanceof Error ? error.message : String(error)}`,
              );
            },
          );
        }
        return;
      }

      if (key.ctrl && input.toLowerCase() === 'o') {
        controller.toggleCollapseTools();
        return;
      }

      if (key.pageUp) {
        if (state.viewMode === 'diff') {
          setDiffScrollOffset((prev) => prev + 8);
        } else {
          controller.scrollFeed(5);
        }
        return;
      }

      if (key.pageDown) {
        if (state.viewMode === 'diff') {
          setDiffScrollOffset((prev) => Math.max(0, prev - 8));
        } else {
          controller.scrollFeed(-5);
        }
        return;
      }

      if (key.escape) {
        if (autocomplete.suggestions.length > 0) {
          setDismissedAutocomplete(true);
        } else if (state.viewMode !== 'dashboard') {
          controller.setViewMode('dashboard');
        }
        return;
      }

      const insertText = (rawText: string) => {
        const normalized = rawText.replace(/\r\n?/g, '\n');
        const next = inputBuffer.slice(0, cursorPos) + normalized + inputBuffer.slice(cursorPos);
        setInputBuffer(next);
        setCursorPos(cursorPos + normalized.length);
        setDismissedAutocomplete(false);
        historyIdxRef.current = -1;
        preferredColRef.current = null;
      };

      if (key.tab) {
        if (autocomplete.suggestions.length > 0) {
          const picked =
            autocomplete.suggestions[selectedSuggestionIndex] ?? autocomplete.suggestions[0]!;
          const prefix = inputBuffer.slice(0, cursorPos);
          const suffix = inputBuffer.slice(cursorPos);
          const replacedPrefix = applyAutocomplete(prefix, picked, autocomplete.tokenStart);
          setInputBuffer(replacedPrefix + suffix);
          setCursorPos(replacedPrefix.length);
          setDismissedAutocomplete(false);
          setSelectedSuggestionIndex(0);
          historyIdxRef.current = -1;
          preferredColRef.current = null;
          return;
        }
        if (state.viewMode === 'models' && inputBuffer.length === 0) {
          controller.moveModelPickerAgent(key.shift ? -1 : 1);
          return;
        }
        controller.cycleFocusedAgent(key.shift ? -1 : 1);
        return;
      }

      if (key.ctrl && input.toLowerCase() === 'w') {
        if (cursorPos > 0) {
          const before = inputBuffer.slice(0, cursorPos);
          const trimmedBefore = before.replace(/\S*\s*$/, '');
          const after = inputBuffer.slice(cursorPos);
          setInputBuffer(trimmedBefore + after);
          setCursorPos(trimmedBefore.length);
          setDismissedAutocomplete(false);
          historyIdxRef.current = -1;
          preferredColRef.current = null;
        }
        return;
      }

      if (key.ctrl && input.toLowerCase() === 'u') {
        setInputBuffer('');
        setCursorPos(0);
        setDismissedAutocomplete(false);
        draftRef.current = '';
        historyIdxRef.current = -1;
        preferredColRef.current = null;
        return;
      }

      if (key.ctrl && input.toLowerCase() === 'j') {
        insertText('\n');
        return;
      }

      if (key.return) {
        if (key.shift || key.meta) {
          insertText('\n');
          return;
        }
        const submitted = inputBuffer.trim();
        if (!submitted && state.viewMode === 'models') {
          controller.applySelectedModelPickerOption();
          return;
        }
        setInputBuffer('');
        setCursorPos(0);
        setDismissedAutocomplete(false);
        controller.resetFeedScroll();
        draftRef.current = '';
        historyIdxRef.current = -1;
        preferredColRef.current = null;
        if (!submitted) {
          return;
        }
        historyRef.current = [submitted, ...historyRef.current.slice(0, 49)];
        controller.submitInput(submitted).then(
          (outcome) => {
            if (outcome === 'exit') {
              exit();
            }
          },
          (error: unknown) => {
            controller.pushMessage('error', error instanceof Error ? error.message : String(error));
          },
        );
        return;
      }

      if (key.leftArrow) {
        if (state.viewMode === 'models' && inputBuffer.length === 0) {
          controller.moveModelPickerAgent(-1);
          return;
        }
        preferredColRef.current = null;
        setCursorPos((prev) => Math.max(0, prev - 1));
        return;
      }

      if (key.rightArrow) {
        if (state.viewMode === 'models' && inputBuffer.length === 0) {
          controller.moveModelPickerAgent(1);
          return;
        }
        preferredColRef.current = null;
        setCursorPos((prev) => Math.min(inputBuffer.length, prev + 1));
        return;
      }

      if (key.upArrow) {
        if (autocomplete.suggestions.length > 0) {
          setSelectedSuggestionIndex((prev) =>
            prev <= 0 ? autocomplete.suggestions.length - 1 : prev - 1,
          );
          return;
        }
        if (state.viewMode === 'models' && inputBuffer.length === 0) {
          controller.moveModelPickerOption(-1);
          return;
        }
        if (state.viewMode === 'inbox' && inputBuffer.length === 0 && state.inbox.length > 0) {
          controller.moveInboxSelection(-1);
          return;
        }
        const layout = layoutPromptLines(inputBuffer, cursorPos, promptLineWidth);
        const desiredCol = preferredColRef.current ?? layout.cursorCol;
        const verticalPos = moveCursorVertical(layout, -1, desiredCol);
        if (verticalPos !== null) {
          preferredColRef.current = desiredCol;
          setCursorPos(verticalPos);
          return;
        }
        const hist = historyRef.current;
        if (hist.length === 0) {
          return;
        }
        if (historyIdxRef.current === -1) {
          draftRef.current = inputBuffer;
        }
        const nextIdx = Math.min(historyIdxRef.current + 1, hist.length - 1);
        historyIdxRef.current = nextIdx;
        const val = hist[nextIdx] ?? '';
        setInputBuffer(val);
        setCursorPos(val.length);
        setDismissedAutocomplete(true);
        preferredColRef.current = null;
        return;
      }

      if (key.downArrow) {
        if (autocomplete.suggestions.length > 0) {
          setSelectedSuggestionIndex((prev) =>
            prev >= autocomplete.suggestions.length - 1 ? 0 : prev + 1,
          );
          return;
        }
        if (state.viewMode === 'models' && inputBuffer.length === 0) {
          controller.moveModelPickerOption(1);
          return;
        }
        if (state.viewMode === 'inbox' && inputBuffer.length === 0 && state.inbox.length > 0) {
          controller.moveInboxSelection(1);
          return;
        }
        const layout = layoutPromptLines(inputBuffer, cursorPos, promptLineWidth);
        const desiredCol = preferredColRef.current ?? layout.cursorCol;
        const verticalPos = moveCursorVertical(layout, 1, desiredCol);
        if (verticalPos !== null) {
          preferredColRef.current = desiredCol;
          setCursorPos(verticalPos);
          return;
        }
        if (historyIdxRef.current === -1) {
          return;
        }
        if (historyIdxRef.current === 0) {
          historyIdxRef.current = -1;
          const draft = draftRef.current;
          setInputBuffer(draft);
          setCursorPos(draft.length);
          setDismissedAutocomplete(true);
          preferredColRef.current = null;
          return;
        }
        const nextIdx = historyIdxRef.current - 1;
        historyIdxRef.current = nextIdx;
        const val = historyRef.current[nextIdx] ?? '';
        setInputBuffer(val);
        setCursorPos(val.length);
        setDismissedAutocomplete(true);
        preferredColRef.current = null;
        return;
      }

      if (key.backspace || key.delete) {
        if (cursorPos > 0) {
          const next = inputBuffer.slice(0, cursorPos - 1) + inputBuffer.slice(cursorPos);
          setInputBuffer(next);
          setCursorPos(cursorPos - 1);
          setDismissedAutocomplete(false);
          historyIdxRef.current = -1;
          preferredColRef.current = null;
        }
        return;
      }

      if (
        state.viewMode === 'inbox' &&
        inputBuffer.length === 0 &&
        state.inbox.length > 0 &&
        !key.ctrl &&
        !key.meta
      ) {
        if (input === 'a') {
          void controller.respondToSelectedInboxItem(true);
          return;
        }
        if (input === 'd') {
          void controller.respondToSelectedInboxItem(false);
          return;
        }
      }

      if (
        state.viewMode === 'models' &&
        inputBuffer.length === 0 &&
        autocomplete.suggestions.length === 0 &&
        !key.ctrl &&
        !key.meta
      ) {
        if (input === 's') {
          controller.setSelectedPickerAgentAsDefault();
          return;
        }
        if (input === 'r') {
          controller.refreshModelPickerModels();
          return;
        }
      }

      if (!key.ctrl && !key.meta && input.length > 0) {
        insertText(input);
      }
    },
    { isActive: !disableInput },
  );

  const recentMessages = state.messages.slice(-3);
  const promptLineCount = layoutPromptLines(
    inputBuffer,
    cursorPos,
    promptLineWidth,
  ).lines.length;
  const dashboardBudgets = computeDashboardBudgets({
    rows: terminalSize.rows,
    columns: terminalSize.columns,
    agentCount: state.agents.length,
    promptLineCount,
    hasWatchdog: state.watchdogAlerts.length > 0,
  });

  return (
    <Box flexDirection="column">
      <StatusHeader state={state} />
      <WatchdogBanner alerts={state.watchdogAlerts} />

      {state.viewMode === 'dashboard' ? (
        <AgentDashboard
          agents={state.agents}
          focusedIndex={state.focusedAgentIndex}
          feed={state.feed}
          scrollOffset={state.feedScrollOffset}
          collapseTools={state.collapseTools}
          maxPaneLines={dashboardBudgets.maxPaneLines}
          maxFeedLines={dashboardBudgets.maxFeedLines}
          contentWidth={dashboardBudgets.contentWidth}
        />
      ) : null}
      {state.viewMode === 'diff' ? (
        <DiffPanel summary={state.diffSummary} scrollOffset={diffScrollOffset} />
      ) : null}
      {state.viewMode === 'blackboard' ? (
        <BlackboardPanel board={state.board} />
      ) : null}
      {state.viewMode === 'inbox' ? (
        <ApprovalInbox
          items={state.inbox}
          selectedIndex={state.selectedInboxIndex}
        />
      ) : null}
      {state.viewMode === 'doctor' ? (
        <DoctorPanel report={state.doctorReport} />
      ) : null}
      {state.viewMode === 'models' ? (() => {
        const isUnified = state.modelPickerAgentIndex === -1;
        const selectedAgent = isUnified ? undefined : state.agents[state.modelPickerAgentIndex];
        const discovered = selectedAgent
          ? state.discoveredModelsByCli[selectedAgent.cli]
          : undefined;
        const loading = isUnified
          ? state.loadingUnifiedModels
          : Boolean(selectedAgent && state.loadingModelsForCli === selectedAgent.cli);
        const discoveryNote = isUnified
          ? state.unifiedModels && state.unifiedModels.installedClis.length === 0
            ? 'No built-in CLI binaries detected on PATH; use /model cli:model.'
            : undefined
          : discovered && discovered.models.length === 0
            ? discovered.error
              ? `Could not query models from ${selectedAgent?.cli}: ${discovered.error}`
              : `${selectedAgent?.cli} did not return a model list; enter any model via /model.`
            : undefined;
        return (
          <ModelPickerPanel
            config={state.config}
            agents={state.agents}
            selectedAgentIndex={state.modelPickerAgentIndex}
            selectedOptionIndex={state.modelPickerOptionIndex}
            options={controller.getModelPickerOptions()}
            loading={loading}
            discoveryNote={discoveryNote}
          />
        );
      })() : null}

      {state.viewMode !== 'inbox' && state.inbox.length > 0 ? (
        <ApprovalInbox items={state.inbox} compact />
      ) : null}

      {state.viewMode !== 'dashboard' && recentMessages.length > 0 ? (
        <Box flexDirection="column" paddingX={1}>
          {recentMessages.map((msg) => (
            <Text
              key={msg.id}
              color={
                msg.level === 'error'
                  ? 'red'
                  : msg.level === 'warn'
                    ? 'yellow'
                    : msg.level === 'triage'
                      ? 'cyan'
                      : 'gray'
              }
              wrap="wrap"
            >
              [{msg.level}] {sanitizeTerminalText(msg.text)}
            </Text>
          ))}
        </Box>
      ) : null}

      <PromptBar
        value={inputBuffer}
        cursorPos={cursorPos}
        busy={state.runPhase !== 'idle'}
        suggestions={autocomplete.suggestions}
        selectedSuggestionIndex={selectedSuggestionIndex}
        viewMode={state.viewMode}
        collapseTools={state.collapseTools}
        contentWidth={promptLineWidth}
      />
    </Box>
  );
}
