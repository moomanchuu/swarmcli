import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

export async function connectBoard(entry) {
  const client = new Client({name:'phase2-fixture',version:'1'});
  await client.connect(new StdioClientTransport({command:entry.command,args:entry.args,stderr:'pipe'}));
  return {
    async tool(name, args) {
      const result = await client.callTool({name,arguments:args});
      if (result.isError) throw new Error(result.content[0].text);
      return JSON.parse(result.content[0].text);
    },
    close: () => client.close(),
  };
}
