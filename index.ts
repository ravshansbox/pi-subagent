import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { type Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify, stripVTControlCharacters } from 'node:util';
import type { AgentToolResult, ThinkingLevel } from '@earendil-works/pi-agent-core';
import { getSupportedThinkingLevels, type Message } from '@earendil-works/pi-ai';
import {
  type ExtensionAPI,
  type ExtensionContext,
  formatReadLineRange,
  getAgentDir,
  getMarkdownTheme,
  getShellConfig,
  isToolCallEventType,
  type ModelRuntime,
  parseArgs,
  resolveCliModel,
  SHELL_COMMAND_ENV_VAR,
  type ThemeColor,
} from '@earendil-works/pi-coding-agent';
import {
  Container,
  Markdown,
  Spacer,
  Text,
  TruncatedText,
  truncateToWidth,
  visibleWidth,
} from '@earendil-works/pi-tui';
import { type Static, Type } from 'typebox';

const MCP_RESOURCE_TOOLS = new Set([
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
]);
const MAX_PARALLEL_TASKS = 8;
const MAX_CHAIN_STEPS = 8;
const MAX_CONCURRENCY = 4;
const RUNNING_EXIT_CODE = -1;
const QUEUED_EXIT_CODE = -2;
const MAX_BACKGROUND_JOBS = 5;
const DEFAULT_MAX_OUTPUT_BYTES = 50 * 1024;
const MAX_OUTPUT_BYTES_LIMIT = 1024 * 1024;
const STDERR_CAP = 50 * 1024;
const DEFAULT_MAX_DEPTH = 2;
const SHUTDOWN_GRACE_MS = 5000;
const JOB_POLL_MS = 50;

function canonicalPath(target: string): string {
  const resolved = path.resolve(target);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function sameDirectory(left: string, right: string): boolean {
  const resolvedLeft = path.resolve(left);
  const resolvedRight = path.resolve(right);
  try {
    const leftStat = fs.statSync(resolvedLeft);
    const rightStat = fs.statSync(resolvedRight);
    if (leftStat.isDirectory() && rightStat.isDirectory()) {
      return leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino;
    }
  } catch {}
  return canonicalPath(resolvedLeft) === canonicalPath(resolvedRight);
}
const BASH_DESCENDANT_POLL_MS = 100;
const BASH_STREAM_CLOSE_GRACE_MS = 100;
const EXITED_BASH_JOB_POLL_MS = 1000;
const MAX_BACKGROUND_BASH_LOG_BYTES = 10 * 1024 * 1024;
const PROCESS_JOB_ENV = 'PI_SUBAGENT_PROCESS_JOB';
const PROCESS_JOB_FILES_ENV = 'PI_SUBAGENT_PROCESS_JOB_FILES';
const ACTIVE_TOOLS_ENV = 'PI_SUBAGENT_ACTIVE_TOOLS';
const BACKGROUND_BASH_TRUNCATION_NOTICE = '\n[output truncated: log limit of 10 MiB reached]\n';
const execFileAsync = promisify(execFile);

function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 999500) return `${Math.round(count / 1000)}k`;
  return `${Math.round(count / 1000000)}m`;
}

