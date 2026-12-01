import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { connectBoard } from './phase2-client.mjs';
const lines = createInterface({input:process.stdin});
let entry;
const send = (id,result) => console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
for await (const line of lines) {
  const request = JSON.parse(line);
  if (request.method === 'initialize') send(request.id,{protocolVersion:1});
  if (request.method === 'session/new') {
    [entry] = request.params.mcpServers;
    send(request.id,{sessionId:'review'});
  }
  if (request.method === 'session/prompt') {
    if (process.argv.includes('--fail-prompt')) {
      console.log(JSON.stringify({jsonrpc:'2.0',id:request.id,error:{code:-1,message:'fixture rejected task'}}));
      process.exit(0);
    }
    const ids = [...request.params.prompt[0].text.matchAll(/Read assigned patch #(\d+) \(([0-9a-f]+)\)/g)];
    if (ids.length) {
      const board = await connectBoard(entry);
      try {
        for (const [,id,revision] of ids) {
          let offset=0, patch='';
          do {
            const page=await board.tool('read_review_patch',{review_id:Number(id),offset});
            patch+=page.patch; offset=page.nextOffset;
          } while (offset !== null);
          if (createHash('sha256').update(patch).digest('hex')!==revision || !patch.includes('export const health')) throw new Error('Incorrect patch');
          if (!process.argv.includes('--skip-decision')) {
            const status = process.argv.includes('--changes') ||
              (process.argv.includes('--changes-until-revised') && !patch.includes('REVISED'))
              ? 'changes_requested' : 'approved';
            await board.tool('submit_review',{review_id:Number(id),status,feedback:'Inspected health patch'});
          }
        }
      } finally { await board.close(); }
    }
    if (process.argv.includes('--write')) writeFileSync('unexpected.txt','edit');
    send(request.id,{stopReason:'end_turn'});
  }
}
if (process.argv.includes('--linger')) setInterval(()=>{},1000);
