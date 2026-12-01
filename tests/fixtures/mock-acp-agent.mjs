#!/usr/bin/env node
import { createInterface } from 'node:readline';

let capturedMcpServers = [];
const pendingClientRequests = new Map();

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendClientRequest(id, method, params) {
  return new Promise((resolve, reject) => {
    pendingClientRequests.set(id, { resolve, reject });
    send({
      jsonrpc: '2.0',
      id,
      method,
      params,
    });
  });
}

const rl = createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) {
    return;
  }

  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  // Handle response to an outgoing request (e.g. session/request_permission).
  if (
    (typeof msg.id === 'string' || typeof msg.id === 'number') &&
    typeof msg.method !== 'string'
  ) {
    const pending = pendingClientRequests.get(msg.id);
    if (pending) {
      pendingClientRequests.delete(msg.id);
      if (msg.error) {
        pending.reject(new Error(msg.error.message ?? 'Client error'));
      } else {
        pending.resolve(msg);
      }
    }
    return;
  }

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {},
        agentInfo: {
          name: 'mock-acp-agent',
          version: '0.1.0',
        },
      },
    });
    return;
  }

  if (msg.method === 'session/new') {
    capturedMcpServers = Array.isArray(msg.params?.mcpServers)
      ? msg.params.mcpServers
      : [];
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'mock-session-1',
      },
    });
    return;
  }

  if (msg.method === 'session/cancel') {
    rl.close();
    process.exit(0);
  }

  if (msg.method === 'session/prompt') {
    const sessionId = msg.params?.sessionId ?? 'mock-session-1';

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-1',
          title: 'read_board',
          status: 'completed',
          rawInput: { mcpServers: capturedMcpServers },
        },
      },
    });

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: `MCP_SERVERS:${JSON.stringify(capturedMcpServers)}`,
          },
        },
      },
    });

    const permResp = await sendClientRequest(
      'perm-req-1',
      'session/request_permission',
      {
        sessionId,
        toolCall: {
          toolCallId: 'tc-2',
          title: 'Allow edit to src/app.ts?',
        },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      },
    );

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: `PERM_OUTCOME:${JSON.stringify(permResp.result?.outcome ?? null)}`,
          },
        },
      },
    });

    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        stopReason: 'end_turn',
      },
    });

    rl.close();
    setImmediate(() => process.exit(0));
  }
});