function formatUsageStats(
  usage: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    contextTokens?: number;
    turns?: number;
    cacheHitRate?: number | undefined;
  },
  model?: string,
  contextWindow?: number,
  thinkingLevel?: string,
): string {
  const parts: string[] = [];
  if (model) {
    parts.push(thinkingLevel ? `${model} ${thinkingLevel}` : model);
  }
  if (usage.contextTokens && contextWindow) {
    const percent = ((usage.contextTokens / contextWindow) * 100).toFixed(0);
    parts.push(`${percent}%/${formatTokens(contextWindow)}`);
  }
  const tokens: string[] = [];
  if (usage.cacheRead) tokens.push(`R${formatTokens(usage.cacheRead)}`);
  if (usage.cacheWrite) tokens.push(`W${formatTokens(usage.cacheWrite)}`);
  const cacheHitRate = usage.cacheHitRate?.toFixed(0);
  if (tokens.length > 0 && cacheHitRate !== undefined && Number(cacheHitRate) < 80) {
    tokens.push(`CH${cacheHitRate}%`);
  }
  if (tokens.length > 0) parts.push(tokens.join(' '));
  if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? 's' : ''}`);
  return parts.join(' • ');
}

function shorten(text: string, maxLength: number): string {
  return text.length > maxLength ? `${text.slice(0, maxLength)}...` : text;
}

function formatToolCall(
  toolName: string,
  args: Record<string, unknown>,
  themeFg: (color: ThemeColor, text: string) => string,
): string {
  const shortenPath = (p: string) => {
    const home = os.homedir();
    return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
  };

  switch (toolName) {
    case 'bash': {
      const command = String(args['command'] || '...');
      const preview = shorten(command, 60);
      return themeFg('muted', '$ ') + themeFg('toolOutput', preview);
    }
    case 'read': {
      const rawPath = String(args['file_path'] || args['path'] || '...');
      const filePath = shortenPath(rawPath);
      const lineRange = formatReadLineRange(args['offset'], args['limit']);
      let text = themeFg('accent', filePath);
      if (lineRange) {
        text += themeFg('warning', lineRange);
      }
      return themeFg('muted', 'read ') + text;
    }
    case 'write': {
      const rawPath = String(args['file_path'] || args['path'] || '...');
      const filePath = shortenPath(rawPath);
      const content = String(args['content'] || '');
      const lines = content.split('\n').length;
      let text = themeFg('muted', 'write ') + themeFg('accent', filePath);
      if (lines > 1) text += themeFg('dim', ` (${lines} lines)`);
      return text;
    }
    case 'edit': {
      const rawPath = String(args['file_path'] || args['path'] || '...');
      return themeFg('muted', 'edit ') + themeFg('accent', shortenPath(rawPath));
    }
    case 'ls': {
      const rawPath = String(args['path'] || '.');
      return themeFg('muted', 'ls ') + themeFg('accent', shortenPath(rawPath));
    }
    case 'find': {
      const pattern = String(args['pattern'] || '*');
      const rawPath = String(args['path'] || '.');
      return (
        themeFg('muted', 'find ') +
        themeFg('accent', pattern) +
        themeFg('dim', ` in ${shortenPath(rawPath)}`)
      );
    }
    case 'grep': {
      const pattern = String(args['pattern'] || '');
      const rawPath = String(args['path'] || '.');
      return (
        themeFg('muted', 'grep ') +
        themeFg('accent', `/${pattern}/`) +
        themeFg('dim', ` in ${shortenPath(rawPath)}`)
      );
    }
    default: {
      const argsStr = JSON.stringify(args);
      const preview = shorten(argsStr, 50);
      return themeFg('accent', toolName) + themeFg('dim', ` ${preview}`);
    }
  }
}

interface UsageStats {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  contextTokens: number;
  turns: number;
  cacheHitRate?: number | undefined;
}

function emptyUsage(): UsageStats {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, contextTokens: 0, turns: 0 };
}

interface SingleResult {
  label: string;
  task: string;
  exitCode: number;
  messages: Message[];
  stderr: string;
  usage: UsageStats;
  model?: string | undefined;
  contextWindow?: number | undefined;
  thinkingLevel?: string | undefined;
  stopReason?: string | undefined;
  errorMessage?: string | undefined;
  step?: number | undefined;
}

interface SubagentDetails {
  mode: 'single' | 'parallel' | 'chain';
  results: SingleResult[];
  totalSteps?: number | undefined;
}

function getFinalOutput(messages: Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role === 'assistant') {
      return msg.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n\n');
    }
  }
  return '';
}

function isFailedResult(result: SingleResult): boolean {
  return (
    result.exitCode !== 0 ||
    result.stopReason === 'error' ||
    result.stopReason === 'aborted' ||
    result.stopReason === 'length'
  );
}

class ParallelWorkerFailure extends Error {
  constructor(result: SingleResult) {
    super(getResultOutput(result));
  }
}

function parallelProgress(results: SingleResult[]) {
  const running = results.filter((result) => result.exitCode === RUNNING_EXIT_CODE).length;
  const queued = results.filter((result) => result.exitCode === QUEUED_EXIT_CODE).length;
  const pending = running + queued;
  const done = results.length - pending;
  const text = `${done}/${results.length} done, ${running} running${queued ? `, ${queued} queued` : ''}`;
  return { pending, text };
}

function hasLengthPartialOutput(result: SingleResult): boolean {
  return result.stopReason === 'length' && getFinalOutput(result.messages) !== '';
}

function getFailureDiagnostic(result: SingleResult): string {
  if (hasLengthPartialOutput(result)) return '';
  return result.errorMessage?.trim() || result.stderr.trim();
}

function getResultOutput(result: SingleResult): string {
  const output = getFinalOutput(result.messages);
  if (isFailedResult(result)) {
    if (hasLengthPartialOutput(result)) return output;
    if (result.errorMessage?.trim()) return result.errorMessage;
    if (result.stderr.trim()) return result.stderr;
  }
  return output || '(no output)';
}

const TRUNCATION_NOTES = {
  details: 'Full output preserved in tool details.',
  discarded: 'Omitted text was discarded.',
  neutral: '',
};

type TruncationNote = keyof typeof TRUNCATION_NOTES;

function truncateOutput(output: string, maxBytes: number, note: TruncationNote): string {
  const byteLength = Buffer.byteLength(output, 'utf8');
  if (byteLength <= maxBytes) return output;

  const truncated = Buffer.from(output)
    .toString('utf8', 0, maxBytes)
    .replace(/\uFFFD$/, '');
  const noteText = TRUNCATION_NOTES[note];
  return `${truncated}\n\n[Output truncated: ${byteLength - Buffer.byteLength(truncated, 'utf8')} bytes omitted.${noteText ? ` ${noteText}` : ''}]`;
}

type DisplayItem =
  | { type: 'text'; text: string }
  | { type: 'toolCall'; name: string; args: Record<string, unknown> };

function getDisplayItems(messages: Message[]): DisplayItem[] {
  const items: DisplayItem[] = [];
  for (const msg of messages) {
    if (msg.role === 'assistant') {
      for (const part of msg.content) {
        if (part.type === 'text') items.push({ type: 'text', text: part.text });
        else if (part.type === 'toolCall')
          items.push({ type: 'toolCall', name: part.name, args: part.arguments });
      }
    }
  }
  return items;
}

async function mapWithConcurrencyLimit<TIn, TOut>(
  items: TIn[],
  concurrency: number,
  signal: AbortSignal | undefined,
  fn: (item: TIn, index: number, signal: AbortSignal) => Promise<TOut>,
): Promise<TOut[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results: TOut[] = Array.from({ length: items.length });
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  let nextIndex = 0;
  let failure: { error: unknown } | undefined;
  const workers = Array.from({ length: limit }, async () => {
    while (!controller.signal.aborted) {
      const current = nextIndex++;
      if (current >= items.length) return;
      try {
        results[current] = await fn(items[current]!, current, controller.signal);
      } catch (error) {
        if (!failure) {
          failure = { error };
          controller.abort(error);
        }
        return;
      }
    }
  });
  try {
    await Promise.all(workers);
  } finally {
    signal?.removeEventListener('abort', abort);
  }
  if (failure) throw failure.error;
  if (signal?.aborted && nextIndex < items.length) throw new Error('Subagent was aborted');
  return results;
}

function getPiInvocation(
  args: string[],
  hasRuntimeKey: boolean,
): { command: string; args: string[] } {
  const execName = path.basename(process.execPath).toLowerCase();
  const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
  const currentScript = process.argv[1];
  const isBunVirtualScript = currentScript?.startsWith('/$bunfs/root/');
  const cli =
    currentScript && !isBunVirtualScript && fs.existsSync(currentScript)
      ? currentScript
      : undefined;
  if (hasRuntimeKey) {
    return {
      command: isGenericRuntime ? process.execPath : 'node',
      args: [fileURLToPath(new URL('./run-pi.mjs', import.meta.url)), cli ?? '', ...args],
    };
  }

  if (cli) return { command: process.execPath, args: [cli, ...args] };

  if (!isGenericRuntime) {
    return { command: process.execPath, args };
  }

  return { command: 'pi', args };
}

type OnUpdateCallback = (partial: AgentToolResult<SubagentDetails>) => void;

interface ParentSettings {
  provider?: string | undefined;
  model?: string | undefined;
  thinkingLevel?: ThinkingLevel | undefined;
  reasoning?: boolean | undefined;
  contextWindow?: number | undefined;
  depth: number;
  maxDepth: number;
  tools: string[];
  activeTools: string[];
  excludeTools: string[];
  extensionArgs: string[];
}

interface SubagentOverride {
  provider?: string | undefined;
  model?: string | undefined;
  thinkingLevel?: ThinkingLevel | undefined;
}

interface SubagentItem extends SubagentOverride {
  task: string;
  cwd?: string | undefined;
}

function hasPartialModelOverride(override: SubagentOverride): boolean {
  const hasProvider = override.provider !== undefined;
  const hasModel = override.model !== undefined;
  return hasProvider !== hasModel;
}

function validateSubagentOverrides(params: {
  provider?: string | undefined;
  model?: string | undefined;
  tasks?: readonly SubagentOverride[] | undefined;
  chain?: readonly SubagentOverride[] | undefined;
}): string | undefined {
  if (hasPartialModelOverride(params)) return 'Provider and model must be provided together.';
  for (const [index, task] of (params.tasks ?? []).entries()) {
    if (hasPartialModelOverride(task))
      return `Task ${index + 1}: provider and model must be provided together.`;
  }
  for (const [index, step] of (params.chain ?? []).entries()) {
    if (hasPartialModelOverride(step))
      return `Chain step ${index + 1}: provider and model must be provided together.`;
  }
  return undefined;
}

function applyOverride(
  base: ParentSettings,
  override: SubagentOverride,
  modelRegistry: ExtensionContext['modelRegistry'] | undefined,
): ParentSettings {
  const settings: ParentSettings = { ...base };
  if (override.provider !== undefined && override.model !== undefined) {
    const model = modelRegistry?.find(override.provider, override.model);
    settings.provider = override.provider;
    settings.model = override.model;
    settings.contextWindow = model?.contextWindow;
    settings.reasoning = model?.reasoning;
  }
  if (override.thinkingLevel !== undefined) settings.thinkingLevel = override.thinkingLevel;
  return settings;
}

interface SingleAgentOptions {
  defaultCwd: string;
  parent: ParentSettings;
  projectTrusted: boolean;
  override?: SubagentOverride | undefined;
  modelRegistry?: ExtensionContext['modelRegistry'] | undefined;
  label: string;
  task: string;
  cwd?: string | undefined;
  step?: number | undefined;
  signal: AbortSignal | undefined;
  onUpdate: OnUpdateCallback | undefined;
  updateOnSpawn?: boolean;
  makeDetails: (results: SingleResult[]) => SubagentDetails;
  trackJob: (job: TrackedProcessJob) => () => void;
}

function expandHome(cwd: string): string {
  if (process.platform === 'win32' && cwd.startsWith('~\\')) cwd = `~/${cwd.slice(2)}`;
  if (cwd === '~') return os.homedir();
  if (cwd.startsWith('~/')) return path.join(os.homedir(), cwd.slice(2));
  return cwd;
}

function normalizeShellPath(shellPath: string): string {
  let normalized = shellPath;
  if (
    process.platform === 'win32' &&
    normalized.startsWith('/') &&
    !normalized.startsWith('//') &&
    !normalized.includes('\\')
  ) {
    const match = normalized.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
    if (match) {
      const suffix = match[2]?.replaceAll('/', '\\');
      normalized = `${match[1]!.toUpperCase()}:\\${suffix ?? ''}`;
    }
  }
  normalized = expandHome(normalized);
  return normalized.startsWith('file://') ? fileURLToPath(normalized) : normalized;
}

function resolveParentResource(source: string): string {
  return /^(?:(?:npm|git|github|https?|ssh|builtin):|file:\/\/)/.test(source.trim())
    ? source
    : path.resolve(expandHome(source));
}

async function runSingleAgent({
  defaultCwd,
  parent,
  projectTrusted,
  override,
  modelRegistry,
  label,
  task,
  cwd,
  step,
  signal,
  onUpdate,
  updateOnSpawn,
  makeDetails,
  trackJob,
}: SingleAgentOptions): Promise<SingleResult> {
  const settings = applyOverride(parent, override ?? {}, modelRegistry);
  const effectiveCwd = cwd === undefined ? defaultCwd : path.resolve(defaultCwd, expandHome(cwd));
  const args: string[] = ['--mode', 'json', '-p', '--no-session'];
  if (settings.provider && settings.model) {
    args.push('--provider', settings.provider, '--model', settings.model);
  }
  if (settings.thinkingLevel) args.push('--thinking', settings.thinkingLevel);
  args.push(...settings.extensionArgs);
  const selfExtensionPath = fileURLToPath(import.meta.url);
  if (!settings.extensionArgs.includes(selfExtensionPath)) args.push('-e', selfExtensionPath);
  args.push('--tools', settings.tools.join(','));
  if (settings.excludeTools.length > 0)
    args.push('--exclude-tools', settings.excludeTools.join(','));
  if (sameDirectory(effectiveCwd, defaultCwd)) {
    args.push(projectTrusted ? '--approve' : '--no-approve');
  }
  const model =
    settings.provider && settings.model ? `${settings.provider} ${settings.model}` : undefined;

  const currentResult: SingleResult = {
    label,
    task,
    exitCode: 0,
    messages: [],
    stderr: '',
    usage: emptyUsage(),
    model,
    contextWindow: settings.contextWindow,
    thinkingLevel: settings.reasoning ? settings.thinkingLevel || 'off' : undefined,
    step,
  };

  const emitUpdate = () => {
    if (onUpdate) {
      onUpdate({
        content: [{ type: 'text', text: getFinalOutput(currentResult.messages) || '(running...)' }],
        details: makeDetails([{ ...currentResult, exitCode: RUNNING_EXIT_CODE }]),
      });
    }
  };

  if (signal?.aborted) throw new Error('Subagent was aborted');
  let credentialProvider: string | undefined;
  if (settings.provider && settings.model && modelRegistry?.getAll) {
    try {
      const modelRuntime: Pick<ModelRuntime, 'getModels'> = {
        getModels: () => modelRegistry.getAll(),
      };
      credentialProvider = resolveCliModel({
        cliProvider: settings.provider,
        cliModel: settings.model,
        inlineApiKey: true,
        modelRuntime: modelRuntime as ModelRuntime,
      }).model?.provider;
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Could not resolve model ${settings.provider}/${settings.model} for subagent credentials: ${cause}`,
        { cause: error },
      );
    }
  }
  const runtimeKey =
    credentialProvider &&
    modelRegistry?.getProviderAuthStatus?.(credentialProvider).source === 'runtime'
      ? await modelRegistry.getApiKeyForProvider(credentialProvider)
      : undefined;
  if (signal?.aborted) throw new Error('Subagent was aborted');
  let wasAborted = false;
  await getDarwinProcessApi();
  const marker = randomUUID();
  const shellRecord = createJobShellRecord();
  let exitCode = 1;
  let spawnedJob: TrackedProcessJob | undefined;
  try {
    exitCode = await new Promise<number>((resolve) => {
      const invocation = getPiInvocation(args, Boolean(runtimeKey));
      const gated = process.platform === 'darwin';
      const spawnCommand = gated ? '/bin/sh' : invocation.command;
      const spawnArgs = gated
        ? [
            '-c',
            `${waitForJobGateCommand(shellRecord)}\nexec "$@"`,
            'pi-subagent',
            invocation.command,
            ...invocation.args,
          ]
        : invocation.args;
      const proc = spawn(spawnCommand, spawnArgs, {
        cwd: effectiveCwd,
        env: {
          ...withResolvedAgentDir(createJobEnvironment(marker, shellRecord)),
          PI_SUBAGENT_DEPTH: String(settings.depth + 1),
          PI_SUBAGENT_MAX_DEPTH: String(settings.maxDepth),
          [ACTIVE_TOOLS_ENV]: JSON.stringify(settings.activeTools),
        },
        shell: false,
        detached: true,
        stdio: runtimeKey ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
      });
      const job: TrackedProcessJob = {
        child: proc,
        marker,
        trackedPids: new Map(),
        trackedUniqueIds: new Set(),
        shellRecord,
      };
      spawnedJob = job;
      const markJobExited = trackJob(job);
      let notifiedExit = false;
      const notifyJobExit = () => {
        if (notifiedExit) return;
        notifiedExit = true;
        markJobExited();
      };
      const keyPipe = proc.stdio[3];
      if (keyPipe instanceof Writable) {
        keyPipe.on('error', () => {});
        keyPipe.end(runtimeKey);
      }
      if (updateOnSpawn) proc.once('spawn', emitUpdate);
      proc.stdin.on('error', () => {});
      proc.stdin.end(`Task: ${task}`);
      if (gated) void releaseJobGate(shellRecord);
      let buffer = '';
      let stopPromise: Promise<void> | undefined;
      const stop = () => {
        wasAborted = true;
        stopPromise ??= stopJob(job);
      };
      if (signal?.aborted) stop();
      else signal?.addEventListener('abort', stop, { once: true });
      const stopWatchingAbort = () => {
        signal?.removeEventListener('abort', stop);
      };
      proc.stdout.setEncoding('utf8');
      proc.stderr.setEncoding('utf8');

      const processLine = (line: string) => {
        if (!line.trim()) return;
        let event: { type?: string; message?: Message };
        try {
          event = JSON.parse(line);
        } catch {
          return;
        }

        if (event.type === 'message_end' && event.message) {
          const msg = event.message as Message;
          currentResult.messages.push(msg);

          if (msg.role === 'assistant') {
            currentResult.usage.turns++;
            const usage = msg.usage;
            if (usage) {
              currentResult.usage.input += usage.input || 0;
              currentResult.usage.output += usage.output || 0;
              currentResult.usage.cacheRead += usage.cacheRead || 0;
              currentResult.usage.cacheWrite += usage.cacheWrite || 0;
              currentResult.usage.contextTokens = usage.totalTokens || 0;
              const prompt = (usage.input || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0);
              currentResult.usage.cacheHitRate =
                prompt > 0 ? ((usage.cacheRead || 0) / prompt) * 100 : undefined;
            }
            if (!currentResult.model && msg.model)
              currentResult.model = msg.provider ? `${msg.provider} ${msg.model}` : msg.model;
            if (msg.stopReason) currentResult.stopReason = msg.stopReason;
            if (msg.errorMessage) currentResult.errorMessage = msg.errorMessage;
          }
          emitUpdate();
        }
      };

      proc.stdout.on('data', (data) => {
        buffer += data.toString();
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) processLine(line);
      });

      proc.stderr.on('data', (data) => {
        currentResult.stderr = (currentResult.stderr + data.toString()).slice(-STDERR_CAP);
      });

      proc.on('close', (code) => {
        notifyJobExit();
        stopWatchingAbort();
        if (buffer.trim()) processLine(buffer);
        const finish = () => resolve(code ?? 1);
        if (stopPromise) void stopPromise.finally(finish);
        else finish();
      });

      proc.on('error', (error) => {
        notifyJobExit();
        stopWatchingAbort();
        currentResult.errorMessage = error.message;
        const finish = () => resolve(1);
        if (stopPromise) void stopPromise.finally(finish);
        else finish();
      });
    });
  } finally {
    if (!spawnedJob) removeJobShellRecord(shellRecord);
  }

  currentResult.exitCode = exitCode;
  if (wasAborted) throw new Error('Subagent was aborted');
  return currentResult;
}

const ThinkingLevelSchema = Type.Union(
  [
    Type.Literal('off'),
    Type.Literal('minimal'),
    Type.Literal('low'),
    Type.Literal('medium'),
    Type.Literal('high'),
    Type.Literal('xhigh'),
    Type.Literal('max'),
  ],
  { description: 'Thinking level for the subagent; defaults to the parent thinking level' },
);

