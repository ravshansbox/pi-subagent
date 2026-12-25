import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, vi } from 'vitest';

function reply(response: ServerResponse, delta: object, finishReason: string) {
  const chunk = {
    id: 'chatcmpl-test',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'test-model',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  if (!response.headersSent) response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
}

const answer = (response: ServerResponse, content: string) =>
  reply(response, { role: 'assistant', content }, 'stop');

const holdPreparationExtension = `
import { existsSync } from 'node:fs';
export default function (pi) {
  pi.on('before_agent_start', async (event) => {
    if (event.prompt !== 'Work some more') return;
    while (!existsSync('release-preparation')) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  });
}
`;

async function delegateInBackground({ tasks = 1, heldRequests = [2] } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'pi-subagent-escape-'));
  const parentRequests: string[] = [];
  const held: { parent?: ServerResponse; subagents: ServerResponse[] } = { subagents: [] };
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (data) => (body += data));
    request.on('end', () => {
      const messages = JSON.parse(body).messages as unknown[];
      const task = /Task: Find answer (\d)/.exec(JSON.stringify(messages.at(-1)));
      if (task) {
        held.subagents[Number(task[1]) - 1] = response;
        return;
      }
      parentRequests.push(body);
      if (parentRequests.length === 1) {
        const calls = Array.from({ length: tasks }, (_, index) => ({
          index,
          id: `call_delegate_${index + 1}`,
          type: 'function',
          function: {
            name: 'subagent',
            arguments: JSON.stringify({ task: `Find answer ${index + 1}`, background: true }),
          },
        }));
        reply(response, { role: 'assistant', tool_calls: calls }, 'tool_calls');
      } else if (heldRequests.includes(parentRequests.length)) {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        response.flushHeaders();
        held.parent = response;
      } else {
        answer(response, `RESULT-RECEIVED-${parentRequests.length}`);
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  await writeFile(
    join(directory, 'models.json'),
    JSON.stringify({
      providers: {
        'test-provider': {
          baseUrl: `http://127.0.0.1:${port}`,
          api: 'openai-completions',
          apiKey: 'test-key',
          models: [{ id: 'test-model' }],
        },
      },
    }),
  );
  await writeFile(join(directory, 'hold-preparation.mjs'), holdPreparationExtension);
  const cli = fileURLToPath(
    new URL('./bundle/cli.js', import.meta.resolve('@earendil-works/pi-coding-agent')),
  );
  const pi = spawn(
    process.execPath,
    [
      cli,
      '--mode',
      'rpc',
      '--no-session',
      '-e',
      fileURLToPath(new URL('./index.ts', import.meta.url)),
      '-e',
      join(directory, 'hold-preparation.mjs'),
      '--provider',
      'test-provider',
      '--model',
      'test-model',
    ],
    {
      cwd: directory,
      env: {
        PATH: process.env['PATH'],
        HOME: directory,
        PI_CODING_AGENT_DIR: directory,
        PI_OFFLINE: '1',
      },
    },
  );
  const events: any[] = [];
  createInterface({ input: pi.stdout }).on('line', (line) => events.push(JSON.parse(line)));
  const send = (command: object) => pi.stdin.write(`${JSON.stringify(command)}\n`);
  const seen = (predicate: (event: any) => boolean) =>
    vi.waitFor(() => expect(events.some(predicate)).toBe(true), { timeout: 10000 });
  const settledAfter = (text: string) =>
    vi.waitFor(
      () => {
        const replied = events.findIndex(
          (event) => event.type === 'message_end' && JSON.stringify(event.message).includes(text),
        );
        expect(replied).toBeGreaterThanOrEqual(0);
        expect(events.slice(replied).some((event) => event.type === 'agent_settled')).toBe(true);
      },
      { timeout: 10000 },
    );

  return {
    directory,
    events,
    held,
    parentRequests,
    send,
    seen,
    settledAfter,
    async start() {
      send({ type: 'prompt', message: 'Delegate in the background, then keep working' });
      await vi.waitFor(
        () => {
          expect(held.parent).toBeDefined();
          expect(held.subagents.filter(Boolean)).toHaveLength(tasks);
        },
        { timeout: 10000 },
      );
    },
    async finishSubagents() {
      for (const [index, response] of held.subagents.entries()) {
        answer(response, `SUBAGENT-ANSWER-${index + 1}`);
      }
      await seen((event) => event.method === 'setStatus' && event.statusText === undefined);
    },
    async pressEscape() {
      send({ id: 'clear', type: 'clear_queue' });
      send({ id: 'abort', type: 'abort' });
      await seen((event) => event.type === 'response' && event.id === 'abort');
    },
    async expectResultsDeliveredOnce(totalRequests: number) {
      await settledAfter(`RESULT-RECEIVED-${totalRequests}`);
      send({ id: 'messages', type: 'get_messages' });
      await seen((event) => event.type === 'response' && event.id === 'messages');
      const { messages } = events.find((event) => event.id === 'messages').data;
      expect(
        messages.filter((message: any) => message.customType === 'subagent-result'),
      ).toHaveLength(tasks);
      expect(parentRequests).toHaveLength(totalRequests);
      for (let task = 1; task <= tasks; task++) {
        expect(parentRequests.at(-1)!.split(`SUBAGENT-ANSWER-${task}`)).toHaveLength(2);
      }
    },
    async stop() {
      pi.kill();
      server.closeAllConnections();
      server.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test('user interrupting the agent with Esc still receives a finished background subagent result exactly once', async () => {
  const session = await delegateInBackground();
  try {
    await session.start();
    await session.finishSubagents();
    await session.pressEscape();
    await session.expectResultsDeliveredOnce(3);
    expect(session.events.find((event) => event.id === 'clear').data).toStrictEqual({
      steering: [],
      followUp: [],
    });
  } finally {
    await session.stop();
  }
}, 30000);

test('user interrupting the agent with Esc still receives every finished background subagent result exactly once', async () => {
  const session = await delegateInBackground({ tasks: 2 });
  try {
    await session.start();
    await session.finishSubagents();
    await session.pressEscape();
    await session.expectResultsDeliveredOnce(4);
  } finally {
    await session.stop();
  }
}, 30000);

test('user pressing Esc after a background subagent finishes while the next turn is being prepared still receives the result exactly once', async () => {
  const session = await delegateInBackground({ heldRequests: [2, 3] });
  try {
    await session.start();
    answer(session.held.parent!, 'WORK-DONE');
    await session.settledAfter('WORK-DONE');
    session.send({ type: 'prompt', message: 'Work some more' });
    await session.finishSubagents();
    await writeFile(join(session.directory, 'release-preparation'), '');
    await vi.waitFor(() => expect(session.parentRequests).toHaveLength(3), { timeout: 10000 });
    await session.pressEscape();
    await session.expectResultsDeliveredOnce(4);
  } finally {
    await session.stop();
  }
}, 30000);

test('user letting the busy agent finish receives a finished background subagent result exactly once', async () => {
  const session = await delegateInBackground();
  try {
    await session.start();
    await session.finishSubagents();
    answer(session.held.parent!, 'WORK-DONE');
    await session.expectResultsDeliveredOnce(3);
  } finally {
    await session.stop();
  }
}, 30000);

test('user waiting with an idle agent sees a new turn start when a background subagent finishes', async () => {
  const session = await delegateInBackground();
  try {
    await session.start();
    answer(session.held.parent!, 'WORK-DONE');
    await session.settledAfter('WORK-DONE');
    await session.finishSubagents();
    await session.expectResultsDeliveredOnce(3);
  } finally {
    await session.stop();
  }
}, 30000);
