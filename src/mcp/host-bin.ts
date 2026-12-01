#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { startHostStdioMcpServer } from './host-server.js';

export interface HostMcpCliArgs {
  repoRoot?: string;
  configPath?: string;
  dbPath?: string;
}

export function parseHostMcpArgs(argv: string[]): HostMcpCliArgs {
  const { values } = parseArgs({
    args: argv,
    options: {
      repo: { type: 'string' },
      config: { type: 'string' },
      db: { type: 'string' },
    },
  });
  if (Object.values(values).some((value) => value !== undefined && !value.trim())) {
    throw new Error('Empty Host MCP option');
  }
  return {
    repoRoot: values.repo ?? process.env.SWARM_REPO_ROOT,
    configPath: values.config ?? process.env.SWARM_CONFIG_PATH,
    dbPath: values.db ?? process.env.SWARM_DB_PATH,
  };
}

const args = parseHostMcpArgs(process.argv.slice(2));
startHostStdioMcpServer(args).catch((error) => {
  process.stderr.write(
    `[swarm-host-mcp] Fatal error: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`,
  );
  process.exit(1);
});