const SubagentOverrideProperties = {
  provider: Type.Optional(
    Type.String({
      description: 'Provider for the subagent (requires model); defaults to the parent provider',
    }),
  ),
  model: Type.Optional(
    Type.String({
      description: 'Model for the subagent (requires provider); defaults to the parent model',
    }),
  ),
  thinkingLevel: Type.Optional(ThinkingLevelSchema),
};

const TaskItem = Type.Object({
  task: Type.String({ description: 'Task to delegate to the subagent' }),
  cwd: Type.Optional(Type.String({ description: 'Working directory for the subagent process' })),
  ...SubagentOverrideProperties,
});

const ChainItem = Type.Object({
  task: Type.String({ description: 'Task with optional {previous} placeholder for prior output' }),
  cwd: Type.Optional(Type.String({ description: 'Working directory for the subagent process' })),
  ...SubagentOverrideProperties,
});

const SubagentParams = Type.Object({
  task: Type.Optional(Type.String({ description: 'Task to delegate (for single mode)' })),
  tasks: Type.Optional(
    Type.Array(TaskItem, {
      description: 'Array of {task} for parallel execution',
      maxItems: MAX_PARALLEL_TASKS,
    }),
  ),
  chain: Type.Optional(
    Type.Array(ChainItem, {
      description: 'Array of {task} for sequential execution',
      maxItems: MAX_CHAIN_STEPS,
    }),
  ),
  cwd: Type.Optional(
    Type.String({ description: 'Working directory for the subagent process (single mode)' }),
  ),
  ...SubagentOverrideProperties,
  maxOutputBytes: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: MAX_OUTPUT_BYTES_LIMIT,
      description: `Maximum bytes of output returned per subagent (default ${DEFAULT_MAX_OUTPUT_BYTES}). Raise it only when you need the full output.`,
    }),
  ),
  background: Type.Optional(
    Type.Boolean({
      description:
        'Run in the background and return at once; use for work that does not block the next step. The result arrives later as a follow-up message.',
    }),
  ),
});

const BackgroundBashParams = Type.Object({
  command: Type.String({ description: 'Bash command to run in the background' }),
});

interface JobShellRecord {
  directory: string;
  file: string;
}

interface TrackedProcessJob {
  child: ChildProcess;
  marker: string;
  trackedPids: Map<number, string>;
  trackedUniqueIds: Set<bigint>;
  shellRecord: JobShellRecord;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function recordShellPidCommand(env: NodeJS.ProcessEnv = process.env): string {
  return (env[PROCESS_JOB_FILES_ENV] ?? '')
    .split(',')
    .filter(Boolean)
    .map((file) => `printf '%s\\n' "$$" >> ${shellQuote(file)} 2>/dev/null || true`)
    .join('\n');
}

function forwardShellSignalsCommand(): string {
  return [
    `trap 'trap - TERM; kill -TERM 0' TERM`,
    `trap 'trap - HUP; kill -HUP 0' HUP`,
    `trap 'trap - INT; kill -TERM 0' INT`,
  ].join('\n');
}

function registerProcessJobTracking(pi: ExtensionAPI): void {
  if (!process.env[PROCESS_JOB_FILES_ENV]) return;
  pi.on('tool_call', (event) => {
    if (!isToolCallEventType('bash', event)) return;
    const prefix = recordShellPidCommand();
    if (prefix) event.input.command = `${prefix}\n${event.input.command}`;
  });
}

function createJobShellRecord(): JobShellRecord {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagent-shells-'));
  return { directory, file: path.join(directory, 'pids') };
}

function jobGateFile(record: JobShellRecord): string {
  return path.join(record.directory, 'gate');
}

function waitForJobGateCommand(record: JobShellRecord): string {
  return `while [ ! -e ${shellQuote(jobGateFile(record))} ]; do :; done`;
}

async function releaseJobGate(record: JobShellRecord): Promise<void> {
  await delay(1);
  try {
    fs.writeFileSync(jobGateFile(record), '');
  } catch {
    return;
  }
}

function removeJobShellRecord(record: JobShellRecord): void {
  fs.rmSync(record.directory, { recursive: true, force: true });
}

function readJobShellPids(record: JobShellRecord): Set<number> {
  let text: string;
  try {
    text = fs.readFileSync(record.file, 'utf8');
  } catch {
    return new Set();
  }
  const pids = new Set<number>();
  for (const line of text.split('\n')) {
    const value = Number(line.trim());
    if (Number.isInteger(value) && value > 0) pids.add(value);
  }
  return pids;
}

function createJobEnvironment(marker: string, shellRecord: JobShellRecord): NodeJS.ProcessEnv {
  const inheritedFiles = process.env[PROCESS_JOB_FILES_ENV];
  return {
    ...process.env,
    [PROCESS_JOB_ENV]: jobMarkerValue(marker),
    [PROCESS_JOB_FILES_ENV]: inheritedFiles
      ? `${inheritedFiles},${shellRecord.file}`
      : shellRecord.file,
  };
}

function withResolvedAgentDir(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const agentDir = env['PI_CODING_AGENT_DIR'];
  if (
    !agentDir ||
    path.isAbsolute(agentDir) ||
    agentDir.startsWith('~') ||
    agentDir.startsWith('file://')
  ) {
    return env;
  }
  return { ...env, PI_CODING_AGENT_DIR: path.resolve(agentDir) };
}

function withPiBinDir(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const binDir = path.join(getAgentDir(), 'bin');
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  const currentPath = env[pathKey] ?? '';
  const pathEntries = currentPath.split(path.delimiter).filter(Boolean);
  const updatedPath = pathEntries.includes(binDir)
    ? currentPath
    : [binDir, currentPath].filter(Boolean).join(path.delimiter);
  return { ...env, [pathKey]: updatedPath };
}

interface BackgroundBashJob extends TrackedProcessJob {
  exited: Promise<void>;
}

interface ProcessEntry {
  ppid: number;
  pgid: number;
  state: string;
  start: string;
  uniqueId?: bigint;
  parentUniqueId?: bigint;
}

interface DarwinProcessInfo extends ProcessEntry {
  pid: number;
}

interface DarwinProcessApi {
  listProcesses(): Promise<DarwinProcessInfo[] | undefined>;
  listChildPids(parentPid: number): Promise<number[] | undefined>;
  processInfo(pid: number): Promise<DarwinProcessInfo | undefined>;
  jxa?: boolean;
}

interface JxaProcessInfo {
  pid: number;
  ppid: number;
  pgid: number;
  state: string;
  start: string;
  uniqueId?: string;
  parentUniqueId?: string;
}

const DARWIN_PID_BUFFER_SIZE = 16_384 * 4;
let darwinProcessApiPromise: Promise<DarwinProcessApi | undefined> | undefined;

const DARWIN_PROCESS_JXA_SCRIPT = `
ObjC.import('Foundation');
ObjC.bindFunction('proc_listallpids', ['int', ['void *', 'int']]);
ObjC.bindFunction('proc_listchildpids', ['int', ['int', 'void *', 'int']]);
ObjC.bindFunction('proc_pidinfo', ['int', ['int', 'int', 'unsigned long long', 'void *', 'int']]);
var input = $.NSFileHandle.fileHandleWithStandardInput;
var output = $.NSFileHandle.fileHandleWithStandardOutput;
var infoBuf = $.NSMutableData.dataWithLength(256);
var childBuf = $.NSMutableData.dataWithLength(16384);
var pidBuf = $.NSMutableData.dataWithLength(65536);
function readLE(ref, offset, count) {
  var value = 0;
  for (var index = count - 1; index >= 0; index--) value = value * 256 + ref[offset + index];
  return value;
}
function hex64(ref, offset) {
  var text = '';
  for (var index = 7; index >= 0; index--) {
    var hex = ref[offset + index].toString(16);
    text += hex.length < 2 ? '0' + hex : hex;
  }
  return text;
}
function processInfo(pid) {
  var size = $.proc_pidinfo(pid, 3, 0, infoBuf.mutableBytes, 256);
  if (size < 136) return null;
  var ref = infoBuf.bytes;
  var status = readLE(ref, 4, 4);
  var result = {
    pid: readLE(ref, 12, 4),
    ppid: readLE(ref, 16, 4),
    pgid: readLE(ref, 100, 4),
    state: status === 5 ? 'Z' : 'S',
    start: readLE(ref, 120, 8) + ':' + readLE(ref, 128, 8),
  };
  var idSize = $.proc_pidinfo(pid, 17, 0, infoBuf.mutableBytes, 256);
  if (idSize >= 32) {
    result.uniqueId = hex64(ref, 16);
    result.parentUniqueId = hex64(ref, 24);
  }
  return result;
}
function childPids(pid) {
  var count = $.proc_listchildpids(pid, childBuf.mutableBytes, 16384);
  var limit = Math.min(count, 4096);
  if (limit < 0) limit = 0;
  var ref = childBuf.bytes;
  var pids = [];
  for (var index = 0; index < limit; index++) {
    var child = readLE(ref, index * 4, 4);
    if (child > 0) pids.push(child);
  }
  return pids;
}
function processTable() {
  var count = $.proc_listallpids(pidBuf.mutableBytes, 65536);
  var limit = Math.min(count, 16384);
  if (limit < 0) limit = 0;
  var ref = pidBuf.bytes;
  var entries = [];
  for (var index = 0; index < limit; index++) {
    var pid = readLE(ref, index * 4, 4);
    if (pid <= 0) continue;
    var info = processInfo(pid);
    if (info) entries.push(info);
  }
  return entries;
}
function respond(id, ok, value) {
  var payload = ok ? { id: id, ok: true, value: value } : { id: id, ok: false, error: value };
  output.writeData($(JSON.stringify(payload) + '\\n').dataUsingEncoding($.NSUTF8StringEncoding));
}
var pending = '';
while (true) {
  var data = input.availableData;
  if (Number(data.length) === 0) break;
  pending += $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding).js;
  var lines = pending.split('\\n');
  pending = lines.pop();
  for (var lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    var line = lines[lineIndex];
    if (!line) continue;
    var request;
    try {
      request = JSON.parse(line);
      var value;
      if (request.op === 'ping') value = true;
      else if (request.op === 'table') value = processTable();
      else if (request.op === 'info') value = processInfo(request.pid);
      else if (request.op === 'children') value = childPids(request.pid);
      respond(request.id, true, value);
    } catch (error) {
      respond(request ? request.id : 0, false, String(error));
    }
  }
}
`;

function toDarwinProcessInfo(info: JxaProcessInfo): DarwinProcessInfo {
  return {
    pid: info.pid,
    ppid: info.ppid,
    pgid: info.pgid,
    state: info.state,
    start: info.start,
    ...(info.uniqueId !== undefined ? { uniqueId: BigInt(`0x${info.uniqueId}`) } : {}),
    ...(info.parentUniqueId !== undefined
      ? { parentUniqueId: BigInt(`0x${info.parentUniqueId}`) }
      : {}),
  };
}

async function loadFfiDarwinProcessApi(): Promise<DarwinProcessApi | undefined> {
  try {
    const originalEmitWarning = process.emitWarning;
    process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
      if (typeof warning === 'string' && warning.includes('FFI is an experimental feature')) return;
      (originalEmitWarning as (...params: unknown[]) => void).call(process, warning, ...args);
    }) as typeof process.emitWarning;
    let ffi: typeof import('node:ffi');
    try {
      ffi = await import('node:ffi');
    } finally {
      process.emitWarning = originalEmitWarning;
    }
    const { functions } = ffi.dlopen('/usr/lib/libproc.dylib', {
      proc_listallpids: { arguments: ['pointer', 'i32'], return: 'i32' },
      proc_listchildpids: { arguments: ['i32', 'pointer', 'i32'], return: 'i32' },
      proc_pidinfo: { arguments: ['i32', 'i32', 'u64', 'pointer', 'i32'], return: 'i32' },
    });
    const infoBuffer = Buffer.alloc(256);
    const readInfo = (pid: number): DarwinProcessInfo | undefined => {
      const size = functions.proc_pidinfo(pid, 3, 0n, infoBuffer, infoBuffer.length);
      if (size < 136) return undefined;
      const status = infoBuffer.readUInt32LE(4);
      const info: DarwinProcessInfo = {
        pid: infoBuffer.readUInt32LE(12),
        ppid: infoBuffer.readUInt32LE(16),
        pgid: infoBuffer.readUInt32LE(100),
        state: status === 5 ? 'Z' : 'S',
        start: `${infoBuffer.readBigUInt64LE(120)}:${infoBuffer.readBigUInt64LE(128)}`,
      };
      const identifierSize = functions.proc_pidinfo(pid, 17, 0n, infoBuffer, infoBuffer.length);
      if (identifierSize >= 32) {
        info.uniqueId = infoBuffer.readBigUInt64LE(16);
        info.parentUniqueId = infoBuffer.readBigUInt64LE(24);
      }
      return info;
    };
    return {
      listProcesses: async () => {
        const buffer = Buffer.alloc(DARWIN_PID_BUFFER_SIZE);
        const count = functions.proc_listallpids(buffer, buffer.length);
        if (count < 0) return undefined;
        const limit = Math.min(count, Math.floor(buffer.length / 4));
        const infos: DarwinProcessInfo[] = [];
        for (let index = 0; index < limit; index++) {
          const info = readInfo(buffer.readInt32LE(index * 4));
          if (info) infos.push(info);
          if (index > 0 && index % 256 === 0) await delay(0);
        }
        return infos;
      },
      listChildPids: async (parentPid) => {
        const buffer = Buffer.alloc(DARWIN_PID_BUFFER_SIZE);
        const count = functions.proc_listchildpids(parentPid, buffer, buffer.length);
        if (count < 0) return undefined;
        const limit = Math.min(count, Math.floor(buffer.length / 4));
        const pids: number[] = [];
        for (let index = 0; index < limit; index++) {
          const pid = buffer.readInt32LE(index * 4);
          if (pid > 0) pids.push(pid);
        }
        return pids;
      },
      processInfo: async (pid) => readInfo(pid),
    };
  } catch {
    return undefined;
  }
}

