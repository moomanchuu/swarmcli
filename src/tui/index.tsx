import { render } from 'ink';
import { SwarmApp, type SwarmAppProps } from './App.js';
import { TuiController, type TuiControllerOptions } from './state.js';

export { SwarmApp, type SwarmAppProps } from './App.js';
export {
  SLASH_COMMAND_SPECS,
  applyAutocomplete,
  getAtFileSuggestions,
  getSlashSuggestions,
  listRepoFiles,
  type AutocompleteSuggestion,
  type SlashCommandSpec,
} from './autocomplete.js';
export { ActivityFeed, type ActivityFeedProps } from './components/ActivityFeed.js';
export { DiffPanel, type DiffPanelProps } from './components/DiffPanel.js';
export { MarkdownText, type MarkdownTextProps } from './components/MarkdownText.js';
export { ModelPickerPanel, type ModelPickerPanelProps } from './components/ModelPickerPanel.js';
export {
  PROMPT_CONTINUATION_PREFIX,
  PROMPT_PREFIX,
  computeDashboardBudgets,
  computePromptLineWidth,
  layoutPromptLines,
  moveCursorVertical,
  wrapDisplayLines,
  type DashboardViewportBudget,
  type PromptLayout,
  type VisualLine,
} from './prompt-layout.js';
export {
  TuiController,
  mapToDashboardStatus,
  type AgentPaneState,
  type ApprovalInboxItem,
  type DashboardAgentStatus,
  type ModelPickerOption,
  type TuiControllerOptions,
  type TuiFeedItem,
  type TuiLogEntry,
  type TuiState,
  type TuiViewMode,
} from './state.js';

export interface LaunchTuiOptions extends TuiControllerOptions {
  initialPrompt?: string;
}

export async function launchTui(options: LaunchTuiOptions): Promise<void> {
  const controller = new TuiController(options);
  const instance = render(<SwarmApp controller={controller} />, {
    exitOnCtrlC: false,
  });

  if (options.initialPrompt?.trim()) {
    controller.submitInput(options.initialPrompt).then(
      (outcome) => {
        if (outcome === 'exit') {
          instance.unmount();
        }
      },
      (error: unknown) => {
        controller.pushMessage('error', error instanceof Error ? error.message : String(error));
      },
    );
  }

  try {
    await instance.waitUntilExit();
  } finally {
    controller.dispose();
  }
}
