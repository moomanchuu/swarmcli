import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { connectBoard } from './phase2-client.mjs';
const entry = JSON.parse(readFileSync(process.env.SWARM_MCP_CONFIG_PATH)).mcpServers['swarm-blackboard'];
const board = await connectBoard(entry);
try {
  if (!readFileSync('README.md','utf8').includes('WIP line') ||
      !readFileSync('wip-notes.txt','utf8').includes('uncommitted wip')) throw new Error('Missing initial snapshot');
  await board.tool('claim_files',{paths:['src/feature.ts']});
  mkdirSync('src',{recursive:true});
  writeFileSync('src/feature.ts','export const health = () => "ok";\n');
  await board.tool('post_learning',{note:'Implemented health helper in src/feature.ts'});
  console.log('BUILDER_DONE tty=' + Boolean(process.stdout.isTTY));
} finally { await board.close(); }