async function loadJxaDarwinProcessApi(): Promise<DarwinProcessApi | undefined> {
  let child: ChildProcess;
  try {
    child = spawn('/usr/bin/osascript', ['-l', 'JavaScript', '-e', DARWIN_PROCESS_JXA_SCRIPT], {
      stdio: ['pipe', 'pipe', 'ignore'],
    });
  } catch {
    return undefined;
  }
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (reason: Error) => void }
  >();
  let nextId = 1;
  let keepAlive: NodeJS.Timeout | undefined;
  const syncReference = () => {
    if (pending.size > 0) keepAlive ??= setInterval(() => {}, 1000);
    else {
      clearInterval(keepAlive);
      keepAlive = undefined;
    }
  };
  const fail = (error: Error) => {
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
    syncReference();
  };
  child.once('error', fail);
  child.once('exit', () => fail(new Error('Darwin process helper exited')));
  child.stdin?.on('error', () => {});
  const rl = createInterface({ input: child.stdout! });
  rl.on('line', (line) => {
    let message: { id?: number; ok?: boolean; value?: unknown; error?: string };
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof message.id !== 'number') return;
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    syncReference();
    if (message.ok) entry.resolve(message.value);
    else entry.reject(new Error(message.error ?? 'Darwin process helper failed'));
  });
  for (const handle of [child, child.stdin, child.stdout]) {
    (handle as { unref?: () => void } | null)?.unref?.();
  }
  const request = (op: string, pid?: number): Promise<unknown> =>
    new Promise((resolve, reject) => {
      if (child.exitCode !== null || !child.stdin || child.stdin.destroyed) {
        reject(new Error('Darwin process helper is not running'));
        return;
      }
      const id = nextId++;
      pending.set(id, { resolve, reject });
      syncReference();
      child.stdin.write(`${JSON.stringify({ id, op, pid })}
`);
    });
  try {
    await request('ping');
  } catch {
    child.kill();
    return undefined;
  }
  process.once('exit', () => {
    if (child.exitCode === null) child.kill();
  });
  return {
    listProcesses: async () => {
      const value = await request('table');
      if (!Array.isArray(value)) return undefined;
      return value.map((entry) => toDarwinProcessInfo(entry as JxaProcessInfo));
    },
    listChildPids: async (parentPid) => {
      const value = await request('children', parentPid);
      if (!Array.isArray(value)) return undefined;
      return value.filter((pid): pid is number => typeof pid === 'number' && pid > 0);
    },
    processInfo: async (pid) => {
      const value = (await request('info', pid)) as JxaProcessInfo | null | undefined;
      return value && typeof value === 'object' ? toDarwinProcessInfo(value) : undefined;
    },
    jxa: true,
  };
}

async function hasPsProcessTable(): Promise<boolean> {
  try {
    await execFileAsync('ps', ['-p', String(process.pid), '-o', 'pid=']);
    return true;
  } catch {
    return false;
  }
}

async function loadDarwinProcessApi(): Promise<DarwinProcessApi | undefined> {
  if (process.platform !== 'darwin') return undefined;
  const ffi = await loadFfiDarwinProcessApi();
  if (ffi) return ffi;
  if (!(await hasPsProcessTable())) return undefined;
  return loadJxaDarwinProcessApi();
}

function getDarwinProcessApi(): Promise<DarwinProcessApi | undefined> {
  if (process.platform !== 'darwin') return Promise.resolve(undefined);
  darwinProcessApiPromise ??= loadDarwinProcessApi();
  return darwinProcessApiPromise;
}

async function readDarwinProcessTable(
  api: DarwinProcessApi,
): Promise<Map<number, ProcessEntry> | undefined> {
  try {
    const infos = await api.listProcesses();
    if (!infos) return undefined;
    const table = new Map<number, ProcessEntry>();
    for (const info of infos) {
      table.set(info.pid, {
        ppid: info.ppid,
        pgid: info.pgid,
        state: info.state,
        start: info.start,
        ...(info.uniqueId !== undefined ? { uniqueId: info.uniqueId } : {}),
        ...(info.parentUniqueId !== undefined ? { parentUniqueId: info.parentUniqueId } : {}),
      });
    }
    return table;
  } catch {
    return undefined;
  }
}

async function readLinuxProcessTable(): Promise<Map<number, ProcessEntry> | undefined> {
  try {
    const table = new Map<number, ProcessEntry>();
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      let stat: string;
      try {
        stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
      } catch {
        continue;
      }
      const close = stat.lastIndexOf(')');
      if (close === -1) continue;
      const fields = stat
        .slice(close + 2)
        .trim()
        .split(/\s+/);
      const state = fields[0];
      const ppid = Number(fields[1]);
      const pgid = Number(fields[2]);
      const start = fields[19];
      if (state === undefined || start === undefined) continue;
      if (!Number.isInteger(ppid) || !Number.isInteger(pgid)) continue;
      table.set(Number(entry), { ppid, pgid, state, start });
    }
    return table;
  } catch {
    return undefined;
  }
}

interface PsProcessRow {
  entry: ProcessEntry;
  startSeconds?: number;
}

async function readPsProcessTable(): Promise<Map<number, PsProcessRow> | undefined> {
  try {
    const { stdout } = await execFileAsync(
      'ps',
      ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'pgid=', '-o', 'stat=', '-o', 'lstart='],
      { env: { ...process.env, LC_ALL: 'C' } },
    );
    const rows = new Map<number, PsProcessRow>();
    for (const line of stdout.split('\n')) {
      const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/);
      if (!match) continue;
      const [, pid, ppid, pgid, state, start] = match;
      const parsed = Date.parse(start!);
      const startSeconds = Number.isFinite(parsed) ? Math.floor(parsed / 1000) : undefined;
      rows.set(Number(pid), {
        entry: {
          ppid: Number(ppid),
          pgid: Number(pgid),
          state: state!,
          start: start!,
        },
        ...(startSeconds !== undefined ? { startSeconds } : {}),
      });
    }
    return rows;
  } catch {
    return undefined;
  }
}

async function readJxaJobProcessTable(
  api: DarwinProcessApi,
  job: TrackedProcessJob,
): Promise<Map<number, ProcessEntry> | undefined> {
  let minStart: number | undefined;
  for (const start of job.trackedPids.values()) {
    const colon = start.indexOf(':');
    const seconds = Number(colon === -1 ? start : start.slice(0, colon));
    if (Number.isFinite(seconds) && (minStart === undefined || seconds < minStart)) {
      minStart = seconds;
    }
  }
  const rows = await readPsProcessTable();
  if (!rows) return readDarwinProcessTable(api);
  const shellPids = readJobShellPids(job.shellRecord);
  const table = new Map<number, ProcessEntry>();
  for (const [pid, row] of rows) {
    const candidate =
      minStart === undefined ||
      row.startSeconds === undefined ||
      row.startSeconds >= minStart ||
      job.trackedPids.has(pid) ||
      shellPids.has(pid) ||
      (job.child.pid !== undefined && row.entry.pgid === job.child.pid);
    if (!candidate) continue;
    const info = await api.processInfo(pid);
    if (!info) continue;
    table.set(pid, {
      ppid: info.ppid,
      pgid: info.pgid,
      state: info.state,
      start: info.start,
      ...(info.uniqueId !== undefined ? { uniqueId: info.uniqueId } : {}),
      ...(info.parentUniqueId !== undefined ? { parentUniqueId: info.parentUniqueId } : {}),
    });
  }
  return table;
}

async function readProcessTable(
  job?: TrackedProcessJob,
): Promise<Map<number, ProcessEntry> | undefined> {
  if (process.platform === 'linux') {
    const table = await readLinuxProcessTable();
    if (table) return table;
  }
  const darwinApi = await getDarwinProcessApi();
  if (darwinApi) {
    let table: Map<number, ProcessEntry> | undefined;
    if (job && darwinApi.jxa) {
      try {
        table = await readJxaJobProcessTable(darwinApi, job);
      } catch {
        table = await readDarwinProcessTable(darwinApi);
      }
    } else {
      table = await readDarwinProcessTable(darwinApi);
    }
    if (table) return table;
  }
  const rows = await readPsProcessTable();
  if (!rows) return undefined;
  const table = new Map<number, ProcessEntry>();
  for (const [pid, row] of rows) table.set(pid, row.entry);
  return table;
}

async function listJobMarkerPids(marker: string): Promise<Set<number> | undefined> {
  const envPrefix = `${PROCESS_JOB_ENV}=`;
  const hasMarker = (assignment: string) =>
    assignment.startsWith(envPrefix) &&
    assignment.slice(envPrefix.length).split(',').includes(marker);
  if (process.platform === 'linux') {
    try {
      const pids = new Set<number>();
      for (const entry of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(entry)) continue;
        let environ: string;
        let stat: string;
        try {
          environ = fs.readFileSync(`/proc/${entry}/environ`, 'utf8');
          if (!environ.split('\0').some(hasMarker)) continue;
          stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
        } catch {
          continue;
        }
        const close = stat.lastIndexOf(')');
        const state = stat.slice(close + 2, close + 3);
        if (state !== '' && !state.startsWith('Z')) pids.add(Number(entry));
      }
      return pids;
    } catch {
      return undefined;
    }
  }
  try {
    const { stdout } = await execFileAsync(
      'ps',
      ['-A', '-E', '-ww', '-o', 'pid=', '-o', 'stat=', '-o', 'command='],
      { maxBuffer: 64 * 1024 * 1024 },
    );
    const pids = new Set<number>();
    for (const line of stdout.split('\n')) {
      const match = line.trim().match(/^(\d+)\s+(\S+)\s+(.*)$/);
      if (!match) continue;
      const [, pid, state, command] = match;
      if (state === undefined || state.startsWith('Z')) continue;
      if (!command?.split(/\s+/).some(hasMarker)) continue;
      pids.add(Number(pid));
    }
    return pids;
  } catch {
    return undefined;
  }
}

function jobMarkerValue(marker: string): string {
  const inherited = process.env[PROCESS_JOB_ENV];
  return inherited ? `${inherited},${marker}` : marker;
}

