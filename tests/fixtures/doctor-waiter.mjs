import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { connectBoard } from './phase2-client.mjs';

const config = JSON.parse(readFileSync(process.env.SWARM_MCP_CONFIG_PATH));
const board = await connectBoard(config.mcpServers['swarm-blackboard']);
try {
  if (process.env.SWARM_AGENT_ID === 'owner') {
    await board.tool('claim_files', {paths:['shared','unrelated']});
    console.log('owner acquired claims');
    process.exitCode = 1;
  } else {
    while (!(await board.tool('read_board',{})).claims.some(c => c.agentId === 'owner')) await delay(50);
    for (;;) {
      try {
        await board.tool('claim_files',{paths:['shared/file.ts']});
        console.log('waiter resumed');
        break;
      } catch (error) {
        if (!String(error).includes('conflicts')) throw error;
        console.log('waiter blocked');
        await delay(100);
      }
    }
  }
} finally { await board.close(); }
