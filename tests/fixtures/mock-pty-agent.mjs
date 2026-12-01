#!/usr/bin/env node

process.stdout.write(`TTY=${Boolean(process.stdout.isTTY)}\n`);
process.stdout.write('Allow edit to src/app.ts? [y/N] ');

process.stdin.setEncoding('utf8');
let buffer = '';

process.stdin.on('data', (chunk) => {
  buffer += chunk;
  const newlineIdx = buffer.indexOf('\n');
  if (newlineIdx === -1) {
    return;
  }
  const line = buffer.slice(0, newlineIdx);
  process.stdout.write(`APPROVED:${line.trim()}\n`);
  process.stdin.pause();
  setImmediate(() => process.exit(0));
});