function collectJobPids(
  job: TrackedProcessJob,
  table: Map<number, ProcessEntry>,
  markerPids: Set<number>,
): Set<number> {
  const pids = new Set<number>();
  const bashPid = job.child.pid;
  const shellPids = readJobShellPids(job.shellRecord);
  for (const [pid, entry] of table) {
    if (entry.state.startsWith('Z')) continue;
    if (job.trackedPids.get(pid) === entry.start) pids.add(pid);
    if (entry.uniqueId !== undefined && job.trackedUniqueIds.has(entry.uniqueId)) pids.add(pid);
    if (bashPid !== undefined && entry.pgid === bashPid) pids.add(pid);
    if (shellPids.has(pid) || shellPids.has(entry.pgid)) pids.add(pid);
    if (markerPids.has(pid)) pids.add(pid);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const [pid, entry] of table) {
      if (pids.has(pid) || entry.state.startsWith('Z')) continue;
      if (
        pids.has(entry.ppid) ||
        (entry.parentUniqueId !== undefined && job.trackedUniqueIds.has(entry.parentUniqueId))
      ) {
        pids.add(pid);
        changed = true;
        if (entry.uniqueId !== undefined) job.trackedUniqueIds.add(entry.uniqueId);
      }
    }
  }
  for (const pid of pids) {
    const entry = table.get(pid);
    if (entry) {
      job.trackedPids.set(pid, entry.start);
      if (entry.uniqueId !== undefined) job.trackedUniqueIds.add(entry.uniqueId);
    }
  }
  return pids;
}

async function hasLiveJobDescendants(job: TrackedProcessJob): Promise<boolean | undefined> {
  const table = await readProcessTable(job);
  if (!table) return undefined;
  const markerPids = (await listJobMarkerPids(job.marker)) ?? new Set<number>();
  return collectJobPids(job, table, markerPids).size > 0;
}

function signalProcess(pid: number, signal: NodeJS.Signals): boolean {
  try {
    return process.kill(pid, signal);
  } catch {
    return false;
  }
}

async function trackJobDescendantsFast(
  job: TrackedProcessJob,
  isActive: () => boolean,
  api: DarwinProcessApi,
): Promise<void> {
  let burstUntil = performance.now() + 250;
  while (isActive()) {
    const shellPids = readJobShellPids(job.shellRecord);
    const queue: number[] = [];
    const descendantPids = new Set<number>();
    if (job.child.pid !== undefined) queue.push(job.child.pid);
    for (const pid of shellPids) queue.push(pid);
    for (const pid of job.trackedPids.keys()) queue.push(pid);
    const inspected = new Set<number>();
    let discoveredJobPid = false;
    while (queue.length > 0) {
      const parentPid = queue.pop();
      if (parentPid === undefined || inspected.has(parentPid)) continue;
      inspected.add(parentPid);
      const parentInfo = await api.processInfo(parentPid);
      if (!isActive()) return;
      if (!parentInfo) continue;
      const trackedStart = job.trackedPids.get(parentPid);
      if (trackedStart !== undefined && trackedStart !== parentInfo.start) {
        job.trackedPids.delete(parentPid);
        continue;
      }
      const belongs =
        parentPid === job.child.pid ||
        shellPids.has(parentPid) ||
        descendantPids.has(parentPid) ||
        job.trackedPids.get(parentPid) === parentInfo.start ||
        (parentInfo.uniqueId !== undefined && job.trackedUniqueIds.has(parentInfo.uniqueId));
      if (!belongs) continue;
      if (parentInfo.uniqueId !== undefined) {
        job.trackedUniqueIds.add(parentInfo.uniqueId);
      }
      if (parentInfo.state === 'Z') continue;
      if (job.trackedPids.get(parentPid) !== parentInfo.start) {
        job.trackedPids.set(parentPid, parentInfo.start);
        discoveredJobPid = true;
      }
      const children = await api.listChildPids(parentPid);
      if (!isActive()) return;
      if (!children) continue;
      for (const childPid of children) {
        if (childPid <= 0 || inspected.has(childPid)) continue;
        descendantPids.add(childPid);
        queue.push(childPid);
      }
    }
    if (discoveredJobPid) burstUntil = performance.now() + 200;
    await delay(performance.now() < burstUntil ? 1 : BASH_DESCENDANT_POLL_MS, undefined, {
      ref: false,
    });
  }
}

async function trackJobDescendants(job: TrackedProcessJob, isActive: () => boolean): Promise<void> {
  const darwinApi = await getDarwinProcessApi();
  if (darwinApi) {
    let failed = false;
    try {
      await trackJobDescendantsFast(job, isActive, darwinApi);
    } catch {
      failed = true;
    }
    if (!failed) return;
  }
  while (isActive()) {
    await delay(BASH_DESCENDANT_POLL_MS, undefined, { ref: false });
    if (!isActive()) return;
    const table = await readProcessTable(job);
    if (table) collectJobPids(job, table, new Set());
  }
}

async function stopJob(job: TrackedProcessJob): Promise<void> {
  const deadline = performance.now() + SHUTDOWN_GRACE_MS;
  while (true) {
    const table = await readProcessTable(job);
    const markerPids = table ? await listJobMarkerPids(job.marker) : undefined;
    const pids =
      table && markerPids
        ? collectJobPids(job, table, markerPids)
        : new Set(
            job.child.pid !== undefined &&
              job.child.exitCode === null &&
              job.child.signalCode === null
              ? [job.child.pid]
              : [],
          );
    if (pids.size === 0) return;
    const signal = performance.now() >= deadline ? 'SIGKILL' : 'SIGTERM';
    if (!table || !markerPids) {
      let signalled = false;
      for (const pid of pids) signalled = signalProcess(pid, signal) || signalled;
      if (!signalled) return;
    } else {
      for (const pid of pids) signalProcess(pid, signal);
    }
    await delay(JOB_POLL_MS);
  }
}

type SubagentResult = AgentToolResult<SubagentDetails> & { isError?: boolean };

const makeDetails =
  (mode: SubagentDetails['mode'], totalSteps?: number) =>
  (results: SingleResult[]): SubagentDetails => ({ mode, results, totalSteps });

interface RunContext {
  defaultCwd: string;
  parent: ParentSettings;
  projectTrusted: boolean;
  modelRegistry: ExtensionContext['modelRegistry'] | undefined;
  signal: AbortSignal | undefined;
  onUpdate: OnUpdateCallback | undefined;
  limit: (output: string) => string;
  limitPrevious: (output: string) => string;
  trackJob: (job: TrackedProcessJob) => () => void;
}

async function runChain(
  chain: SubagentItem[],
  {
    defaultCwd,
    parent,
    projectTrusted,
    modelRegistry,
    signal,
    onUpdate,
    limit,
    limitPrevious,
    trackJob,
  }: RunContext,
): Promise<SubagentResult> {
  if (chain.length > MAX_CHAIN_STEPS)
    return {
      content: [
        {
          type: 'text',
          text: `Too many chain steps (${chain.length}). Max is ${MAX_CHAIN_STEPS}.`,
        },
      ],
      details: makeDetails('chain')([]),
      isError: true,
    };

  const results: SingleResult[] = [];
  let previousOutput = '';
  const chainDetails = makeDetails('chain', chain.length);

  for (let i = 0; i < chain.length; i++) {
    const step = chain[i]!;
    const taskWithContext = step.task.replace(/\{previous\}/g, () => previousOutput);

    const chainUpdate: OnUpdateCallback | undefined = onUpdate
      ? (partial) => {
          const currentResult = partial.details?.results[0];
          if (currentResult) {
            const allResults = [...results, currentResult];
            onUpdate({
              content: partial.content,
              details: chainDetails(allResults),
            });
          }
        }
      : undefined;

    const result = await runSingleAgent({
      defaultCwd,
      parent,
      projectTrusted,
      override: step,
      modelRegistry,
      label: `step ${i + 1}`,
      task: taskWithContext,
      cwd: step.cwd,
      step: i + 1,
      signal,
      onUpdate: chainUpdate,
      makeDetails: chainDetails,
      trackJob,
    });
    results.push(result);

    if (isFailedResult(result)) {
      return {
        content: [
          {
            type: 'text',
            text: `Chain stopped at step ${i + 1}: ${limit(getResultOutput(result))}`,
          },
        ],
        details: chainDetails(results),
        isError: true,
      };
    }
    previousOutput = limitPrevious(getFinalOutput(result.messages));
  }
  return {
    content: [{ type: 'text', text: previousOutput || '(no output)' }],
    details: chainDetails(results),
  };
}

async function runParallel(
  tasks: SubagentItem[],
  {
    defaultCwd,
    parent,
    projectTrusted,
    modelRegistry,
    signal,
    onUpdate,
    limit,
    trackJob,
  }: RunContext,
): Promise<SubagentResult> {
  if (tasks.length > MAX_PARALLEL_TASKS)
    return {
      content: [
        {
          type: 'text',
          text: `Too many parallel tasks (${tasks.length}). Max is ${MAX_PARALLEL_TASKS}.`,
        },
      ],
      details: makeDetails('parallel')([]),
      isError: true,
    };

  const allResults: SingleResult[] = tasks.map((t, i) => ({
    label: `task ${i + 1}`,
    task: t.task,
    exitCode: QUEUED_EXIT_CODE,
    messages: [],
    stderr: '',
    usage: emptyUsage(),
  }));

  const emitParallelUpdate = () => {
    if (onUpdate) {
      onUpdate({
        content: [{ type: 'text', text: `Parallel: ${parallelProgress(allResults).text}...` }],
        details: makeDetails('parallel')([...allResults]),
      });
    }
  };

  let results: SingleResult[];
  try {
    results = await mapWithConcurrencyLimit(
      tasks,
      MAX_CONCURRENCY,
      signal,
      async (t, index, workerSignal) => {
        try {
          const result = await runSingleAgent({
            defaultCwd,
            parent,
            projectTrusted,
            override: t,
            modelRegistry,
            label: `task ${index + 1}`,
            task: t.task,
            cwd: t.cwd,
            signal: workerSignal,
            onUpdate: (partial) => {
              if (partial.details?.results[0]) {
                allResults[index] = partial.details.results[0];
                emitParallelUpdate();
              }
            },
            updateOnSpawn: true,
            makeDetails: makeDetails('parallel'),
            trackJob,
          });
          allResults[index] = result;
          emitParallelUpdate();
          if (isFailedResult(result)) throw new ParallelWorkerFailure(result);
          return result;
        } catch (error) {
          if (error instanceof ParallelWorkerFailure) throw error;
          if (workerSignal.reason instanceof ParallelWorkerFailure) {
            const aborted: SingleResult = {
              ...allResults[index]!,
              exitCode: 1,
              stopReason: 'aborted',
            };
            allResults[index] = aborted;
            emitParallelUpdate();
            return aborted;
          }
          throw error;
        }
      },
    );
  } catch (error) {
    if (!(error instanceof ParallelWorkerFailure)) throw error;
    results = allResults.map((result) =>
      result.exitCode === QUEUED_EXIT_CODE
        ? { ...result, exitCode: 1, stopReason: 'aborted' }
        : result,
    );
  }

  const successCount = results.filter((r) => !isFailedResult(r)).length;
  const summaries = results.map((r) => {
    const output = limit(getResultOutput(r));
    const status = isFailedResult(r)
      ? `failed${r.stopReason && r.stopReason !== 'stop' ? ` (${r.stopReason})` : ''}`
      : 'completed';
    return `### [${r.label}] ${status}\n\n${output}`;
  });
  return {
    content: [
      {
        type: 'text',
        text: `Parallel: ${successCount}/${results.length} succeeded\n\n${summaries.join('\n\n---\n\n')}`,
      },
    ],
    details: makeDetails('parallel')(results),
    ...(results.length > 0 && successCount === 0 ? { isError: true } : {}),
  };
}

