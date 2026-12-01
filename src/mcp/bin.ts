#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { startStdioMcpServer } from './server.js';

export interface McpCliArgs {
  dbPath?: string;
  agentId?: string;
  runId?: string;
}

export function parseMcpArgs(argv: string[]): McpCliArgs {
  const {values} = parseArgs({args: argv, options: {
    db: {type: 'string'}, agent: {type: 'string'}, run: {type: 'string'},
  }});
  if (Object.values(values).some(value => !value?.trim())) throw new Error('Empty MCP option');
  return {dbPath: values.db ?? process.env.SWARM_DB_PATH, agentId: values.agent ?? process.env.SWARM_AGENT_ID,
    runId: values.run ?? process.env.SWARM_RUN_ID};
}

const args = parseMcpArgs(process.argv.slice(2));
startStdioMcpServer(args).catch((error) => {
  process.stderr.write(
    `[swarm-mcp] Fatal error: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`,
  );
  process.exit(1);
});
