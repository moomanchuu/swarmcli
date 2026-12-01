import { basename } from 'node:path';
import { AcpDriver } from './acp-driver.js';
import { PtyDriver } from './pty-driver.js';
import type { AgentDriver, AgentLaunchSpec, DriverKind } from './types.js';

export type {
  AgentDriver,
  AgentEvent,
  AgentExitResult,
  AgentLaunchSpec,
  AgentSession,
  AgentStatus,
  DriverKind,
  DriverMode,
} from './types.js';
export {
  buildAgentPrompt,
  buildRolePreamble,
  planMcpInjection,
  prepareMcpInjection,
  resolveHostMcpBinPath,
  resolveMcpBinPath,
  type McpServerEntry,
  type PreparedMcpLaunch,
} from './mcp-inject.js';
export { AcpDriver } from './acp-driver.js';
export {
  detectPermissionPrompt,
  PtyDriver,
  stripAnsi,
} from './pty-driver.js';

/**
 * Resolve which driver implementation should be used for a given launch spec.
 */
export function resolveDriverKind(spec: AgentLaunchSpec): DriverKind {
  if (spec.driverMode === 'acp' || spec.driverMode === 'pty') {
    return spec.driverMode;
  }

  const cliName = basename(spec.cli)
    .toLowerCase()
    .replace(/\.(exe|cmd|bat)$/i, '');

  if (cliName === 'gemini' || cliName === 'agy') {
    return 'acp';
  }
  return 'pty';
}

/**
 * Instantiate an {@link AgentDriver} for the requested driver kind.
 */
export function createAgentDriver(kind: DriverKind): AgentDriver {
  return kind === 'acp' ? new AcpDriver() : new PtyDriver();
}