async function runSingle(
  task: string,
  cwd: string | undefined,
  {
    defaultCwd,
    parent,
    projectTrusted,
    modelRegistry,
    signal,
    onUpdate,
    limit,
    trackJob,
  }: RunContext,
): Promise<SubagentResult> {
  const result = await runSingleAgent({
    defaultCwd,
    parent,
    projectTrusted,
    modelRegistry,
    label: 'subagent',
    task,
    cwd,
    signal,
    onUpdate,
    makeDetails: makeDetails('single'),
    trackJob,
  });
  if (isFailedResult(result)) {
    const reason = result.stopReason && result.stopReason !== 'stop' ? result.stopReason : 'failed';
    return {
      content: [{ type: 'text', text: `Agent ${reason}: ${limit(getResultOutput(result))}` }],
      details: makeDetails('single')([result]),
      isError: true,
    };
  }
  return {
    content: [{ type: 'text', text: limit(getFinalOutput(result.messages)) || '(no output)' }],
    details: makeDetails('single')([result]),
  };
}

async function runSubagent(
  params: Static<typeof SubagentParams>,
  signal: AbortSignal | undefined,
  onUpdate: OnUpdateCallback | undefined,
  ctx: ExtensionContext,
  nesting: {
    depth: number;
    maxDepth: number;
    tools: string[];
    activeTools: string[];
    excludeTools: string[];
    extensionArgs: string[];
  },
  trackJob: (job: TrackedProcessJob) => () => void,
  background = false,
): Promise<SubagentResult> {
  const maxOutputBytes = params.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const baseParent: ParentSettings = {
    ...nesting,
    provider: ctx.model?.provider,
    model: ctx.model?.id,
    contextWindow: ctx.model?.contextWindow,
    reasoning: ctx.model?.reasoning,
    thinkingLevel: ctx.thinkingLevel,
  };
  const run: RunContext = {
    defaultCwd: ctx.cwd,
    parent: applyOverride(baseParent, params, ctx.modelRegistry),
    projectTrusted: ctx.isProjectTrusted(),
    modelRegistry: ctx.modelRegistry,
    signal,
    onUpdate,
    limit: (output) => truncateOutput(output, maxOutputBytes, background ? 'discarded' : 'details'),
    limitPrevious: (output) =>
      truncateOutput(output, maxOutputBytes, background ? 'discarded' : 'neutral'),
    trackJob,
  };

  const { chain = [], tasks = [], task } = params;
  if (chain.length > 0 && tasks.length === 0 && !task) return runChain(chain, run);
  if (tasks.length > 0 && chain.length === 0 && !task) return runParallel(tasks, run);
  if (task && chain.length === 0 && tasks.length === 0) return runSingle(task, params.cwd, run);
  return {
    content: [{ type: 'text', text: 'Invalid parameters. Provide exactly one mode.' }],
    details: makeDetails('single')([]),
    isError: true,
  };
}

const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

const ListModelsParams = Type.Object({
  provider: Type.String({ description: 'Provider whose models to list' }),
});

const SearchModelsParams = Type.Object({
  keywords: Type.String({ description: 'Keywords to match against provider and model id' }),
});

function currentSettingsSummary(ctx: ExtensionContext): string[] {
  return [
    `Current provider: ${ctx.model?.provider ?? '(none)'}`,
    `Current model: ${ctx.model?.id ?? '(none)'}`,
    `Current thinking level: ${ctx.thinkingLevel ?? '(none)'}`,
    `Thinking levels: ${THINKING_LEVELS.join(', ')}`,
  ];
}

function formatModelsByProvider(
  models: ReturnType<ExtensionContext['modelRegistry']['getAvailable']>,
): string {
  const byProvider = new Map<string, string[]>();
  for (const model of models) {
    const lines = byProvider.get(model.provider) ?? [];
    lines.push(`  ${model.id}: ${getSupportedThinkingLevels(model).join(', ')}`);
    byProvider.set(model.provider, lines);
  }
  return [...byProvider.keys()]
    .sort()
    .flatMap((provider) => ['', `Provider: ${provider}`, ...byProvider.get(provider)!.sort()])
    .join('\n');
}

function listProviders(ctx: ExtensionContext): string {
  const providers = [
    ...new Set(ctx.modelRegistry.getAvailable().map((model) => model.provider)),
  ].sort();
  return providers.length > 0 ? providers.join('\n') : 'No providers with available models.';
}

function listModels(params: Static<typeof ListModelsParams>, ctx: ExtensionContext): string {
  const models = ctx.modelRegistry
    .getAvailable()
    .filter((model) => model.provider.toLowerCase() === params.provider.toLowerCase());
  if (models.length === 0) {
    return [
      ...currentSettingsSummary(ctx),
      '',
      `No available models for provider ${params.provider}.`,
    ].join('\n');
  }
  return [...currentSettingsSummary(ctx), formatModelsByProvider(models)].join('\n');
}

function tokenise(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[\s._/-]+/)
    .filter((token) => token.length > 0);
}

function searchModels(params: Static<typeof SearchModelsParams>, ctx: ExtensionContext): string {
  const keywords = tokenise(params.keywords);
  const models = ctx.modelRegistry.getAvailable().filter((model) => {
    const tokens = tokenise(`${model.provider} ${model.id}`);
    return keywords.every((keyword) => {
      const index = tokens.indexOf(keyword);
      if (index === -1) return false;
      tokens.splice(index, 1);
      return true;
    });
  });
  if (models.length === 0) return `No models match "${params.keywords}".`;
  return formatModelsByProvider(models).slice(1);
}

function isValidMaxDepth(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}

