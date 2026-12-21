import { expect, test } from 'vitest';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import extension from './index.ts';

function setupBackgroundBash() {
  const tools = new Map<string, any>();
  const sent: string[] = [];
  const handlers: Record<string, ((...args: unknown[]) => unknown)[]> = {};
  const pi = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    sendMessage: (message: { content: string }) => {
      sent.push(message.content);
    },
    on: (event: string, handler: (...args: unknown[]) => unknown) => {
      (handlers[event] ??= []).push(handler);
    },
    getSettings: () => ({}),
    getActiveTools: () => ['background_bash'],
    getAllTools: () => [{ name: 'background_bash', exposure: 'direct' }],
  } as unknown as ExtensionAPI;
  extension(pi);
  const bashTool = tools.get('background_bash');
  expect(bashTool).toBeTruthy();
  return { bashTool, handlers, sent };
}

function createContext(mode: string) {
  return {
    cwd: process.cwd(),
    hasUI: false,
    mode,
    model: { provider: 'p', id: 'm', contextWindow: 1000 },
    thinkingLevel: 'off',
    isProjectTrusted: () => true,
  };
}

const signals = ['TERM', 'HUP', 'INT', 'KILL'] as const;

test(
  'user running a background_bash command killed by a signal sees the terminating signal in the notice',
  { timeout: 30000, skip: process.platform === 'win32' },
  async () => {
    for (const name of signals) {
      const { bashTool, handlers, sent } = setupBackgroundBash();
      try {
        const result = await bashTool.execute(
          '1',
          { command: `sh -c 'kill -${name} $$'` },
          undefined,
          undefined,
          createContext('tui'),
        );
        expect(result.isError, result.content[0]?.text).toBe(undefined);
        for (let attempt = 0; attempt < 500 && sent.length === 0; attempt++)
          await new Promise((resolve) => setTimeout(resolve, 20));
        expect(sent[0]).toMatch(new RegExp(`was terminated by signal SIG${name}\\.`));
      } finally {
        for (const handler of handlers['session_shutdown'] ?? []) await handler();
      }
    }
  },
);

test(
  'user running a one-shot background_bash command killed by a signal sees the terminating signal in the result',
  { timeout: 30000, skip: process.platform === 'win32' },
  async () => {
    for (const name of signals) {
      const { bashTool, handlers } = setupBackgroundBash();
      try {
        const result = await bashTool.execute(
          '1',
          { command: `sh -c 'kill -${name} $$'` },
          undefined,
          undefined,
          createContext('print'),
        );
        expect(result.isError, result.content[0]?.text).toBe(undefined);
        expect(result.content[0]?.text ?? '').toMatch(
          new RegExp(`was terminated by signal SIG${name}\\.`),
        );
      } finally {
        for (const handler of handlers['session_shutdown'] ?? []) await handler();
      }
    }
  },
);

test(
  'user running a multi-command background_bash command killed by a signal sees the terminating signal in the notice',
  { timeout: 30000, skip: process.platform === 'win32' },
  async () => {
    for (const name of signals) {
      const { bashTool, handlers, sent } = setupBackgroundBash();
      try {
        const result = await bashTool.execute(
          '1',
          { command: `sleep 0.05; sh -c 'kill -${name} $$'` },
          undefined,
          undefined,
          createContext('tui'),
        );
        expect(result.isError, result.content[0]?.text).toBe(undefined);
        for (let attempt = 0; attempt < 500 && sent.length === 0; attempt++)
          await new Promise((resolve) => setTimeout(resolve, 20));
        expect(sent[0]).toMatch(new RegExp(`was terminated by signal SIG${name}\\.`));
      } finally {
        for (const handler of handlers['session_shutdown'] ?? []) await handler();
      }
    }
  },
);

test(
  'user running a multi-command one-shot background_bash command killed by a signal sees the terminating signal in the result',
  { timeout: 30000, skip: process.platform === 'win32' },
  async () => {
    for (const name of signals) {
      const { bashTool, handlers } = setupBackgroundBash();
      try {
        const result = await bashTool.execute(
          '1',
          { command: `sleep 0.05; sh -c 'kill -${name} $$'` },
          undefined,
          undefined,
          createContext('print'),
        );
        expect(result.isError, result.content[0]?.text).toBe(undefined);
        expect(result.content[0]?.text ?? '').toMatch(
          new RegExp(`was terminated by signal SIG${name}\\.`),
        );
      } finally {
        for (const handler of handlers['session_shutdown'] ?? []) await handler();
      }
    }
  },
);
