import { createInterface } from 'node:readline';

const tools = ['search', 'fetch'].map((name) => ({
  name,
  description: `${name} docs`,
  inputSchema: { type: 'object', properties: {} },
}));

createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  const result =
    message.method === 'initialize'
      ? {
          protocolVersion: message.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'docs', version: '1.0.0' },
        }
      : message.method === 'tools/list'
        ? { tools }
        : message.method === 'tools/call'
          ? { content: [{ type: 'text', text: 'ok' }] }
          : {};
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`);
});