export default function (pi: ExtensionAPI) {
  void getDarwinProcessApi();
  registerProcessJobTracking(pi);
  const parentOptions = parseArgs(process.argv.slice(2));
  const excludeTools = parentOptions.excludeTools ?? [];
  const extensionArgs: string[] = [];
  const allowedTools = parentOptions.tools?.filter((entry) => !/^[+-]/.test(entry)) ?? [];
  const mcpToolEntries =
    allowedTools.length > 0
      ? allowedTools.filter(
          (entry) =>
            entry.startsWith('mcp__') || entry.includes('*') || MCP_RESOURCE_TOOLS.has(entry),
        )
      : ['mcp__*', ...MCP_RESOURCE_TOOLS];
  if (parentOptions.noMcp) extensionArgs.push('--no-mcp');
  if (parentOptions.noExtensions) extensionArgs.push('--no-extensions');
  if (parentOptions.noContextFiles) extensionArgs.push('--no-context-files');
  if (parentOptions.noSkills) extensionArgs.push('--no-skills');
  if (parentOptions.noPromptTemplates) extensionArgs.push('--no-prompt-templates');
  if (parentOptions.noThemes) extensionArgs.push('--no-themes');
  for (const source of parentOptions.extensions ?? []) {
    extensionArgs.push('-e', resolveParentResource(source));
  }
  for (const source of parentOptions.skills ?? []) {
    extensionArgs.push('--skill', resolveParentResource(source));
  }
  const depth = Number(process.env['PI_SUBAGENT_DEPTH']) || 0;
  const inheritedMaxDepthText = process.env['PI_SUBAGENT_MAX_DEPTH'];
  const activeToolsText = process.env[ACTIVE_TOOLS_ENV];
  let inheritedActiveTools: string[] | undefined;
  if (activeToolsText) {
    try {
      const parsed: unknown = JSON.parse(activeToolsText);
      if (Array.isArray(parsed) && parsed.every((name) => typeof name === 'string'))
        inheritedActiveTools = parsed;
    } catch {
      inheritedActiveTools = undefined;
    }
  }
  const inheritedMaxDepth =
    inheritedMaxDepthText && isValidMaxDepth(Number(inheritedMaxDepthText))
      ? Number(inheritedMaxDepthText)
      : undefined;
  const effectiveMaxDepth = inheritedMaxDepth ?? DEFAULT_MAX_DEPTH;

  const getConfiguredMaxDepth = () => {
    const settings = pi.getSettings() as { subagent?: { maxDepth?: unknown } };
    return settings.subagent?.maxDepth;
  };

  const getNesting = () => {
    if (inheritedMaxDepth !== undefined) return { depth, maxDepth: inheritedMaxDepth };
    const maxDepth = getConfiguredMaxDepth();
    return { depth, maxDepth: isValidMaxDepth(maxDepth) ? maxDepth : DEFAULT_MAX_DEPTH };
  };

  pi.on('session_start', (_event, ctx) => {
    if (depth > 0) {
      if (inheritedActiveTools) pi.setActiveTools(inheritedActiveTools);
      return;
    }
    if (!ctx.hasUI) return;
    const maxDepth = getConfiguredMaxDepth();
    if (maxDepth === undefined || isValidMaxDepth(maxDepth)) return;
    ctx.ui.notify(
      `subagent.maxDepth must be a whole number of 0 or more. Using the default of ${DEFAULT_MAX_DEPTH}.`,
      'error',
    );
  });

  if (effectiveMaxDepth > 0 && depth >= effectiveMaxDepth) return;

  const backgroundJobs = new Map<
    number,
    { controller: AbortController; done: Promise<SubagentResult> }
  >();
  const backgroundBashJobs = new Map<number, BackgroundBashJob>();
  const subagentJobs = new Map<number, TrackedProcessJob>();
  let nextJobId = 1;
  const heldSubagentResults: string[] = [];
  let heldResultsTimer: ReturnType<typeof setTimeout> | undefined;

  const deliverSubagentResults = (ctx: ExtensionContext) => {
    clearTimeout(heldResultsTimer);
    while (heldSubagentResults.length > 0 && ctx.isIdle()) {
      pi.sendMessage(
        { customType: 'subagent-result', content: heldSubagentResults.shift()!, display: true },
        { triggerTurn: true, deliverAs: 'followUp' },
      );
    }
    if (heldSubagentResults.length === 0) return;
    heldResultsTimer = setTimeout(() => deliverSubagentResults(ctx), JOB_POLL_MS);
    heldResultsTimer.unref();
  };

  pi.on('agent_settled', (_event, ctx) => deliverSubagentResults(ctx));

  const forgetStoppedJob = async <Job extends TrackedProcessJob>(
    jobs: Map<number, Job>,
    jobId: number,
    job: Job,
  ) => {
    while (jobs.has(jobId)) {
      if ((await hasLiveJobDescendants(job)) !== true) {
        jobs.delete(jobId);
        removeJobShellRecord(job.shellRecord);
        return;
      }
      await delay(EXITED_BASH_JOB_POLL_MS, undefined, { ref: false });
    }
  };

  const trackSubagentJob = (job: TrackedProcessJob) => {
    const jobId = nextJobId++;
    subagentJobs.set(jobId, job);
    void trackJobDescendants(job, () => subagentJobs.has(jobId));
    return () => {
      void forgetStoppedJob(subagentJobs, jobId, job);
    };
  };

  const updateStatus = (ctx: ExtensionContext) => {
    if (!ctx.hasUI) return;
    const count = backgroundJobs.size;
    const text = count > 0 ? `${count} subagent${count > 1 ? 's' : ''}` : undefined;
    ctx.ui.setStatus(
      'subagent',
      text !== undefined && ctx.mode === 'tui' ? ctx.ui.theme.fg('dim', text) : text,
    );
  };

  pi.on('session_shutdown', async () => {
    const jobs = [...backgroundJobs.values()];
    backgroundJobs.clear();
    heldSubagentResults.length = 0;
    clearTimeout(heldResultsTimer);
    for (const job of jobs) job.controller.abort();
    const bashJobs = [...backgroundBashJobs.values()];
    backgroundBashJobs.clear();
    const trackedSubagentJobs = [...subagentJobs.values()];
    subagentJobs.clear();
    const stoppedSubagentJobs = depth === 0 ? trackedSubagentJobs : [];
    await Promise.allSettled([
      ...jobs.map((job) => job.done),
      ...bashJobs.flatMap((job) => [stopJob(job), job.exited]),
      ...stoppedSubagentJobs.map((job) => stopJob(job)),
    ]);
    for (const job of [...bashJobs, ...trackedSubagentJobs]) removeJobShellRecord(job.shellRecord);
  });

  pi.registerTool({
    name: 'list_providers',
    label: 'List providers',
    description: 'List providers that have at least one available model for subagents.',
    parameters: Type.Object({}),

    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      return {
        content: [{ type: 'text', text: listProviders(ctx) }],
        details: undefined,
      };
    },
  });

  pi.registerTool({
    name: 'list_models',
    label: 'List models',
    description:
      'List a provider’s available models and their supported thinking levels, with the current provider, model and thinking level.',
    parameters: ListModelsParams,

    async execute(_toolCallId, params: Static<typeof ListModelsParams>, _signal, _onUpdate, ctx) {
      return {
        content: [{ type: 'text', text: listModels(params, ctx) }],
        details: undefined,
      };
    },
  });

  pi.registerTool({
    name: 'search_models',
    label: 'Search models',
    description:
      'Search available subagent models by provider and model id keywords and list matches with supported thinking levels.',
    parameters: SearchModelsParams,

    async execute(_toolCallId, params: Static<typeof SearchModelsParams>, _signal, _onUpdate, ctx) {
      return {
        content: [{ type: 'text', text: searchModels(params, ctx) }],
        details: undefined,
      };
    },
  });

  if (depth === 0)
    pi.registerTool({
      name: 'background_bash',
      label: 'Background bash',
      description: [
        'Start a long-running Bash command in the background and return at once.',
        'Returns the pid and a log path; standard output and standard error are appended to the log while the command runs and after it exits.',
        'A notice with the exit code, or the terminating signal, is shown when the command finishes, without starting a model turn.',
        'In one-shot modes (pi -p and pi --mode json), the call waits for the command to exit and returns the exit code, or the terminating signal, and the log path directly.',
      ].join(' '),
      parameters: BackgroundBashParams,

      async execute(
        _toolCallId,
        params: Static<typeof BackgroundBashParams>,
        signal,
        _onUpdate,
        ctx,
      ) {
        const waitsForExit = ctx.mode !== 'tui' && ctx.mode !== 'rpc';
        const settings = pi.getSettings();
        let shellConfig: ReturnType<typeof getShellConfig>;
        try {
          shellConfig = getShellConfig(
            settings.shellPath ? normalizeShellPath(settings.shellPath) : settings.shellPath,
          );
        } catch (error) {
          return {
            content: [
              {
                type: 'text',
                text: `Failed to start the background command: ${error instanceof Error ? error.message : String(error)}`,
              },
            ],
            details: undefined,
            isError: true,
          };
        }
        await getDarwinProcessApi();
        const jobId = nextJobId++;
        const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-background-bash-'));
        const logPath = path.join(logDir, 'output.log');
        const logFd = fs.openSync(logPath, 'a');
        let logClosed = false;
        const closeLog = () => {
          if (logClosed) return;
          logClosed = true;
          fs.closeSync(logFd);
        };
        const truncationNotice = Buffer.from(BACKGROUND_BASH_TRUNCATION_NOTICE);
        const logWriteLimit = MAX_BACKGROUND_BASH_LOG_BYTES - truncationNotice.length;
        let logBytesWritten = 0;
        let logTruncated = false;
        const writeLogBytes = (bytes: Buffer) => {
          let offset = 0;
          while (offset < bytes.length) {
            offset += fs.writeSync(logFd, bytes, offset, bytes.length - offset);
          }
        };
        const writeLog = (chunk: Buffer) => {
          if (logClosed || logTruncated) return;
          const remaining = logWriteLimit - logBytesWritten;
          const bytesToWrite = Math.min(chunk.length, Math.max(remaining, 0));
          if (bytesToWrite > 0) {
            writeLogBytes(chunk.subarray(0, bytesToWrite));
            logBytesWritten += bytesToWrite;
          }
          if (bytesToWrite < chunk.length) {
            logTruncated = true;
            writeLogBytes(truncationNotice);
          }
        };
        const marker = randomUUID();
        const shellRecord = createJobShellRecord();
        const env = withPiBinDir(createJobEnvironment(marker, shellRecord));
        const recordCommand = recordShellPidCommand(env);
        const signalCommand = forwardShellSignalsCommand();
        const gateCommand = process.platform === 'darwin' ? waitForJobGateCommand(shellRecord) : '';
        const innerCommand = [settings.shellCommandPrefix, params.command]
          .filter(Boolean)
          .join('\n');
        const helperScript = [
          `const { spawn } = require('node:child_process');`,
          `const os = require('node:os');`,
          env['BUN_BE_BUN'] === undefined
            ? `delete process.env.BUN_BE_BUN;`
            : `process.env.BUN_BE_BUN = ${JSON.stringify(env['BUN_BE_BUN'])};`,
          `const child = spawn(process.env.PI_BACKGROUND_BASH_SHELL, [...JSON.parse(process.env.PI_BACKGROUND_BASH_SHELL_ARGS), process.env.PI_BACKGROUND_BASH_COMMAND], { stdio: 'inherit' });`,
          `child.on('error', (error) => { console.error(error.message); process.exit(1); });`,
          `child.on('exit', (code, signal) => {`,
          `  if (signal) process.exit(128 + (os.constants.signals[signal] || 0));`,
          `  process.exit(code ?? 1);`,
          `});`,
        ].join('\n');
        const bunRuntimeFlags = process.versions['bun'] ? '--no-env-file --config=/dev/null ' : '';
        const command =
          process.platform === 'win32'
            ? [
                settings.shellCommandPrefix,
                recordCommand,
                signalCommand,
                gateCommand,
                params.command,
              ]
                .filter(Boolean)
                .join('\n')
            : [
                recordCommand,
                signalCommand,
                gateCommand,
                `BUN_BE_BUN=1 ${shellQuote(process.execPath)} ${bunRuntimeFlags}-e ${shellQuote(helperScript)} &`,
                `wait $!`,
                `exit_status=$?`,
                `trap - TERM HUP INT`,
                `if [ "$exit_status" -gt 128 ]; then exec /bin/sh -c 'kill "-$1" $$; exit "$2"' sh "$((exit_status - 128))" "$exit_status"; fi`,
                `exit "$exit_status"`,
              ]
                .filter(Boolean)
                .join('\n');
        if (process.platform !== 'win32') {
          env['PI_BACKGROUND_BASH_SHELL'] = shellConfig.shell;
          env['PI_BACKGROUND_BASH_SHELL_ARGS'] = JSON.stringify(shellConfig.args);
          env['PI_BACKGROUND_BASH_COMMAND'] = innerCommand;
        }
        const transport = shellConfig.commandTransport ?? 'argv';
        const spawnArgs = transport === 'argv' ? [...shellConfig.args, command] : shellConfig.args;
        const spawnEnv = transport === 'env' ? { ...env, [SHELL_COMMAND_ENV_VAR]: command } : env;
        const child = spawn(shellConfig.shell, spawnArgs, {
          cwd: ctx.cwd,
          env: spawnEnv,
          stdio: [transport === 'stdin' ? 'pipe' : 'ignore', 'pipe', 'pipe'],
          detached: true,
        });
        if (transport === 'stdin') {
          child.stdin?.on('error', () => {});
          child.stdin?.end(command);
        }
        let childExited = false;
        let openOutputStreams = 0;
        let resolveOutputStreams = () => {};
        const outputStreamsClosed = new Promise<void>((resolve) => {
          resolveOutputStreams = resolve;
        });
        const maybeCloseLog = () => {
          if (childExited && openOutputStreams === 0) closeLog();
        };
        const trackOutput = (stream: Readable | null) => {
          if (!stream) return;
          openOutputStreams++;
          stream.on('data', writeLog);
          stream.once('close', () => {
            openOutputStreams--;
            if (openOutputStreams === 0) resolveOutputStreams();
            maybeCloseLog();
          });
        };
        trackOutput(child.stdout);
        trackOutput(child.stderr);
        if (openOutputStreams === 0) resolveOutputStreams();
        let launched = false;
        let launchError: Error | undefined;
        let resolveLaunched!: (ok: boolean) => void;
        const launch = new Promise<boolean>((resolve) => {
          resolveLaunched = resolve;
        });
        let resolveExited!: () => void;
        const exited = new Promise<void>((resolve) => {
          resolveExited = resolve;
        });
        let resolveFinished!: (summary: string) => void;
        const finished = new Promise<string>((resolve) => {
          resolveFinished = resolve;
        });
        const job = {
          child,
          exited,
          marker,
          trackedPids: new Map<number, string>(),
          trackedUniqueIds: new Set<bigint>(),
          shellRecord,
        };
        backgroundBashJobs.set(jobId, job);
        void trackJobDescendants(job, () => backgroundBashJobs.has(jobId));
        child.once('spawn', () => {
          launched = true;
          resolveLaunched(true);
        });
        child.once('error', (error: Error) => {
          launchError = error;
          resolveLaunched(false);
          resolveExited();
        });
        child.once('exit', (code: number | null, exitSignal: NodeJS.Signals | null) => {
          childExited = true;
          maybeCloseLog();
          resolveExited();
          if (!launched) return;
          const summary = `Background command job ${jobId} (pid ${child.pid}) ${
            code !== null ? `exited with code ${code}` : `was terminated by signal ${exitSignal}`
          }. Output: ${logPath}`;
          const finish = async () => {
            if (exitSignal && backgroundBashJobs.has(jobId)) await stopJob(job);
            const hasLiveDescendants = await hasLiveJobDescendants(job);
            if (hasLiveDescendants === false) {
              await Promise.race([
                outputStreamsClosed,
                delay(BASH_STREAM_CLOSE_GRACE_MS, undefined, { ref: false }),
              ]);
              maybeCloseLog();
            }
            resolveFinished(summary);
            if (!backgroundBashJobs.has(jobId)) return;
            void forgetStoppedJob(backgroundBashJobs, jobId, job);
            if (waitsForExit) return;
            pi.sendMessage(
              { customType: 'background-bash-result', content: summary, display: true },
              { triggerTurn: false, deliverAs: 'followUp' },
            );
          };
          void finish();
        });

        if (process.platform === 'darwin') await releaseJobGate(shellRecord);
        if (!(await launch)) {
          backgroundBashJobs.delete(jobId);
          removeJobShellRecord(shellRecord);
          closeLog();
          fs.rmSync(logDir, { recursive: true, force: true });
          return {
            content: [
              {
                type: 'text',
                text: `Failed to start the background command: ${launchError?.message ?? 'unknown error'}`,
              },
            ],
            details: undefined,
            isError: true,
          };
        }

        if (waitsForExit) {
          const stop = () => void stopJob(job);
          if (signal?.aborted) stop();
          else signal?.addEventListener('abort', stop, { once: true });
          const summary = await finished;
          signal?.removeEventListener('abort', stop);
          return { content: [{ type: 'text', text: summary }], details: undefined };
        }

        return {
          content: [
            {
              type: 'text',
              text: `Started background command job ${jobId} (pid ${child.pid}). Output is logged at ${logPath}.`,
            },
          ],
          details: undefined,
        };
      },
    });

  pi.registerTool({
    name: 'subagent',
    label: 'Subagent',
    description: [
      'Delegate tasks to subagents with isolated context.',
      'Modes: single (task), parallel (tasks array), chain (sequential with {previous} placeholder).',
      'Subagents inherit the parent provider, model and thinking level; override them per call or per task.',
      'Call list_providers, list_models and search_models to find available providers, models and thinking levels.',
      'Set background to true to return at once and receive the result later as a follow-up message, except in one-shot modes (pi -p and pi --mode json), where the call waits and returns the result directly.',
    ].join(' '),
    parameters: depth > 0 ? Type.Omit(SubagentParams, ['background']) : SubagentParams,

    async execute(_toolCallId, params: Static<typeof SubagentParams>, signal, onUpdate, ctx) {
      const overrideError = validateSubagentOverrides(params);
      if (overrideError)
        return {
          content: [{ type: 'text', text: overrideError }],
          details: { mode: 'single', results: [] },
          isError: true,
        };
      const activeTools = pi.getActiveTools();
      const allTools = pi.getAllTools();
      const reachableTools = allTools
        .filter(
          (tool) =>
            activeTools.includes(tool.name) ||
            tool.exposure === 'codemode' ||
            tool.exposure === 'deferred',
        )
        .map((tool) => tool.name)
        .filter((name) => !name.startsWith('mcp__'));
      const tools = [...new Set([...reachableTools, ...mcpToolEntries])];
      const nesting = { ...getNesting(), tools, activeTools, excludeTools, extensionArgs };
      const canRunInBackground = depth === 0 && (ctx.mode === 'tui' || ctx.mode === 'rpc');
      if (!canRunInBackground || !params.background)
        return runSubagent(params, signal, onUpdate, ctx, nesting, trackSubagentJob);

      if (backgroundJobs.size >= MAX_BACKGROUND_JOBS)
        return {
          content: [
            {
              type: 'text',
              text: `${MAX_BACKGROUND_JOBS} background subagent jobs are already running. Wait for one to finish.`,
            },
          ],
          details: { mode: 'single', results: [] },
          isError: true,
        };

      const jobId = nextJobId++;
      const controller = new AbortController();
      const done = runSubagent(
        params,
        controller.signal,
        undefined,
        ctx,
        nesting,
        trackSubagentJob,
        true,
      );
      backgroundJobs.set(jobId, { controller, done });
      updateStatus(ctx);
      const sendSubagentResult = (content: string) => {
        heldSubagentResults.push(content);
        deliverSubagentResults(ctx);
      };
      done.then(
        (result) => {
          if (!backgroundJobs.delete(jobId)) return;
          updateStatus(ctx);
          const output = result.content[0]?.type === 'text' ? result.content[0].text : '';
          sendSubagentResult(
            `Background subagent job ${jobId} ${result.isError ? 'failed' : 'finished'}:\n\n${output}`,
          );
        },
        (error: unknown) => {
          if (!backgroundJobs.delete(jobId)) return;
          updateStatus(ctx);
          sendSubagentResult(
            `Background subagent job ${jobId} failed:\n\n${error instanceof Error ? error.message : String(error)}`,
          );
        },
      );

      return {
        content: [
          {
            type: 'text',
            text: `Started background subagent job ${jobId}. Its result will arrive as a follow-up message.`,
          },
        ],
        details: { mode: 'single', results: [] },
      };
    },

    renderCall(args, theme) {
      const container = new Container();
      const addLine = (line: string) => container.addChild(new TruncatedText(line, 0, 0));
      const addPreview = (prefix: string, task: string) => {
        const prefixWidth = visibleWidth(prefix);
        const preview = task.replace(/\s+/g, ' ').trim();
        container.addChild({
          invalidate() {},
          render(width) {
            if (width <= prefixWidth) {
              return [stripVTControlCharacters(truncateToWidth(prefix, width))];
            }
            const text = stripVTControlCharacters(truncateToWidth(preview, width - prefixWidth));
            return [prefix + theme.fg('dim', text)];
          },
        });
      };
      if (args.chain && args.chain.length > 0) {
        addLine(
          theme.fg('toolTitle', theme.bold('subagent ')) +
            theme.fg('accent', `chain (${args.chain.length} steps)`),
        );
        for (let i = 0; i < Math.min(args.chain.length, 3); i++) {
          const step = args.chain[i]!;
          addPreview(
            `  ${theme.fg('muted', `${i + 1}.`)} `,
            step.task.replace(/\{previous\}/g, ''),
          );
        }
        if (args.chain.length > 3)
          addLine(`  ${theme.fg('muted', `... +${args.chain.length - 3} more`)}`);
      } else if (args.tasks && args.tasks.length > 0) {
        addLine(
          theme.fg('toolTitle', theme.bold('subagent ')) +
            theme.fg('accent', `parallel (${args.tasks.length} tasks)`),
        );
        for (const t of args.tasks.slice(0, 3)) {
          addPreview('  ', t.task);
        }
        if (args.tasks.length > 3)
          addLine(`  ${theme.fg('muted', `... +${args.tasks.length - 3} more`)}`);
      } else {
        addLine(theme.fg('toolTitle', theme.bold('subagent')));
        addPreview('  ', args.task || '...');
      }
      return container;
    },

    renderResult(result, { expanded }, theme) {
      const details = result.details as SubagentDetails | undefined;
      if (!details || details.results.length === 0) {
        const text = result.content[0];
        return new Text(text?.type === 'text' ? text.text : '(no output)', 0, 0);
      }

      const mdTheme = getMarkdownTheme();

      const resultStatus = (r: SingleResult) => {
        if (r.exitCode === QUEUED_EXIT_CODE) return 'queued';
        if (r.exitCode === RUNNING_EXIT_CODE) return 'running';
        return isFailedResult(r) ? 'failed' : 'done';
      };

      const groupStatus = (results: SingleResult[]) => {
        if (results.some((r) => r.exitCode === RUNNING_EXIT_CODE)) return 'running';
        return results.some(isFailedResult) ? 'failed' : 'done';
      };

      const withUsage = (text: string, usageStr: string) =>
        usageStr ? text + theme.fg('dim', ` • ${usageStr}`) : text;

      const collapsedLine = (r: SingleResult, label: string) => {
        const status = resultStatus(r);
        let text = `${status} ${label}`;
        if (status === 'failed') {
          if (r.stopReason) text += ` ${theme.fg('error', `[${r.stopReason}]`)}`;
          const error = getFailureDiagnostic(r).split('\n')[0];
          if (error) text += ` ${theme.fg('error', error)}`;
          return text;
        }
        return withUsage(
          text,
          formatUsageStats(r.usage, r.model, r.contextWindow, r.thinkingLevel),
        );
      };

      const parallelRow = (text: string) => ({
        invalidate() {},
        render(width: number) {
          const line = text.split('\n', 1)[0] ?? '';
          const availableWidth = Math.max(1, width);
          const rendered = truncateToWidth(line, availableWidth, '...', true);
          if (visibleWidth(line) <= availableWidth) return [rendered];
          const marker = '.'.repeat(Math.min(availableWidth, 3));
          const resetMarker = `\x1b[0m${marker}\x1b[0m`;
          const markerIndex = rendered.lastIndexOf(resetMarker);
          if (markerIndex === -1) return [rendered];
          return [
            `${rendered.slice(0, markerIndex)}\x1b[22;39m${marker}${rendered.slice(markerIndex + resetMarker.length)}`,
          ];
        },
      });

      const collapsedList = (header: string, results: SingleResult[]) => {
        const row =
          details.mode === 'parallel'
            ? parallelRow
            : (text: string) => new TruncatedText(text, 0, 0);
        const container = new Container();
        container.addChild(row(header));
        for (const r of results)
          container.addChild(row(`  ${collapsedLine(r, theme.fg('accent', r.label))}`));
        return container;
      };

      const aggregateUsage = (results: SingleResult[]) => {
        const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0 };
        for (const r of results) {
          total.input += r.usage.input;
          total.output += r.usage.output;
          total.cacheRead += r.usage.cacheRead;
          total.cacheWrite += r.usage.cacheWrite;
          total.turns += r.usage.turns;
        }
        return total;
      };

      const addToolCalls = (container: Container, displayItems: DisplayItem[]) => {
        for (const item of displayItems) {
          if (item.type === 'toolCall')
            container.addChild(
              new Text(
                theme.fg('muted', '→ ') +
                  formatToolCall(item.name, item.args, theme.fg.bind(theme)),
                0,
                0,
              ),
            );
        }
      };

      const addFailureDiagnostic = (container: Container, r: SingleResult) => {
        if (resultStatus(r) !== 'failed') return;
        const diagnostic = getFailureDiagnostic(r);
        if (diagnostic)
          container.addChild(new Text(theme.fg('error', `Error: ${diagnostic}`), 0, 0));
      };

      const expandedList = (
        header: string,
        results: SingleResult[],
        heading: (r: SingleResult) => string,
      ) => {
        const container = new Container();
        container.addChild(new Text(header, 0, 0));

        for (const r of results) {
          const finalOutput = getFinalOutput(r.messages);
          container.addChild(new Spacer(1));
          container.addChild(new Text(`${heading(r)} ${resultStatus(r)}`, 0, 0));
          addFailureDiagnostic(container, r);
          container.addChild(new Text(theme.fg('muted', 'Task: ') + theme.fg('dim', r.task), 0, 0));
          addToolCalls(container, getDisplayItems(r.messages));
          if (finalOutput) {
            container.addChild(new Spacer(1));
            container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
          }
          const usageStr = formatUsageStats(r.usage, r.model, r.contextWindow, r.thinkingLevel);
          if (usageStr) container.addChild(new Text(theme.fg('dim', usageStr), 0, 0));
        }

        const usageStr = formatUsageStats(aggregateUsage(results));
        if (usageStr) {
          container.addChild(new Spacer(1));
          container.addChild(new Text(theme.fg('dim', `Total: ${usageStr}`), 0, 0));
        }
        return container;
      };

      const [r] = details.results;
      if (details.mode === 'single' && r && details.results.length === 1) {
        const statusText = resultStatus(r);
        const isError = statusText === 'failed';
        const displayItems = getDisplayItems(r.messages);
        const finalOutput = getFinalOutput(r.messages);

        if (expanded) {
          const container = new Container();
          let header = `${statusText} ${theme.fg('toolTitle', theme.bold(r.label))}`;
          if (isError && r.stopReason) header += ` ${theme.fg('error', `[${r.stopReason}]`)}`;
          container.addChild(new Text(header, 0, 0));
          addFailureDiagnostic(container, r);
          container.addChild(new Spacer(1));
          container.addChild(new Text(theme.fg('muted', '─── Task ───'), 0, 0));
          container.addChild(new Text(theme.fg('dim', r.task), 0, 0));
          container.addChild(new Spacer(1));
          container.addChild(new Text(theme.fg('muted', '─── Output ───'), 0, 0));
          if (displayItems.length === 0 && !finalOutput) {
            container.addChild(new Text(theme.fg('muted', '(no output)'), 0, 0));
          } else {
            addToolCalls(container, displayItems);
            if (finalOutput) {
              container.addChild(new Spacer(1));
              container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
            }
          }
          const usageStr = formatUsageStats(r.usage, r.model, r.contextWindow, r.thinkingLevel);
          if (usageStr) {
            container.addChild(new Spacer(1));
            container.addChild(new Text(theme.fg('dim', usageStr), 0, 0));
          }
          return container;
        }

        return new TruncatedText(
          collapsedLine(r, theme.fg('toolTitle', theme.bold(r.label))),
          0,
          0,
        );
      }

      if (details.mode === 'chain') {
        const successCount = details.results.filter((r) => !isFailedResult(r)).length;
        const statusText = groupStatus(details.results);

        const header =
          statusText +
          ' ' +
          theme.fg('toolTitle', theme.bold('chain ')) +
          theme.fg(
            'accent',
            `${successCount}/${details.totalSteps ?? details.results.length} steps`,
          );

        if (expanded)
          return expandedList(header, details.results, (r) =>
            theme.fg('muted', `─── Step ${r.step}`),
          );
        const totalUsage = formatUsageStats(aggregateUsage(details.results));
        return collapsedList(
          withUsage(header, totalUsage && `Total: ${totalUsage}`),
          details.results,
        );
      }

      if (details.mode === 'parallel') {
        const progress = parallelProgress(details.results);
        const isRunning = progress.pending > 0;
        const statusText = isRunning ? 'running' : groupStatus(details.results);
        const status = isRunning
          ? progress.text
          : `${details.results.filter((r) => !isFailedResult(r)).length}/${details.results.length} tasks`;

        const header = `${statusText} ${theme.fg('toolTitle', theme.bold('parallel '))}${theme.fg('accent', status)}`;

        if (expanded && !isRunning)
          return expandedList(
            header,
            details.results,
            (r) => theme.fg('muted', '─── ') + theme.fg('accent', r.label),
          );
        const totalUsage = isRunning ? '' : formatUsageStats(aggregateUsage(details.results));
        return collapsedList(
          withUsage(header, totalUsage && `Total: ${totalUsage}`),
          details.results,
        );
      }

      const text = result.content[0];
      return new Text(text?.type === 'text' ? text.text : '(no output)', 0, 0);
    },
  });
}
