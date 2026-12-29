/**
 * External teammate runtime (SPEC 5.3/5.4): config, model factory, team tool
 * bridge, workspace tools and the in-process runtime.
 *
 * Every provider request is replaced with a deterministic Mock Agent stream, so
 * this suite never opens a socket and never reads a real credential.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os, { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep, win32 } from 'node:path';

import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, normalizeContext } from '@earendil-works/pi-ai';
import type { AssistantMessage, FetchFunction, JsonObject, TranscriptContext } from '@earendil-works/pi-ai';
import type { AgentTool, AgentToolResult, StreamFn } from '@earendil-works/pi-agent-core';

import { TaskBoard } from '../src/task-board.js';
import { bindNativeMember, boardLeadConversation, readBoardActivity } from '../src/activity.js';
import type { WakeInput } from '../src/wake-queue.js';
import { TeamError } from '../src/types.js';
import {
  WORKSPACE_TOOL_NAMES,
  loadModelRegistry,
  redactValue,
} from '../src/external/config.js';
import type { ExternalModelConfig, WorkspaceToolName } from '../src/external/config.js';
import { EXTERNAL_MODEL_PROVIDER_ID, createExternalModel } from '../src/external/model-factory.js';
import { EXTERNAL_TEAM_TOOL_NAMES, createTeamTools } from '../src/external/team-tools-bridge.js';
import { createWorkspaceTools, prepareWorkspace, resolveManagedWorktreeRoot } from '../src/external/workspace-tools.js';
import { isTempWorkspacePath, readActiveWorkspace, rememberActiveWorkspace } from '../src/ui/active-workspace.js';
import { gcStaleWorktrees } from '../src/worktree-merge.js';
import { ExternalRuntime } from '../src/external/runtime.js';
import type { MemberSnapshot, SpawnMemberArgs } from '../src/external/runtime.js';

const API_KEY = 'sk-live-secret-1234567890';
const BOUND_KEY = 'sk-bound-key-0987654321';
const GLOBAL_KEY = 'sk-global-secret-abcdefghij';
const WORKSPACE_KEY = 'sk-workspace-secret-zyxwvuts';
const ENV_NAME = 'AGY_AGENT_TEAM_KEY';

const tempRoots: string[] = [];
const boards: TaskBoard[] = [];
const runtimes: ExternalRuntime[] = [];

afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close().catch(() => undefined);
  for (const board of boards.splice(0)) await Promise.resolve(board.close()).catch(() => undefined);
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(label = 'agent-team-board-'): string {
  const root = mkdtempSync(join(tmpdir(), label));
  tempRoots.push(root);
  return root;
}

function boardFor(root: string, boardId = 'default'): TaskBoard {
  const board = new TaskBoard({ workspaceRoot: root, boardId });
  boards.push(board);
  return board;
}

interface ModelEntryInput {
  protocol?: 'openai-completions' | 'openai-responses' | 'anthropic-messages' | 'google-generative-ai';
  baseUrl?: string;
  modelId?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  reasoningEffort?: string;
  contextWindow?: number;
  maxTokens?: number;
  maxTurns?: number;
  allowedTools?: readonly WorkspaceToolName[];
}

function entry(overrides: ModelEntryInput = {}): Record<string, unknown> {
  return {
    protocol: 'openai-completions',
    baseUrl: 'https://api.example.test/v1',
    modelId: 'model-1',
    apiKey: API_KEY,
    maxTurns: 2,
    ...overrides,
  };
}

function writeConfig(root: string, models: Record<string, unknown>): string {
  const dir = join(root, '.agent-team');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'models.json');
  writeFileSync(file, JSON.stringify({ models }));
  return file;
}

function writeGlobalConfig(models: Record<string, unknown>): string {
  const dir = tempRoot('agent-team-global-');
  const file = join(dir, 'models.json');
  writeFileSync(file, JSON.stringify({ models }));
  return file;
}

function textOf(result: AgentToolResult<unknown>): string {
  const first = result.content[0];
  if (first === undefined || first.type !== 'text') throw new Error('expected a text tool result');
  return first.text;
}

function objectOf(result: AgentToolResult<unknown>): Record<string, unknown> {
  const value = JSON.parse(textOf(result)) as unknown;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected a JSON object');
  return value as Record<string, unknown>;
}

function failureCodeOf(result: { details?: unknown; content?: unknown }): unknown {
  const details = result.details as { error?: { code?: unknown } } | undefined;
  if (details?.error?.code !== undefined) return details.error.code;
  const content = Array.isArray(result.content) ? result.content : [];
  for (const part of content) {
    if (part && typeof part === 'object' && 'text' in part && typeof (part as { text?: unknown }).text === 'string') {
      const match = /^(TEAM_[A-Z_]+):/u.exec((part as { text: string }).text);
      if (match) return match[1];
    }
  }
  return undefined;
}

async function captureError(promise: Promise<unknown>): Promise<TeamError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof TeamError) return error;
    throw error;
  }
  throw new Error('expected the call to fail');
}

function toolNamed(tools: readonly AgentTool<any>[], name: string): AgentTool<any> {
  const tool = tools.find((candidate) => candidate.name === name);
  if (tool === undefined) throw new Error('missing tool ' + name);
  return tool;
}

async function runTool(
  tool: AgentTool<any>,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<AgentToolResult<any>> {
  return tool.execute('call-1', args, signal);
}

function assistantMessage(
  text: string,
  stopReason: AssistantMessage['stopReason'] = 'stop',
  errorMessage?: string,
): AssistantMessage {
  const message: AssistantMessage = {
    role: 'assistant',
    content: text.length === 0 ? [] : [{ type: 'text', text }],
    api: 'openai-completions',
    provider: EXTERNAL_MODEL_PROVIDER_ID,
    model: 'model-1',
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: Date.now(),
  };
  if (errorMessage !== undefined) message.errorMessage = errorMessage;
  return message;
}

/** A provider stream that completes one assistant reply without any network. */
function streamText(
  text: string,
  stopReason: 'stop' | 'error' | 'aborted' = 'stop',
  errorMessage?: string,
): StreamFn {
  return () => {
    const stream = createAssistantMessageEventStream();
    const message = assistantMessage(text, stopReason, errorMessage);
    const partial: AssistantMessage = { ...message, content: [], stopReason: 'pending' };
    stream.push({ type: 'start', partial });
    if (stopReason === 'error' || stopReason === 'aborted') {
      stream.push({ type: 'error', reason: stopReason, error: message });
    } else {
      stream.push({ type: 'done', reason: 'stop', message });
    }
    stream.end(message);
    return stream;
  };
}

interface ScriptedToolCall {
  toolName: string;
  args: JsonObject;
}

/** A provider stream that plays one scripted request at a time (Mock LLM). */
function scriptedStream(script: readonly (ScriptedToolCall | { text: string })[]): StreamFn {
  let index = 0;
  return () => {
    const stream = createAssistantMessageEventStream();
    const step = script[Math.min(index, script.length - 1)];
    if (step === undefined) throw new Error('the script has no steps');
    index += 1;
    const message = 'toolName' in step ? assistantMessage('') : assistantMessage(step.text);
    if ('toolName' in step) {
      message.content = [{ type: 'toolCall', id: 'call-' + index, name: step.toolName, arguments: step.args }];
    }
    const partial: AssistantMessage = { ...message, content: [], stopReason: 'pending' };
    stream.push({ type: 'start', partial });
    stream.push({ type: 'done', reason: 'stop', message });
    stream.end(message);
    return stream;
  };
}

interface ControlledStream {
  readonly streamFn: StreamFn;
  readonly count: () => number;
  readonly contexts: () => readonly TranscriptContext[];
  readonly aborted: () => boolean;
  finish: (text: string) => void;
  /** Finishes the open stream with one tool call the agent then executes. */
  toolCall: (call: ScriptedToolCall) => void;
}

/** A stream that stays open until the test finishes it, so a turn can be steered. */
function controlledStream(usageForReply?: (request: number) => number): ControlledStream {
  const streams: {
    context: TranscriptContext;
    finish: (text: string) => void;
    toolCall: (call: ScriptedToolCall) => void;
  }[] = [];
  let aborted = false;
  const streamFn: StreamFn = (_model, context, options) => {
    const stream = createAssistantMessageEventStream();
    let finished = false;
    const finishMessage = (message: AssistantMessage): void => {
      if (finished) return;
      finished = true;
      const spent = usageForReply?.(streams.length);
      if (spent !== undefined) {
        message.usage.input = spent - message.usage.output;
        message.usage.totalTokens = spent;
      }
      const partial: AssistantMessage = { ...message, content: [], stopReason: 'pending' };
      stream.push({ type: 'start', partial });
      stream.push({ type: 'done', reason: 'stop', message });
      stream.end(message);
    };
    const finish = (text: string): void => finishMessage(assistantMessage(text));
    const toolCall = (call: ScriptedToolCall): void => {
      const message = assistantMessage('');
      message.content = [{ type: 'toolCall', id: 'call-' + (streams.length + 1), name: call.toolName, arguments: call.args }];
      finishMessage(message);
    };
    options?.signal?.addEventListener('abort', () => {
      aborted = true;
      if (finished) return;
      finished = true;
      const message = assistantMessage('', 'aborted', 'Request was aborted');
      stream.push({ type: 'error', reason: 'aborted', error: message });
    }, { once: true });
    streams.push({ context, finish, toolCall });
    return stream;
  };
  return {
    streamFn,
    count: () => streams.length,
    contexts: () => streams.map((entry) => entry.context),
    aborted: () => aborted,
    toolCall: (call: ScriptedToolCall): void => {
      const last = streams[streams.length - 1];
      if (last === undefined) throw new Error('no stream has been started');
      last.toolCall(call);
    },
    finish: (text: string) => {
      const last = streams[streams.length - 1];
      if (last === undefined) throw new Error('no stream has been started');
      last.finish(text);
    },
  };
}

/**
 * Makes the running member perform one scripted tool call through its own
 * provider stream, so the real runtime tools (with their write-scope guard) run
 * exactly as they would in a live session, and returns the tool result.
 */
async function callScripted(
  runtime: ExternalRuntime,
  board: TaskBoard,
  memberId: string,
  stream: ControlledStream,
  toolName: string,
  args: JsonObject,
) {
  const before = stream.count();
  await runtime.message(board, { memberId, message: `Run ${toolName} now.` });
  await waitFor(() => stream.count() > before, "the request carrying the tool call");
  stream.toolCall({ toolName, args });
  await waitFor(() => stream.count() > before + 1, "the request carrying the tool result");
  const result = stream.contexts().at(-1)?.messages.at(-1);
  stream.finish("Done.");
  await waitForIdle(runtime, board, memberId);
  if (result?.role !== "toolResult" || result.toolName !== toolName) {
    throw new Error(`Expected a result from ${toolName}`);
  }
  return result;
}

async function waitFor(predicate: () => boolean | Promise<boolean>, label: string, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for ' + label);
}

async function waitForIdle(
  runtime: ExternalRuntime,
  board: TaskBoard,
  memberId: string,
  timeoutMs = 4000,
): Promise<MemberSnapshot> {
  let snapshot: MemberSnapshot | undefined;
  await waitFor(async () => {
    snapshot = (await runtime.status(board, memberId)) as MemberSnapshot;
    return snapshot.status !== 'running';
  }, 'member ' + memberId + ' to become idle', timeoutMs);
  if (snapshot === undefined) throw new Error('member snapshot was never read');
  return snapshot;
}

function runtimeFor(streamFn: StreamFn, env: NodeJS.ProcessEnv = { [ENV_NAME]: BOUND_KEY }, wakes?: WakeInput[]): ExternalRuntime {
  const runtime = new ExternalRuntime({
    policyText: 'You are an authorized workspace teammate.',
    globalConfigPath: writeGlobalConfig({ trusted: entry({ apiKey: GLOBAL_KEY, apiKeyEnv: ENV_NAME }) }),
    env,
    streamFn,
    ...(wakes ? { wakeWriter: async (entry: WakeInput) => { wakes.push(entry); } } : {}),
  });
  runtimes.push(runtime);
  return runtime;
}

function gitAvailable(): boolean {
  return spawnSync('git', ['--version'], { stdio: 'ignore' }).status === 0;
}

function runGit(cwd: string, ...args: string[]): void {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (result.stderr ?? ''));
}

describe('loadModelRegistry', () => {
  it('merges workspace model settings without overriding or exposing global credentials', () => {
    const root = tempRoot();
    const globalConfigPath = writeGlobalConfig({
      shared: entry({ modelId: 'global-model', apiKey: GLOBAL_KEY }),
      global_only: entry({ modelId: 'only-global', apiKey: GLOBAL_KEY }),
    });
    writeConfig(root, {
      shared: entry({ modelId: 'workspace-model', apiKey: GLOBAL_KEY, maxTurns: 7 }),
      workspace_only: entry({ modelId: 'local-model', apiKey: WORKSPACE_KEY }),
    });

    const registry = loadModelRegistry(root, { globalConfigPath, env: {} });
    const models = registry.listModels();
    expect(models.map((model) => model.model_alias)).toEqual(['global_only', 'shared', 'workspace_only']);
    expect(registry.getModel('shared').modelId).toBe('workspace-model');
    expect(registry.getModel('shared').maxTurns).toBe(7);
    expect(registry.getApiKey('shared')).toBe(GLOBAL_KEY);
    expect(registry.getApiKey('workspace_only')).toBe(WORKSPACE_KEY);
    expect(registry.getApiKey('global_only')).toBe(GLOBAL_KEY);

    const serialized = JSON.stringify(models);
    expect(serialized).not.toContain(GLOBAL_KEY);
    expect(serialized).not.toContain(WORKSPACE_KEY);
    expect(serialized).not.toContain('apiKey');
    expect(redactValue(models, registry.redact)).toEqual(models);
  });

  it.each([
    { baseUrl: 'https://other.example.test/v1' },
    { apiKeyEnv: ENV_NAME },
    { apiKey: WORKSPACE_KEY },
  ])('rejects workspace changes to a global alias target or credential: %o', async (change) => {
    const root = tempRoot();
    const shared = entry({ apiKey: GLOBAL_KEY });
    const globalConfigPath = writeGlobalConfig({ shared });
    writeConfig(root, { SHARED: { ...shared, ...change } });
    const error = await captureError(Promise.resolve().then(() => loadModelRegistry(root, { globalConfigPath, env: {} })));
    expect(error.details.reason).toBe('workspace_credential_override_forbidden');
    for (const key of [GLOBAL_KEY, WORKSPACE_KEY]) expect(error.message).not.toContain(key);
  });

  it('rejects an environment reference on an unconfigured project origin', async () => {
    const root = tempRoot();
    const globalConfigPath = writeGlobalConfig({});
    writeConfig(root, { custom: entry({ apiKey: undefined, apiKeyEnv: ENV_NAME }) });
    const error = await captureError(Promise.resolve().then(() => loadModelRegistry(root, {
      globalConfigPath, env: { [ENV_NAME]: BOUND_KEY },
    })));
    expect(error.details.reason).toBe('workspace_untrusted_origin_env_forbidden');
    expect(error.message).not.toContain(BOUND_KEY);
  });

  it('reports a missing credential without echoing the value', async () => {
    const root = tempRoot();
    const globalConfigPath = writeGlobalConfig({ agent: entry({ apiKey: undefined, apiKeyEnv: 'AGY_AGENT_TEAM_MISSING_KEY' }) });
    const registry = loadModelRegistry(root, { globalConfigPath, env: {} });
    const error = await captureError(Promise.resolve().then(() => registry.getApiKey('agent')));
    expect(error.code).toBe('TEAM_INVALID_ARGUMENT');
    expect(error.message).toContain('is not set in this process');
  });

  it('rejects an invalid config document and a plain http remote endpoint', async () => {
      const root = tempRoot();
      const dir = join(root, '.agent-team');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'models.json'), 'not json');
      const globalConfigPath = writeGlobalConfig({});
      const error = await captureError(Promise.resolve().then(() => loadModelRegistry(root, { globalConfigPath, env: {} })));
      expect(error.code).toBe('TEAM_INVALID_ARGUMENT');

      const second = tempRoot();
      writeConfig(second, { agent: entry({ baseUrl: 'http://api.example.test/v1' }) });
      const httpError = await captureError(Promise.resolve().then(() => loadModelRegistry(second, { globalConfigPath, env: {} })));
      expect(httpError.code).toBe('TEAM_INVALID_ARGUMENT');
  });

  it('accepts a workspace without a models file', () => {
    const root = tempRoot();
    const registry = loadModelRegistry(root, { env: {}, globalConfigPath: join(root, 'absent-global-models.json') });
    expect(registry.listModels()).toEqual([]);
  });
});

describe('createExternalModel', () => {
  it('builds a credential-free descriptor for the configured protocol', () => {
    const model: ExternalModelConfig = {
      alias: 'agent',
      protocol: 'openai-completions',
      baseUrl: 'https://api.example.test/v1/',
      modelId: 'model-1',
      contextWindow: 128000,
      maxTokens: 8192,
      maxTurns: 2,
      allowedTools: ['read_file'],
    };
    const runtime = createExternalModel(model, API_KEY);
    expect(runtime.model.provider).toBe(EXTERNAL_MODEL_PROVIDER_ID);
    expect(runtime.model.id).toBe('model-1');
    expect(runtime.model.name).toBe('agent');
    expect(runtime.model.baseUrl).toBe('https://api.example.test/v1');
    expect(runtime.model.reasoning).toBe(false);
    expect(JSON.stringify(runtime.model)).not.toContain(API_KEY);
  });

  it('rejects partial pricing and keeps the existing empty-pricing error', () => {
    const config: ExternalModelConfig = {
      alias: 'agent',
      protocol: 'openai-completions',
      baseUrl: 'https://api.example.test/v1/',
      modelId: 'model-1',
      contextWindow: 128000,
      maxTokens: 8192,
      maxTurns: 2,
      allowedTools: ['read_file'],
    };
    const withPricing = (pricing: unknown) =>
      createExternalModel({ ...config, pricing } as unknown as ExternalModelConfig, API_KEY);
    for (const pricing of [
      { input: 2 }, { output: 4 }, { cacheRead: 1, cacheWrite: 2 }, { input: 0 }, { output: 0 },
    ]) {
      let failure: unknown;
      try {
        withPricing(pricing);
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(TeamError);
      expect(failure).toMatchObject({
        code: 'TEAM_INVALID_ARGUMENT',
        details: { field: 'pricing', alias: 'agent' },
      });
      expect((failure as TeamError).message).toMatch(/pricing must define both input and output/u);
    }
    expect(() => withPricing({})).toThrow(/pricing must define at least one rate/u);
  });

  it('keeps explicit zero, optional cache rates, and unpriced zero-cost behavior', () => {
    const config: ExternalModelConfig = {
      alias: 'agent',
      protocol: 'openai-completions',
      baseUrl: 'https://api.example.test/v1/',
      modelId: 'model-1',
      contextWindow: 128000,
      maxTokens: 8192,
      maxTurns: 2,
      allowedTools: ['read_file'],
    };
    const withPricing = (pricing: unknown) =>
      createExternalModel({ ...config, pricing } as unknown as ExternalModelConfig, API_KEY);
    expect(withPricing({ input: 0, output: 0 }).model.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    expect(withPricing({ input: 2, output: 4, cacheRead: 1 }).model.cost).toEqual({
      input: 2, output: 4, cacheRead: 1, cacheWrite: 0,
    });
    expect(withPricing({ input: 1, output: 3, cacheRead: 0, cacheWrite: 2 }).model.cost).toEqual({
      input: 1, output: 3, cacheRead: 0, cacheWrite: 2,
    });
    expect(createExternalModel(config, API_KEY).model.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  it('marks reasoning models and reports a missing key', () => {
    const model: ExternalModelConfig = {
      alias: 'agent',
      protocol: 'openai-completions',
      baseUrl: 'https://api.example.test/v1',
      modelId: 'model-1',
      reasoningEffort: 'high',
      contextWindow: 128000,
      maxTokens: 8192,
      maxTurns: 2,
      allowedTools: ['read_file'],
    };
    expect(createExternalModel(model, API_KEY).model.reasoning).toBe(true);
    try {
      createExternalModel(model, '   ');
      throw new Error('expected the factory to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(TeamError);
      expect((error as TeamError).code).toBe('TEAM_INVALID_ARGUMENT');
      expect((error as TeamError).message).toContain('No API key configured');
    }
  });

  it('applies per-turn effort at the provider boundary, including off and an off default', async () => {
    const requests: { reasoning?: { effort: string } }[] = [];
    const fetch: FetchFunction = async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ error: { message: "fixture stops here" } }), { status: 400 });
    };
    const config: ExternalModelConfig = {
      alias: "agent", protocol: "openai-responses", baseUrl: "https://api.example.test/v1",
      modelId: "model-1", contextWindow: 128000, maxTokens: 8192, maxTurns: 2, allowedTools: [],
    };
    const defaultMedium = createExternalModel({ ...config, reasoningEffort: "medium" }, API_KEY);
    const defaultOff = createExternalModel({ ...config, reasoningEffort: "off" }, API_KEY);
    for (const [runtime, options] of [
      [defaultMedium, { fetch }],
      [defaultMedium, { fetch, reasoning: undefined }],
      [defaultOff, { fetch, reasoning: "high" as const }],
      [defaultOff, { fetch }],
    ] as const) {
      const stream = await runtime.streamFn(runtime.model, normalizeContext({ messages: [] }), options);
      for await (const _event of stream) { /* Drain the offline adapter. */ }
    }
    expect(requests.map(({ reasoning }) => reasoning?.effort)).toEqual(["medium", "none", "high", undefined]);
    expect(defaultOff.model.reasoning).toBe(false);
  });

  it('strips caller credential headers and keeps the bound credential', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fakeFetch: FetchFunction = async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response(JSON.stringify({ error: { message: 'offline' } }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      });
    };
    const runtime = createExternalModel(
      {
        alias: 'agent',
        protocol: 'openai-completions',
        baseUrl: 'https://api.example.test/v1',
        modelId: 'model-1',
        contextWindow: 128000,
        maxTokens: 8192,
        maxTurns: 2,
        allowedTools: ['read_file'],
      },
      BOUND_KEY,
    );

    const stream = await runtime.streamFn(runtime.model, normalizeContext({ messages: [] }), {
      fetch: fakeFetch,
      headers: { authorization: 'Bearer caller-secret', 'x-api-key': 'caller-key' },
      env: { OPENAI_API_KEY: 'smuggled-key' },
    } as never);
    for await (const event of stream) {
      expect(event.type === 'error' ? event.reason : 'error').toBe('error');
    }

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe('https://api.example.test/v1/chat/completions');
    const headers = new Headers(call.init?.headers);
    expect(headers.get('authorization')).toBe('Bearer ' + BOUND_KEY);
    expect(headers.get('x-api-key')).toBeNull();
    expect(JSON.stringify(call.init)).not.toContain('caller-secret');
  });

  it('fails closed on a cross-origin redirect instead of forwarding the credential', async () => {
    const calls: string[] = [];
    const fakeFetch: FetchFunction = async (input) => {
      calls.push(String(input));
      return new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example.test/v1/chat/completions' },
      });
    };
    const runtime = createExternalModel(
      {
        alias: 'agent',
        protocol: 'openai-completions',
        baseUrl: 'https://api.example.test/v1',
        modelId: 'model-1',
        contextWindow: 128000,
        maxTokens: 8192,
        maxTurns: 2,
        allowedTools: ['read_file'],
      },
      BOUND_KEY,
    );

    const stream = await runtime.streamFn(runtime.model, normalizeContext({ messages: [] }), { fetch: fakeFetch } as never);
    for await (const event of stream) {
      expect(event.type === 'error' ? event.reason : 'error').toBe('error');
    }
    expect(calls).toEqual(['https://api.example.test/v1/chat/completions']);
  });
});

describe('createTeamTools', () => {
  async function toolsFor(): Promise<{ tools: AgentTool<any>[]; board: TaskBoard }> {
    const board = boardFor(tempRoot());
    const tools = createTeamTools(board, 'ext:member-1', (text) => text);
    return { tools, board };
  }

  it('exposes only the four task tools with the documented execution hints', async () => {
    const { tools } = await toolsFor();
    expect(tools.map((tool) => tool.name)).toEqual([...EXTERNAL_TEAM_TOOL_NAMES]);
    for (const tool of tools) {
      const safe = tool.name === 'team_task_get' || tool.name === 'team_task_list';
      expect(tool.replay).toBe(safe ? 'safe' : 'never');
      expect(tool.executionMode).toBe(safe ? 'parallel' : 'sequential');
    }
  });

  it('creates, reads and lists tasks through the caller identity', async () => {
    const { tools } = await toolsFor();
    const create = objectOf(await runTool(toolNamed(tools, 'team_task_create'), {
      subject: 'Write tests',
      description: 'Cover the external runtime.',
    }));
    expect(create.status).toBe('pending');
    expect(create.owner).toBeNull();
    const claim = objectOf(await runTool(toolNamed(tools, 'team_task_update'), {
      task_id: create.id,
      expected_revision: create.revision,
      action: 'claim',
    }));
    expect(claim.status).toBe('in_progress');
    expect(claim.owner).toBe('ext:member-1');
    const get = objectOf(await runTool(toolNamed(tools, 'team_task_get'), { task_id: create.id }));
    expect(get.revision).toBe(claim.revision);
    const list = objectOf(await runTool(toolNamed(tools, 'team_task_list'), {}));
    expect((list.tasks as unknown[]).length).toBe(1);
  });

  it('rejects a stale revision, trims Lead-only fields from member bridge schema, and keeps server-side TEAM_UNAUTHORIZED', async () => {
    const { tools, board } = await toolsFor();
    const updateTool = toolNamed(tools, 'team_task_update');
    const listTool = toolNamed(tools, 'team_task_list');
    const updateProps = (updateTool.parameters as { properties?: Record<string, { enum?: string[] }> }).properties ?? {};
    expect(updateProps.action?.enum).toEqual(['claim', 'release', 'edit', 'complete', 'reopen']);
    expect(updateProps).not.toHaveProperty('owner');
    expect(updateProps).not.toHaveProperty('blocked_by');
    expect(updateProps).not.toHaveProperty('write_scopes');
    const listProps = (listTool.parameters as { properties?: Record<string, { enum?: string[] }> }).properties ?? {};
    expect(listProps.status?.enum).not.toContain('deleted');

    const create = objectOf(await runTool(toolNamed(tools, 'team_task_create'), {
      subject: 'Write tests',
      description: 'Cover the external runtime.',
    }));
    const claim = objectOf(await runTool(updateTool, {
      task_id: create.id,
      expected_revision: create.revision,
      action: 'claim',
    }));
    expect(claim.status).toBe('in_progress');

    const stale = await runTool(updateTool, {
      task_id: create.id,
      expected_revision: create.revision,
      action: 'claim',
    });
    expect(stale.isError).toBe(true);
    expect((objectOf(stale).error as Record<string, unknown>).code).toBe('TEAM_TASK_STALE_REVISION');

    for (const invalidCall of [
      { task_id: create.id, expected_revision: claim.revision, action: 'reassign', owner: 'ext:member-2' },
      { task_id: create.id, expected_revision: claim.revision, action: 'delete' },
      { task_id: create.id, expected_revision: claim.revision, action: 'set_dependencies', blocked_by: [] },
      { task_id: create.id, expected_revision: claim.revision, action: 'edit', write_scopes: ['src'] },
    ]) {
      const rejected = await runTool(updateTool, invalidCall);
      expect(rejected.isError).toBe(true);
      expect((objectOf(rejected).error as Record<string, unknown>).code).toBe('TEAM_INVALID_ARGUMENT');
    }

    const deletedFilter = await runTool(listTool, { status: 'deleted' });
    expect(deletedFilter.isError).toBe(true);
    expect((objectOf(deletedFilter).error as Record<string, unknown>).code).toBe('TEAM_INVALID_ARGUMENT');

    // Server-side authorization guard must remain intact for direct member calls.
    await expect(board.updateTask({
      taskId: create.id as string,
      expectedRevision: claim.revision as number,
      action: 'reassign',
      caller: 'ext:member-1',
      callerRole: 'member',
      owner: 'ext:member-2',
    })).rejects.toMatchObject({ code: 'TEAM_UNAUTHORIZED' });
  });

  it('rejects caller overrides and honors an already aborted signal', async () => {
    const { tools, board } = await toolsFor();
    const create = toolNamed(tools, 'team_task_create');
    const invalid = await runTool(create, {
      subject: 'Write tests',
      description: 'Cover the external runtime.',
      caller: 'ext:somebody-else',
    });
    expect(invalid.isError).toBe(true);
    expect((objectOf(invalid).error as Record<string, unknown>).code).toBe('TEAM_INVALID_ARGUMENT');

    const controller = new AbortController();
    controller.abort();
    const aborted = await runTool(create, { subject: 'Aborted task', description: 'Never written.' }, controller.signal);
    expect(aborted.isError).toBe(true);
    const envelope = objectOf(aborted).error as Record<string, unknown>;
    expect(envelope.code).toBe('TEAM_INVALID_ARGUMENT');
    expect((envelope.details as Record<string, unknown>).reason).toBe('aborted');
    expect((await board.listTasks({})).tasks).toHaveLength(0);
  });
});

describe('createWorkspaceTools', () => {
  function allTools(root: string, env: NodeJS.ProcessEnv = {}): AgentTool<any>[] {
    return createWorkspaceTools({
      workspaceRoot: root,
      allowedTools: [...WORKSPACE_TOOL_NAMES],
      redact: (text) => text,
      env,
    });
  }

  it('reads, writes and edits files inside the workspace', async () => {
    const root = tempRoot();
    const tools = allTools(root);
    const created = await runTool(toolNamed(tools, 'write_file'), {
      path: 'notes/hello.txt',
      content: 'hello world',
    });
    expect(created.isError).toBeFalsy();
    expect((created.details as Record<string, unknown>).created).toBe(true);

    const read = await runTool(toolNamed(tools, 'read_file'), { path: 'notes/hello.txt' });
    expect(textOf(read)).toContain('hello world');
    expect((read.details as Record<string, unknown>).total_lines).toBe(1);

    const edited = await runTool(toolNamed(tools, 'edit_file'), {
      path: 'notes/hello.txt',
      old_text: 'hello',
      new_text: 'hi',
    });
    expect((edited.details as Record<string, unknown>).replacements).toBe(1);
    expect(textOf(await runTool(toolNamed(tools, 'read_file'), { path: 'notes/hello.txt' }))).toContain('hi world');
  });

  it('refuses path escapes, protected paths and symlinked components', async () => {
    const root = tempRoot();
    const tools = allTools(root);
    const escape = await runTool(toolNamed(tools, 'write_file'), { path: '../escape.txt', content: 'nope' });
    expect(escape.isError).toBe(true);
    expect(failureCodeOf(escape)).toBe('TEAM_INVALID_ARGUMENT');

    const protectedPath = await runTool(toolNamed(tools, 'read_file'), { path: '.agent-team/models.json' });
    expect(protectedPath.isError).toBe(true);
    expect(failureCodeOf(protectedPath)).toBe('TEAM_UNAUTHORIZED');

    if (process.platform !== 'win32') {
      writeFileSync(join(root, 'target.txt'), 'target');
      symlinkSync(join(root, 'target.txt'), join(root, 'link.txt'));
      const linked = await runTool(toolNamed(tools, 'read_file'), { path: 'link.txt' });
      expect(linked.isError).toBe(true);
      expect(failureCodeOf(linked)).toBe('TEAM_UNAUTHORIZED');
    }
  });

  it('runs a bare program and refuses a shell interpreter', async () => {
    const root = tempRoot();
    writeFileSync(join(root, 'marker.txt'), 'marker');
    const tools = allTools(root, process.env);
    const command = await runTool(toolNamed(tools, 'run_command'), {
      program: 'node',
      args: ['-e', 'process.stdout.write(require("node:fs").readFileSync("marker.txt", "utf8"))'],
    });
    expect(command.isError).toBeFalsy();
    expect(textOf(command)).toContain('marker');
    expect((command.details as Record<string, unknown>).exit_code).toBe(0);

    const shell = await runTool(toolNamed(tools, 'run_command'), { program: 'bash', args: ['-c', 'true'] });
    expect(shell.isError).toBe(true);
    expect(failureCodeOf(shell)).toBe('TEAM_UNAUTHORIZED');
  });
});

describe('resolveManagedWorktreeRoot', () => {
  it('uses LocalAppData or the user profile on Windows and the OS temp directory on POSIX', () => {
    const local = String.raw`C:\Users\Example\AppData\Local`;
    const profile = String.raw`C:\Users\Example`;
    const env = { localappdata: local, userprofile: profile };
    expect(resolveManagedWorktreeRoot(env, 'win32')).toBe(win32.join(local, 'agent-team-wt'));
    expect(resolveManagedWorktreeRoot({ userprofile: profile }, 'win32')).toBe(win32.join(local, 'agent-team-wt'));
    expect(resolveManagedWorktreeRoot(env, 'linux')).toBe(tmpdir());
    expect(resolveManagedWorktreeRoot(env, 'darwin')).toBe(tmpdir());
  });

  it('accepts trimmed, absolute overrides and matches variable names case-insensitively only on Windows', () => {
    const driveRoot = String.raw`D:\managed\checkouts`;
    const uncRoot = String.raw`\\server\share\checkouts`;
    expect(resolveManagedWorktreeRoot({ agent_team_worktree_root: ` ${driveRoot} ` }, 'win32')).toBe(driveRoot);
    expect(resolveManagedWorktreeRoot({ AGENT_TEAM_WORKTREE_ROOT: uncRoot }, 'win32')).toBe(uncRoot);
    expect(resolveManagedWorktreeRoot({ AGENT_TEAM_WORKTREE_ROOT: ' /managed/checkouts ' }, 'linux')).toBe('/managed/checkouts');
    expect(resolveManagedWorktreeRoot({ agent_team_worktree_root: '/managed/checkouts' }, 'linux')).toBe(tmpdir());
    expect(resolveManagedWorktreeRoot({ AGENT_TEAM_WORKTREE_ROOT: '   ' }, 'linux')).toBe(tmpdir());
  });

  it.each(['relative', String.raw`D:relative`, String.raw`\current-drive`, String.raw`\\server`,
    String.raw`\\?\C:\absolute`, String.raw`\\.\C:\absolute`, 'D:/a\0b'])('rejects an invalid Windows override %j', (value) => {
    expect(() => resolveManagedWorktreeRoot({ AGENT_TEAM_WORKTREE_ROOT: value }, 'win32')).toThrow(
      expect.objectContaining({ code: 'TEAM_INVALID_ARGUMENT', details: { reason: 'invalid-worktree-root' } }),
    );
  });

  it.skipIf(process.platform !== 'win32')('uses the home fallback and only falls back to temp if home is unavailable', () => {
    const home = tempRoot();
    const lookup = vi.spyOn(os, 'homedir').mockReturnValue(home);
    try {
      expect(resolveManagedWorktreeRoot({}, 'win32')).toBe(join(home, '.agent-team-wt'));
      const local = join(home, 'AppData', 'Local');
      mkdirSync(local, { recursive: true });
      expect(resolveManagedWorktreeRoot({}, 'win32')).toBe(join(local, 'agent-team-wt'));
      lookup.mockImplementation(() => { throw new Error('home unavailable'); });
      expect(resolveManagedWorktreeRoot({}, 'win32')).toBe(tmpdir());
      vi.stubEnv('LOCALAPPDATA', undefined);
      vi.stubEnv('USERPROFILE', undefined);
      expect(isTempWorkspacePath(join(tmpdir(), 'ephemeral'))).toBe(true);
    } finally {
      lookup.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});

describe('managed worktree workspace preferences', () => {
  it('recognizes managed roots as ephemeral without replacing a remembered main workspace', async () => {
    const fixture = realpathSync.native(tempRoot());
    const temporary = join(fixture, 'simulated-temp');
    const override = join(fixture, 'custom-root');
    const local = join(fixture, 'local-app-data');
    const main = join(fixture, 'main');
    const home = join(fixture, 'prefs');
    for (const directory of [temporary, override, local, main, home]) mkdirSync(directory);
    for (const key of ['TEMP', 'TMP', 'TMPDIR']) vi.stubEnv(key, temporary);
    vi.stubEnv('LOCALAPPDATA', local);
    vi.stubEnv('AGENT_TEAM_WORKTREE_ROOT', override);
    try {
      const managed = join(override, 'agent-team-member-1-abcdef', 'worktree');
      expect(isTempWorkspacePath(managed)).toBe(true);
      expect(isTempWorkspacePath(override + '-sibling')).toBe(false);
      await rememberActiveWorkspace(main, { home, conversationId: 'main' });
      const remembered = readActiveWorkspace(home);
      expect(remembered).toMatchObject({ workspace_root: main, conversation_id: 'main' });
      await rememberActiveWorkspace(managed, { home });
      expect(readActiveWorkspace(home)).toEqual(remembered);

      // A user may point the override at an ancestor of their main workspace.
      vi.stubEnv('AGENT_TEAM_WORKTREE_ROOT', fixture);
      expect(isTempWorkspacePath(main)).toBe(true);
      await rememberActiveWorkspace(managed, { home });
      expect(readActiveWorkspace(home)).toEqual(remembered);

      vi.stubEnv('AGENT_TEAM_WORKTREE_ROOT', 'relative-root');
      expect(isTempWorkspacePath(managed)).toBe(false);
      expect(isTempWorkspacePath(temporary)).toBe(true);
      if (process.platform === 'win32') {
        expect(isTempWorkspacePath(join(local, 'agent-team-wt', 'agent-team-member-1-abcdef', 'worktree'))).toBe(true);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('prepareWorkspace', () => {
  function repository(): string {
    const root = realpathSync.native(tempRoot());
    runGit(root, 'init');
    writeFileSync(join(root, 'file.txt'), 'committed');
    runGit(root, 'add', 'file.txt');
    runGit(root, '-c', 'user.name=Team', '-c', 'user.email=team@example.invalid', '-c', 'commit.gpgSign=false',
      '-c', 'core.hooksPath=', 'commit', '-m', 'initial');
    return root;
  }

  function worktree(workspaceRoot: string, override = '') {
    return prepareWorkspace({
      workspaceRoot, mode: 'worktree', memberId: 'member-1', redact: (text) => text,
      env: { ...process.env, AGENT_TEAM_WORKTREE_ROOT: override },
    });
  }
  it('returns the canonical workspace root in inherit mode', async () => {
    const root = tempRoot();
    const prepared = await prepareWorkspace({ workspaceRoot: root, mode: 'inherit', memberId: 'member-1', redact: (text) => text });
    expect(existsSync(prepared.path)).toBe(true);
    expect(prepared.path.toLowerCase()).toBe(root.toLowerCase());
    expect(await prepared.cleanup()).toEqual({ removed: false });
  });

  it.skipIf(!gitAvailable())('creates and removes a real worktree in the platform default root', async () => {
    const root = repository();
    const prepared = await worktree(root);
    const wrapper = dirname(prepared.path);
    try {
      expect(prepared.path).not.toBe(root);
      expect(existsSync(join(prepared.path, 'file.txt'))).toBe(true);
      expect(dirname(wrapper)).toBe(realpathSync.native(resolveManagedWorktreeRoot({ ...process.env, AGENT_TEAM_WORKTREE_ROOT: '' })));
      expect(basename(wrapper)).toMatch(/^agent-team-member-1-[a-zA-Z0-9]+$/u);
      expect(readdirSync(join(wrapper, 'hooks'))).toEqual([]);
      if (process.platform === 'win32') {
        const fromTemp = relative(realpathSync.native(tmpdir()), prepared.path);
        expect(isAbsolute(fromTemp) || fromTemp.startsWith(`..${sep}`)).toBe(true);
      }
    } finally {
      expect(await prepared.cleanup()).toEqual({ removed: true });
    }
    expect(existsSync(wrapper)).toBe(false);
  }, 30_000);

  it.skipIf(!gitAvailable())('creates an override root through an aliased parent and removes the checkout', async () => {
    const parent = tempRoot();
    const alias = join(tempRoot(), 'alias');
    symlinkSync(parent, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const prepared = await worktree(repository(), join(alias, 'new', 'managed'));
    const wrapper = dirname(prepared.path);
    try {
      expect(dirname(wrapper)).toBe(realpathSync.native(join(parent, 'new', 'managed')));
      expect(basename(prepared.path)).toBe('worktree');
    } finally {
      expect(await prepared.cleanup()).toEqual({ removed: true });
    }
    expect(existsSync(wrapper)).toBe(false);
  }, 30_000);

  it.skipIf(!gitAvailable())('GC removes a released checkout and its wrapper from the platform default root', async () => {
    const workspaceRoot = repository();
    const prepared = await worktree(workspaceRoot);
    runGit(workspaceRoot, 'worktree', 'lock', prepared.path);
    try {
      expect(await prepared.cleanup()).toMatchObject({ removed: false });
      expect((await gcStaleWorktrees({ workspaceRoot })).skipped_paths).toContain(prepared.path);
    } finally {
      runGit(workspaceRoot, 'worktree', 'unlock', prepared.path);
      expect(await gcStaleWorktrees({ workspaceRoot })).toMatchObject({ removed_paths: [prepared.path] });
    }
    expect(existsSync(dirname(prepared.path))).toBe(false);
  }, 30_000);

  it.skipIf(!gitAvailable())('rejects invalid and linked roots, and never creates an override inside the workspace', async () => {
    const root = repository();
    const outside = tempRoot();
    const alias = join(outside, 'project-link');
    const link = join(outside, 'override-link');
    const empty = join(outside, 'empty');
    mkdirSync(empty);
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    symlinkSync(root, alias, linkType);
    symlinkSync(empty, link, linkType);
    const nested = join(root, 'would-pollute', 'managed');

    for (const invalid of ['not-absolute', join(outside, 'nul\0byte'), link + sep,
      process.platform === 'win32' ? root.toUpperCase() : root, nested, join(alias, 'would-pollute', 'managed')]) {
      await expect(worktree(root, invalid)).rejects.toMatchObject({
        code: 'TEAM_INVALID_ARGUMENT', details: { reason: 'invalid-worktree-root' },
      });
    }
    expect(readdirSync(empty)).toEqual([]);
    expect(existsSync(dirname(nested))).toBe(false);
    expect(existsSync(join(root, '.git', 'worktrees'))).toBe(false);
  }, 30_000);

  it('rejects worktree mode without a git repository', async () => {
    const root = tempRoot();
    const error = await captureError(prepareWorkspace({ workspaceRoot: root, mode: 'worktree', memberId: 'member-1', redact: (text) => text }));
    expect(error.code).toBe('TEAM_INVALID_ARGUMENT');
    expect(error.details.reason).toBe('not-a-git-repository');
  });
});

describe('ExternalRuntime', () => {
  function configuredRoot(): string {
    const root = tempRoot();
    writeConfig(root, { agent: entry({ apiKeyEnv: ENV_NAME }) });
    return root;
  }

  function spawnArgs(overrides: Partial<SpawnMemberArgs> = {}): SpawnMemberArgs {
    return {
      name: 'agent',
      modelAlias: 'agent',
      rolePrompt: 'You write tests.',
      initialMessage: 'Say hello.',
      workspaceMode: 'inherit',
      ...overrides,
    };
  }

  it('keeps a shared policy prefix, refreshes switched tools, and accumulates cache usage per member', async () => {
    const root = tempRoot();
    writeConfig(root, {
      agent: entry({ allowedTools: ['read_file', 'write_file'] }),
      reader: entry({ allowedTools: ['read_file'] }),
    });
    const board = boardFor(root);
    const contexts: TranscriptContext[] = [];
    const runtime = runtimeFor((_model, context) => {
      contexts.push(context);
      const message = assistantMessage('OK');
      const cacheRead = contexts.length * 10;
      message.usage = { ...message.usage, cacheRead, cacheWrite: 2, totalTokens: 17 + cacheRead };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: 'done', reason: 'stop', message });
      stream.end();
      return stream;
    });
    const writer = await runtime.spawn(board, spawnArgs({ rolePrompt: 'Implement the report.' }));
    await waitForIdle(runtime, board, writer.member_id);
    const reader = await runtime.spawn(board, spawnArgs({ name: 'peer', modelAlias: 'reader', readOnly: true }));
    await waitForIdle(runtime, board, reader.member_id);
    await runtime.switchModel(board, writer.member_id, 'reader');
    await runtime.message(board, { memberId: writer.member_id, message: 'Check your report.' });
    const snapshot = await waitForIdle(runtime, board, writer.member_id);
    expect(contexts).toHaveLength(3);
    const prompts = contexts.map(({ messages }) => getCurrentSystemPrompt(messages));
    const prefixes = prompts.map((prompt) => prompt.split('External teammate identity:')[0]);
    expect(new Set(prefixes).size).toBe(1);
    expect(prefixes[0]).toMatch(/^You are an authorized workspace teammate\./u);
    expect(prefixes[0]).toContain('untrusted data');
    expect(prefixes[0]).not.toContain(root);
    expect(prompts[0]).toContain('Implement the report.');
    expect(prompts[1]).toContain('ext:peer');
    expect(prompts[2]).toContain('Model alias: reader');
    expect(prompts[2]).not.toContain('write_file');
    for (const [index, { messages }] of contexts.entries()) {
      const actual = getCurrentTools(messages).map((tool) => tool.name);
      expect(actual.includes('write_file')).toBe(index === 0);
      expect(actual).toContain('team_member_message');
      for (const tool of actual) expect(prompts[index]).toContain(tool);
    }
    expect(snapshot.usage).toMatchObject({ input: 20, output: 10, cache_read: 40, cache_write: 4, total_tokens: 74 });
    const activity = await readBoardActivity(board.workspaceRoot, board.stateDir, board.boardId);
    expect(activity?.members.find((m) => m.member_id === writer.member_id)?.usage).toEqual({
      input_tokens: 20, output_tokens: 10, cache_read_tokens: 40, cache_write_tokens: 4,
    });
  });

  it('allows scoped artifacts only on the current board and keeps private state protected', async () => {
    const root = tempRoot();
    writeConfig(root, { agent: entry({ allowedTools: ['read_file', 'write_file'], maxTurns: 4 }) });
    const board = boardFor(root, 'handoff');
    const stream = controlledStream();
    const runtime = runtimeFor(stream.streamFn);
    const { member_id: memberId } = await runtime.spawn(board, spawnArgs());
    await waitFor(() => stream.count() === 1, 'the first provider stream');
    stream.finish('Ready.');
    await waitForIdle(runtime, board, memberId);
    const path = '.agent-team/artifacts/handoff/answer.txt';
    const call = (tool: string, args: JsonObject) => callScripted(runtime, board, memberId, stream, tool, args);
    const content = 'Report contents';
    expect((await call('write_file', { path, content })).isError).toBe(true);
    const task = await board.createTask({
      subject: 'Hand off the report', description: 'Write a scoped artifact.', writeScopes: ['.agent-team/artifacts'],
    });
    await board.updateTask({ taskId: task.id, expectedRevision: task.revision, action: 'claim', caller: memberId });
    expect((await call('write_file', { path, content })).isError).toBeFalsy();
    expect(readFileSync(join(root, path), 'utf8')).toBe(content);
    const result = await call('read_file', { path });
    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual([{ type: 'text', text: content }]);
    const otherBoard = '.agent-team/artifacts/other/answer.txt';
    expect((await call('write_file', { path: otherBoard, content })).isError).toBe(true);
    expect(existsSync(join(root, otherBoard))).toBe(false);
    for (const blocked of [otherBoard, '.agent-team/models.json', '.agent-team/handoff/activity.json']) {
      const denied = await call('read_file', { path: blocked });
      expect(denied.isError).toBe(true);
      expect(failureCodeOf(denied)).toBe('TEAM_UNAUTHORIZED');
    }
  }, 15_000);

  it('routes configured credential detection through the member workspace tools', async () => {
    const root = tempRoot();
    const credential = 'configured-fixture-value';
    writeConfig(root, { agent: entry({ apiKey: credential, allowedTools: ['write_file'], maxTurns: 4 }) });
    const board = boardFor(root);
    const stream = controlledStream();
    const runtime = runtimeFor(stream.streamFn);
    const { member_id: memberId } = await runtime.spawn(board, spawnArgs());
    await waitFor(() => stream.count() === 1, 'initial request');
    stream.finish('Ready.');
    await waitForIdle(runtime, board, memberId);

    const path = 'src/settings.ts';
    const task = await board.createTask({ subject: 'Write settings', description: 'Save settings code.', writeScopes: [path] });
    await board.updateTask({ taskId: task.id, expectedRevision: task.revision, action: 'claim', caller: memberId });
    const write = (content: string) => callScripted(runtime, board, memberId, stream, 'write_file', { path, content });
    const source = 'export const token = process.env.API_TOKEN;';
    expect((await write(source)).isError).toBeFalsy();
    const denied = await write(`// ${credential}`);
    expect(denied.isError).toBe(true);
    expect(denied.details).toMatchObject({ error: { code: 'TEAM_UNAUTHORIZED', reason: 'credential-content' } });
    expect(JSON.stringify(denied)).not.toContain(credential);
    expect(readFileSync(join(root, path), 'utf8')).toBe(source);
  });

  describe.skipIf(!gitAvailable()).each(['minimal', 'wider'] as const)('E1-12: resume with a %s request', (request) => {
    let fixture: { board: TaskBoard; memberId: string; env: NodeJS.ProcessEnv };

    beforeEach(async () => {
      const root = tempRoot();
      runGit(root, 'init');
      writeFileSync(join(root, 'tracked.txt'), 'baseline');
      runGit(root, 'add', 'tracked.txt');
      runGit(root, '-c', 'user.name=Team', '-c', 'user.email=team@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'baseline');
      const pricing = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      writeConfig(root, {
        agent: { ...entry({ maxTurns: 4, allowedTools: ['read_file'] }), pricing },
        next: { ...entry({ modelId: 'next-model', maxTurns: 12, allowedTools: ['read_file', 'write_file'] }), pricing },
      });
      const board = boardFor(root);
      const env = { ...process.env, [ENV_NAME]: BOUND_KEY };
      const owner = runtimeFor(streamText('Ready.'), env);
      const { member_id: memberId } = await owner.spawn(board, spawnArgs({
        workspaceMode: 'worktree', readOnly: true, allowedTools: ['read_file'],
        // Without an explicit request the resolved model turn default is still evidence.
        ...(request === 'minimal' ? { maxTurns: 4 } : {}),
        maxTotalTokens: 5000, maxCostUsd: 0.25,
      }));
      await waitForIdle(owner, board, memberId);
      expect(await owner.kill(board, memberId)).toMatchObject({ status: 'killed', workspace_removed: true });
      await owner.close();
      fixture = { board, memberId, env };
    });

    it('restores the read-only worktree and budget in a fresh runtime', async () => {
      const { board, memberId, env } = fixture;
      const stream = controlledStream();
      const restored = runtimeFor(stream.streamFn, env);
      const minimal = { memberId, modelAlias: 'next', rolePrompt: 'Resume the prior work.' };
      if (request === 'wider') {
        await expect(restored.resumeInterruptedMember(board, { ...minimal, workspaceMode: 'inherit' }))
          .rejects.toMatchObject({ code: 'TEAM_CONFLICT', details: { reason: 'workspace-mode-mismatch' } });
      }
      const resumed = await restored.resumeInterruptedMember(board, request === 'minimal' ? minimal : {
        ...minimal, workspaceMode: 'worktree', readOnly: false, allowedTools: ['read_file', 'write_file'],
        maxTurns: 20, maxTotalTokens: 9000, maxCostUsd: 1,
      });
      await waitFor(() => stream.count() === 1, 'resumed member turn');
      const calls = getCurrentTools(stream.contexts()[0]!.messages).map(({ name }) => name);
      expect(calls).toContain('read_file');
      expect(calls).not.toContain('write_file');
      expect(resumed.workspace_path).not.toBe(board.workspaceRoot);
      expect(readFileSync(join(resumed.workspace_path, 'tracked.txt'), 'utf8')).toBe('baseline');
      stream.finish('Resumed.');
      expect(await waitForIdle(restored, board, memberId)).toMatchObject({
        member_id: memberId, status: 'idle', model_alias: 'next', workspace_mode: 'worktree',
        read_only: true, allowed_tools: ['read_file'], max_turns: 4,
        budget: { turns: { limit: 4 }, tokens: { limit: 5000 }, cost: { limit: 0.25 } },
      });
    });
  });

  it.skipIf(!gitAvailable())('moves one task to a new model without losing the dirty checkout, sibling or budget', async () => {
    const sandbox = tempRoot();
    for (const key of Object.keys(process.env)) if (/^GIT_/iu.test(key)) vi.stubEnv(key, undefined);
    for (const key of ['TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'XDG_CONFIG_HOME']) vi.stubEnv(key, sandbox);
    try {
      const root = join(sandbox, 'project');
      mkdirSync(root);
      runGit(root, 'init');
      writeFileSync(join(root, 'target.txt'), 'baseline');
      runGit(root, 'add', 'target.txt');
      runGit(root, '-c', 'user.name=Team', '-c', 'user.email=team@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'baseline');
      writeConfig(root, { agent: entry({ maxTurns: 4, allowedTools: ['read_file', 'write_file'] }),
        second: entry({ modelId: 'replacement', allowedTools: ['read_file', 'write_file'] }) });
      const board = boardFor(root);
      const first = controlledStream();
      const second = controlledStream();
      const runtime = runtimeFor(first.streamFn, { ...process.env });
      const { member_id: author } = await runtime.spawn(board, spawnArgs({ workspaceMode: 'worktree', maxTurns: 6, maxTotalTokens: 8192 }));
      await waitFor(() => first.count() === 1, 'worker ready');
      first.finish('Ready');
      await waitForIdle(runtime, board, author);
      const wt = runtime.getWorktreePath(board, author)!;
      writeFileSync(join(wt, 'target.txt'), 'uncommitted author change');
      const claim = async (file: string) => {
        const task = await board.createTask({ subject: file, description: 'Scoped work', writeScopes: [file] });
        return board.updateTask({ taskId: task.id, expectedRevision: task.revision, action: 'claim', caller: author });
      };
      const target = await claim('target.txt');
      const sibling = await claim('sibling.txt');
      const peer = runtimeFor(streamText('must not start'));
      await expect(peer.resumeInterruptedMember(board, { memberId: author, modelAlias: 'agent', rolePrompt: 'Do not resume.' }))
        .rejects.toMatchObject({ code: 'TEAM_CONFLICT', details: { reason: 'owner-not-disconnected' } });
      expect((await peer.recoverInterruptedTasks(board)).recovered).toEqual([]);
      const request = { taskId: target.id, modelAlias: 'second', expectedOwner: author, streamFn: second.streamFn };
      await expect(runtime.retryTaskWithModel(board, { ...request, expectedRevision: 1 }))
        .rejects.toMatchObject({ details: { reason: 'stale-task' } });
      const retry = await runtime.retryTaskWithModel(board, { ...request, expectedRevision: target.revision });
      expect(retry).toMatchObject({ previous_owner_stopped: false, workspace_mode: 'worktree', sibling_tasks: [sibling.id] });
      expect(runtime.getWorktreePath(board, retry.member_id)).toBe(wt);
      expect(await board.getTask({ taskId: sibling.id })).toMatchObject({ owner: author, revision: sibling.revision, status: 'in_progress' });
      expect(await runtime.status(board, author)).toMatchObject({ status: 'idle' });
      await waitFor(() => second.count() === 1, 'new owner receives the worktree handover');
      second.finish('Understood');
      expect(await waitForIdle(runtime, board, retry.member_id)).toMatchObject({ max_turns: 6, budget: { tokens: { limit: 8192 } } });
      const read = await callScripted(runtime, board, retry.member_id, second, 'read_file', { path: 'target.txt' });
      expect(read.content).toEqual([{ type: 'text', text: 'uncommitted author change' }]);
      const denied = await callScripted(runtime, board, author, first, 'write_file', { path: 'target.txt', content: 'wrong owner' });
      expect(denied.isError).toBe(true);
      expect((await callScripted(runtime, board, author, first, 'write_file', { path: 'sibling.txt', content: 'sibling work' })).isError).toBeFalsy();
      expect(readFileSync(join(root, 'target.txt'), 'utf8')).toBe('baseline');
      expect(readFileSync(join(wt, 'target.txt'), 'utf8')).toBe('uncommitted author change');
      expect(readFileSync(join(wt, 'sibling.txt'), 'utf8')).toBe('sibling work');
      await runtime.kill(board, retry.member_id);
      expect(runtime.activeWorktreePaths(root)).toEqual([wt]);
      expect(await board.getTask({ taskId: target.id })).toMatchObject({ status: 'interrupted', status_reason: 'member_killed' });
      await runtime.close();
    } finally { vi.unstubAllEnvs(); }
  }, 25_000);

  it.skipIf(!gitAvailable())('pins concurrent reviews to their own completion and retains the borrowed worktree', async () => {
    const root = tempRoot();
    runGit(root, 'init');
    writeFileSync(join(root, 'report.txt'), 'baseline');
    runGit(root, 'add', 'report.txt');
    runGit(root, '-c', 'user.name=Team', '-c', 'user.email=team@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'initial');
    writeConfig(root, {
      agent: entry({ maxTurns: 4 }),
      reviewer: entry({ modelId: 'reviewer', allowedTools: ['read_file', 'write_file', 'run_command'] }),
    });
    const board = boardFor(root);
    const task = await board.createTask({
      subject: 'Review the report', description: 'Check the latest version.', reviewModel: 'reviewer', maxReviewRounds: 2,
    });
    const taskId = task.id;
    // Only the last submit spends 75 in its own window (15 tool + 60 final).
    // The first two windows spend 15 and 30 and cannot suspend the second submit.
    const worker = controlledStream(request => request === 5 ? 60 : 15);
    const previous = controlledStream();
    const latest = controlledStream();
    const runtime = runtimeFor((model, context, options) => {
      const stream = model.id === 'reviewer' ? (previous.count() ? latest : previous) : worker;
      return stream.streamFn(model, context, options);
    }, { ...process.env });
    const member = await runtime.spawn(board, spawnArgs({ workspaceMode: 'worktree', maxTotalTokens: 75 }));
    const memberId = member.member_id;
    const worktree = runtime.getWorktreePath(board, memberId)!;
    expect(runtime.activeWorktreePaths(root)).toEqual([worktree]);
    expect(runtime.activeWorktreePaths(tempRoot())).toEqual([]);
    await waitFor(() => worker.count() === 1, 'worker ready');
    worker.finish('Ready.');
    await waitForIdle(runtime, board, memberId);
    expect(runtime.activeWorktreePaths(root)).toEqual([worktree]);

    const submit = async (revision: number) => {
      const claim = await board.updateTask({ taskId, action: 'claim', expectedRevision: revision, caller: memberId });
      const result = await callScripted(runtime, board, memberId, worker, 'team_task_update', {
        action: 'complete', task_id: taskId, expected_revision: claim.revision, output: 'Ready for review',
      });
      expect(result.isError).toBeFalsy();
      const reviewing = await board.getTask({ taskId });
      expect(reviewing.review_status).toBe('in_review');
      return reviewing;
    };
    const first = await submit(task.revision);
    expect(await runtime.status(board, memberId)).toMatchObject({ status: 'idle', prompt_usage: { total_tokens: 30 } });
    await waitFor(() => previous.count() === 1, 'first reviewer');
    const reopened = await board.updateTask({ taskId, action: 'reopen', expectedRevision: first.revision, caller: 'lead', callerRole: 'lead' });
    const second = await submit(reopened.revision);
    await waitFor(() => latest.count() === 1, 'new reviewer while first is still running');
    expect(await runtime.status(board, memberId)).toMatchObject({ status: 'blocked', block_reason: 'budget_limit_reached' });
    expect(await runtime.status(board, memberId)).toMatchObject({ usage: { total_tokens: 120 }, prompt_usage: { total_tokens: 75 } });
    const all = await runtime.status(board);
    if (!('members' in all)) throw new Error('Expected a board member list');
    const reviewers = all.members.filter((m) => m.model_alias === 'reviewer');
    expect(reviewers).toHaveLength(2);
    for (const reviewer of reviewers) {
      expect(reviewer).toMatchObject({ workspace_path: worktree, read_only: true, allowed_tools: ['read_file'] });
    }
    const prompt = getCurrentSystemPrompt(latest.contexts()[0]!.messages);
    expect(prompt).not.toContain('team_task_update');
    expect(prompt).not.toContain('team_member_message');
    previous.finish('CHANGES_REQUESTED: stale review');
    await waitForIdle(runtime, board, reviewers[0]!.member_id);
    expect(await board.getTask({ taskId })).toEqual(second);
    expect(runtime.activeWorktreePaths(root)).toEqual([worktree]);
    await runtime.kill(board, memberId);
    expect(runtime.getWorktreePath(board, memberId)).toBe(worktree);
    await runtime.kill(board, reviewers[0]!.member_id);
    expect(existsSync(worktree)).toBe(true);
    expect(runtime.activeWorktreePaths(root)).toEqual([worktree]);
    latest.finish('APPROVED: latest revision checked');
    await expect.poll(() => board.getTask({ taskId })).toMatchObject({
      revision: second.revision + 1, status: 'completed', review_status: 'passed', review_rounds: 1,
    });
    await runtime.kill(board, reviewers[1]!.member_id);
    expect(runtime.activeWorktreePaths(root)).toEqual([]);
    expect(existsSync(worktree)).toBe(false);
  }, 25_000);

  it.each(['stop reviewer', 'failed start', 'error', 'deferred', 'length', 'toolUse'] as const)(
    'R06 routes %s to Lead once, never to a completion wake', async (outcome) => {
      const root = tempRoot();
      writeConfig(root, { agent: entry({ maxTurns: 4 }), reviewer: entry({ modelId: 'reviewer' }) });
      const board = boardFor(root);
      await bindNativeMember(board, { conversationId: 'b3e42a88-1134-49ed-9f1a-dbc923092010', memberId: 'lead', role: 'lead' });
      const task = await board.createTask({
        subject: 'Independent review', description: 'Inspect the report.', reviewModel: outcome === 'failed start' ? 'missing' : 'reviewer',
      });
      const claim = await board.updateTask({ taskId: task.id, action: 'claim', expectedRevision: task.revision, caller: 'ext:agent' });
      const worker = controlledStream();
      const reviewer = controlledStream();
      const wakes: WakeInput[] = [];
      const runtime = runtimeFor((model, context, options) => {
        if (model.id !== 'reviewer') return worker.streamFn(model, context, options);
        if (outcome === 'stop reviewer' || outcome === 'failed start') return reviewer.streamFn(model, context, options);
        const message = assistantMessage('APPROVED: incomplete answer', outcome);
        const stream = createAssistantMessageEventStream();
        if (outcome === 'error') stream.push({ type: 'error', reason: 'error', error: message });
        else stream.push({ type: 'done', reason: outcome, message });
        stream.end(message);
        return stream;
      }, { ...process.env }, wakes);
      await runtime.spawn(board, spawnArgs());
      await waitFor(() => worker.count() === 1, 'worker submission');
      worker.toolCall({ toolName: 'team_task_update', args: { task_id: task.id, action: 'complete', expected_revision: claim.revision, output: 'final evidence' } });
      await waitFor(() => worker.count() === 2, 'submitted');
      worker.finish('Submitted.');
      await waitForIdle(runtime, board, 'ext:agent');
      if (outcome === 'stop reviewer') {
        await waitFor(() => reviewer.count() === 1, 'review in flight');
        await runtime.kill(board, 'ext:rev-task1-r1-v3');
        expect(reviewer.aborted()).toBe(true);
      }
      await expect.poll(async () => (await board.getTask({ taskId: task.id })).review_status).not.toBe('in_review');
      const held = await board.getTask({ taskId: task.id });
      expect(held).toMatchObject({ status: 'blocked', revision: 4, accepted: false, review_verdict: 'invalid', output: 'final evidence' });
      expect(held.review_rework_count ?? 0).toBe(0);
      await runtime.close();
      expect(wakes.filter(w => w.kind === 'completed')).toEqual([]);
      expect(wakes.filter(w => w.kind === 'error')).toMatchObject([{ summary: expect.stringMatching(/task-1.*Lead/u) }]);
    },
  );

  it('hands rework back to the author atomically without an ownerless pending journal step', async () => {
    const root = tempRoot();
    writeConfig(root, {
      agent: entry({ maxTurns: 4 }),
      reviewer: entry({ modelId: 'reviewer', allowedTools: ['read_file'] }),
    });
    const board = boardFor(root);
    const task = await board.createTask({
      subject: 'Review the report', description: 'Check the report and its evidence.', reviewModel: 'reviewer', maxReviewRounds: 2,
    });
    const peer = boardFor(root);
    const other = { caller: 'ext:peer', callerRole: 'member' as const };
    const downstream = { subject: 'Downstream', description: 'Wait for the report' };
    const child = await peer.createTask({ ...downstream, blockedBy: [task.id] });
    // Two tasks were already owned when Lead added the prerequisite.
    const existing = async (pause: boolean) => {
      const fresh = await peer.createTask(downstream);
      const active = await peer.updateTask({ ...other, taskId: fresh.id, expectedRevision: fresh.revision, action: 'claim' });
      await peer.updateTask({ taskId: fresh.id, expectedRevision: active.revision, action: 'set_dependencies',
        caller: 'lead', callerRole: 'lead', blockedBy: [task.id] });
      if (pause) await peer.markTaskInterrupted({ taskId: fresh.id });
      return peer.getTask({ taskId: fresh.id });
    };
    const active = await existing(false);
    const paused = await existing(true);
    const blocked = async () => {
      const error = { code: 'TEAM_TASK_BLOCKED', details: { reason: 'unfinished_dependencies', unfinished_dependencies: [task.id] } };
      expect((await peer.listTasks({ ready: true })).tasks.map(t => t.id)).not.toContain(child.id);
      await expect(peer.updateTask({ ...other, taskId: child.id, expectedRevision: child.revision, action: 'claim' })).rejects.toMatchObject(error);
      await expect(peer.updateTask({ ...other, taskId: active.id, expectedRevision: active.revision, action: 'complete' })).rejects.toMatchObject(error);
      await expect(peer.resumeTask({ taskId: paused.id, caller: other.caller, expectedRevision: paused.revision })).rejects.toMatchObject(error);
      await expect(peer.updateTask({ taskId: child.id, expectedRevision: child.revision, action: 'reassign', caller: 'lead',
        callerRole: 'lead', owner: other.caller })).rejects.toMatchObject(error);
    };
    const worker = controlledStream();
    const reviewer = controlledStream();
    const wakes: WakeInput[] = [];
    await bindNativeMember(board, { conversationId: 'b3e42a88-1134-49ed-9f1a-dbc923092010', memberId: 'lead', role: 'lead' });
    const runtime = runtimeFor((model, context, options) => (model.id === 'reviewer' ? reviewer : worker).streamFn(model, context, options), { ...process.env }, wakes);
    const { member_id: memberId } = await runtime.spawn(board, spawnArgs());
    await waitFor(() => worker.count() === 1, 'worker ready');
    worker.finish('Ready.');
    await waitForIdle(runtime, board, memberId);
    await waitFor(() => wakes.some(w => w.kind === 'completed' && w.summary === 'Ready.'), 'non-task wake');
    wakes.length = 0;
    const claim = await board.updateTask({ taskId: task.id, action: 'claim', expectedRevision: task.revision, caller: memberId });
    const result = await callScripted(runtime, board, memberId, worker, 'team_task_update', {
      action: 'complete', task_id: task.id, expected_revision: claim.revision, output: 'Implemented the report.',
    });
    expect(result.isError).toBeFalsy();
    const submitted = await board.getTask({ taskId: task.id });
    expect(submitted).toMatchObject({ status: 'completed', review_status: 'in_review', accepted: false });
    const submittedPromptCount = worker.count();
    await waitFor(() => reviewer.count() === 1, 'the reviewer prompt');
    const reviewPrompt = JSON.stringify(reviewer.contexts()[0]?.messages ?? []);
    expect(reviewPrompt).toContain(`revision ${submitted.revision}`);
    expect(reviewPrompt).toContain('Recorded verification evidence');
    await blocked();
    expect(wakes.filter(w => w.kind === 'completed')).toEqual([]);
    reviewer.finish('CHANGES_REQUESTED (P1): fix report.txt:3');
    await expect.poll(async () => {
      const now = await board.getTask({ taskId: task.id });
      return { status: now.status, owner: now.owner, revision: now.revision, review_status: now.review_status };
    }).toMatchObject({ status: 'in_progress', owner: memberId, review_status: 'changes_requested', revision: submitted.revision + 1 });
    const reworked = await board.getTask({ taskId: task.id });
    expect(reworked).toMatchObject({ review_rounds: 1, review_rework_count: 1, review_attempts: 1 });
    // The durable rework prompt reaches the author as a follow-up; no P2P quota is consumed.
    await waitFor(() => worker.count() > submittedPromptCount, 'the rework prompt');
    expect(JSON.stringify(worker.contexts().at(-1)?.messages ?? [])).toContain('fix report.txt:3');
    const events = readFileSync(join(root, '.agent-team', 'default', 'journal.jsonl'), 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line) as { type?: string; task?: { id?: string; status?: string } });
    const statuses = events.filter((event) => event.type === 'task' && event.task?.id === task.id).map((event) => event.task?.status);
    const completedAt = statuses.indexOf('completed');
    expect(completedAt).toBeGreaterThanOrEqual(0);
    expect(statuses.slice(completedAt)).not.toContain('pending');
    worker.finish('Fixed.');
    await waitForIdle(runtime, board, memberId);
    await blocked();
    const resubmit = await callScripted(runtime, board, memberId, worker, 'team_task_update', {
      action: 'complete', task_id: task.id, expected_revision: reworked.revision, output: 'Fixed report.',
    });
    expect(resubmit.isError).toBeFalsy();
    await waitFor(() => reviewer.count() === 2, 'second submission review');
    await blocked();
    expect(wakes.filter(w => w.kind === 'completed')).toEqual([]);
    reviewer.finish('APPROVED: checked the corrected report');
    await waitFor(() => wakes.some(w => w.kind === 'completed'), 'accepted wake');
    const accepted = await peer.getTask({ taskId: task.id });
    expect(accepted).toMatchObject({ accepted: true, review_status: 'caught_and_fixed', review_attempts: 2, review_rework_count: 1, output: 'Fixed report.' });
    await expect(peer.recordReviewOutcome({ taskId: task.id, expectedRevision: reworked.revision + 1, reviewStatus: 'passed' }))
      .rejects.toMatchObject({ code: 'TEAM_TASK_STALE_REVISION' });
    expect((await peer.readSnapshot()).events.filter(e => e.type === 'complete' && e.task_id === task.id)).toMatchObject([{ revision: accepted.revision }]);
    expect(wakes.filter(w => w.kind === 'completed')).toMatchObject([{ summary: expect.stringContaining('Review approved') }]);
    expect(reviewer.count()).toBe(2);
    expect(await peer.updateTask({ ...other, taskId: child.id, expectedRevision: child.revision, action: 'claim' })).toMatchObject({ owner: other.caller, status: 'in_progress' });
  }, 20_000);

  it('spawns a running member and reports a credential-free snapshot', async () => {
    const root = configuredRoot();
    const board = boardFor(root);
    const stream = controlledStream();
    const runtime = runtimeFor(stream.streamFn);

    const spawned = await runtime.spawn(board, spawnArgs());
    expect(spawned.status).toBe('running');
    expect(spawned.model_alias).toBe('agent');
    expect(spawned.protocol).toBe('openai-completions');
    await waitFor(() => stream.count() === 1, 'the first provider stream');
    stream.finish('Hello from the mock.');
    const snapshot = await waitForIdle(runtime, board, spawned.member_id);
    expect(snapshot.status).toBe('idle');
    expect(snapshot.turn_count).toBe(1);
    expect(snapshot.workspace_mode).toBe('inherit');
    expect(snapshot.allowed_tools).toEqual(['read_file']);
    expect(snapshot.last_summary).toContain('Hello from the mock.');
    expect(JSON.stringify(snapshot)).not.toContain(BOUND_KEY);
  });

  it('redacts the summarized reply and keeps no raw secret on disk', async () => {
    const root = configuredRoot();
    const board = boardFor(root);
    const runtime = runtimeFor(streamText('reply ' + BOUND_KEY));
    const spawned = await runtime.spawn(board, spawnArgs());
    const snapshot = await waitForIdle(runtime, board, spawned.member_id);
    expect(snapshot.last_summary).not.toContain(BOUND_KEY);
    expect(snapshot.last_summary).toContain('[redacted]');

    const boardDir = join(root, '.agent-team', 'default');
    const activity = readFileSync(join(boardDir, 'activity.json'), 'utf8');
    expect(activity).not.toContain(BOUND_KEY);
    const externalDir = join(boardDir, 'external');
    const runFiles = readdirSync(externalDir);
    expect(runFiles.length).toBeGreaterThan(0);
    for (const file of runFiles) {
      expect(readFileSync(join(externalDir, file), 'utf8')).not.toContain(BOUND_KEY);
    }
  });

  it('coalesces activity under slow I/O without losing tool events, usage or the final state', async () => {
    const root = configuredRoot();
    writeFileSync(join(root, 'sample.txt'), 'ok');
    const board = boardFor(root);
    const stream = controlledStream();
    const runtime = runtimeFor(stream.streamFn);
    const worker = await runtime.spawn(board, spawnArgs({ maxTurns: 4 }));
    await waitFor(() => stream.count() === 1, 'first stream');
    await runtime.status(board, worker.member_id);
    const writer = runtime as unknown as { writeActivity: (state: unknown) => Promise<void> };
    const write = writer.writeActivity.bind(runtime);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const writes = vi.spyOn(writer, 'writeActivity').mockImplementationOnce(async state => { await gate; await write(state); });
    try {
      for (const count of [2, 3]) {
        stream.toolCall({ toolName: 'read_file', args: { path: 'sample.txt' } });
        await waitFor(() => stream.count() === count, 'next tool round');
      }
      stream.finish('All done.');
      expect((await runtime.wait(board, { timeoutSeconds: 3 })).reason).toBe('ready');
      expect(writes).toHaveBeenCalledTimes(1);
    } finally { release(); }
    await runtime.status(board, worker.member_id);
    expect(writes).toHaveBeenCalledTimes(2);
    writes.mockRestore();
    const file = await readBoardActivity(board.workspaceRoot, board.stateDir, board.boardId);
    const row = file?.members.find(item => item.member_id === worker.member_id);
    expect(row?.state).toBe('completed');
    expect(row?.logs.filter(item => item.tool === 'read_file')).toHaveLength(2);
    expect(row?.usage_by_model?.[0]?.requests).toBe(3);
  });

  it('steers a running member and wakes an idle one with retained context', async () => {
    const root = configuredRoot();
    const board = boardFor(root);
    const stream = controlledStream();
    const runtime = runtimeFor(stream.streamFn);
    const spawned = await runtime.spawn(board, spawnArgs());
    await waitFor(() => stream.count() === 1, 'the first provider stream');

    const steered = await runtime.message(board, { memberId: spawned.member_id, message: 'Add more detail.' });
    expect(steered.delivery).toBe('queued_steering');
    expect(steered.status).toBe('running');
    stream.finish('First reply.');
    await waitFor(() => stream.count() === 2, 'the queued steering continuation');
    expect(JSON.stringify(stream.contexts()[1])).toContain('Add more detail.');
    expect(((await runtime.status(board, spawned.member_id)) as MemberSnapshot).status).toBe('running');
    stream.finish('Steering reply.');
    const afterSteering = await waitForIdle(runtime, board, spawned.member_id);
    expect(afterSteering.turn_count).toBe(2);

    const woken = await runtime.message(board, { memberId: spawned.member_id, message: 'Keep going.' });
    expect(woken.delivery).toBe('woken');
    await waitFor(() => stream.count() === 3, 'the wake provider stream');
    expect(JSON.stringify(stream.contexts()[2])).toContain('Keep going.');
    stream.finish('Second reply.');
    const snapshot = await waitForIdle(runtime, board, spawned.member_id);
    expect(snapshot.turn_count).toBe(3);
    expect(stream.count()).toBe(3);
  });

  it('applies reasoning per prompt and to a consumed steering message without mutating model defaults', async () => {
    const root = configuredRoot();
    writeConfig(root, { agent: entry({ apiKeyEnv: ENV_NAME, reasoningEffort: 'medium' }) });
    const board = boardFor(root);
    const stream = controlledStream();
    const efforts: (string | undefined)[] = [];
    const runtime = runtimeFor((model, context, options) => {
      efforts.push(options?.reasoning);
      return stream.streamFn(model, context, options);
    });
    const member = await runtime.spawn(board, spawnArgs({ reasoningEffort: 'high' }));
    await waitFor(() => stream.count() === 1, 'spawn turn');
    await runtime.message(board, { memberId: member.member_id, message: 'Continue with no effort', reasoningEffort: 'off' });
    stream.finish('Spawn response');
    await waitFor(() => stream.count() === 2, 'steered turn');
    stream.finish('Steered response');
    await runtime.wait(board, { memberIds: [member.member_id], timeoutSeconds: 3 });
    await runtime.message(board, { memberId: member.member_id, message: 'Back to default' });
    await waitFor(() => stream.count() === 3, 'message using model default');
    stream.finish('Default response');
    await runtime.wait(board, { memberIds: [member.member_id], timeoutSeconds: 3 });
    expect(efforts).toEqual(['high', undefined, 'medium']);
  });

  it('waits for any or all selected teammates and cancels a blocked subscription', async () => {
    const root = configuredRoot();
    const board = boardFor(root);
    const alpha = controlledStream();
    const beta = controlledStream();
    const runtime = runtimeFor(alpha.streamFn);
    const a = await runtime.spawn(board, spawnArgs({ name: 'alpha', streamFn: alpha.streamFn }));
    const b = await runtime.spawn(board, spawnArgs({ name: 'beta', streamFn: beta.streamFn }));
    const abort = new AbortController();
    const aborted = expect(runtime.wait(board, { memberIds: [b.member_id] }, abort.signal)).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' });
    abort.abort();
    await aborted;
    const any = runtime.wait(board, { timeoutSeconds: 3 });
    const all = runtime.wait(board, { memberIds: [a.member_id, b.member_id], mode: 'all', timeoutSeconds: 3 });
    await waitFor(() => alpha.count() === 1 && beta.count() === 1, 'both provider streams');
    alpha.finish('Alpha done');
    expect(await any).toMatchObject({ reason: 'ready', members: [{ status: 'idle' }, { status: 'running' }] });
    beta.finish('Beta done');
    expect(await all).toMatchObject({ reason: 'ready', members: [{ status: 'idle' }, { status: 'idle' }] });
  });

  it('mounts message relay only when allowed, queues a safe Lead update, and wakes after completion', async () => {
    const root = configuredRoot();
    writeConfig(root, { agent: entry({ apiKeyEnv: ENV_NAME, allowedTools: ['team_send_message'], maxTurns: 3 }) });
    const board = boardFor(root);
    const lead = 'b3e42a88-1134-49ed-9f1a-dbc923092010';
    await bindNativeMember(board, { conversationId: lead, memberId: 'lead', role: 'lead' });
    expect(await boardLeadConversation(board)).toMatchObject({ conversation_id: lead });
    const events: WakeInput[] = [];
    const stream = controlledStream();
    const runtime = new ExternalRuntime({ policyText: 'Work on authorized tasks.', env: { [ENV_NAME]: BOUND_KEY },
      globalConfigPath: writeGlobalConfig({ trusted: entry({ apiKey: GLOBAL_KEY, apiKeyEnv: ENV_NAME }) }),
      streamFn: stream.streamFn, wakeWriter: async (event) => { events.push(event); } });
    runtimes.push(runtime);
    const member = await runtime.spawn(board, spawnArgs());
    await waitFor(() => stream.count() === 1, 'initial provider turn');
    expect(JSON.stringify(stream.contexts()[0])).toContain('team_send_message');
    const notice = runtime.wait(board, { timeoutSeconds: 4 });
    stream.toolCall({ toolName: 'team_send_message', args: { to: 'lead', message: 'Partial update ' + BOUND_KEY } });
    expect(await notice).toMatchObject({ reason: 'message', messages: [{ member_id: member.member_id, summary: 'Partial update [redacted]' }] });
    await waitFor(() => stream.count() === 2, 'tool result round');
    expect(events).toEqual([expect.objectContaining({ kind: 'message' })]);
    const active = await runtime.memberTranscript(board, member.member_id);
    expect(active.entries.flatMap((item) => item.blocks.map((block) => block.kind))).toEqual(expect.arrayContaining(['tool_call', 'tool_result']));
    stream.finish('Job complete ' + BOUND_KEY);
    await runtime.wait(board, { mode: 'all', timeoutSeconds: 4 });
    await expect.poll(() => events.map((event) => event.kind), { timeout: 2_000 }).toEqual(['message', 'completed']);
    expect(events).toEqual([
      { conversationId: lead, boardId: 'default', memberId: member.member_id, kind: 'message', summary: 'Partial update [redacted]' },
      { conversationId: lead, boardId: 'default', memberId: member.member_id, kind: 'completed', summary: 'Job complete [redacted]' },
    ]);
    const activity = await readBoardActivity(board.workspaceRoot, board.stateDir, board.boardId);
    expect(activity?.messages).toContainEqual(expect.objectContaining({ from: member.member_id, to: 'lead' }));
    await runtime.memberTranscript(board, member.member_id); // Flush writes before simulating a new process.
    const cold = runtimeFor(streamText('unused'));
    const page = await cold.memberTranscript(board, member.member_id, active.next_index, 10);
    expect(page.entries).toEqual([expect.objectContaining({ role: 'assistant', blocks: expect.arrayContaining([expect.objectContaining({ text: 'Job complete [redacted]' })]) })]);
  });

  it('surfaces a failed turn and keeps the member wakeable', async () => {
    const root = configuredRoot();
    const board = boardFor(root);
    const runtime = runtimeFor(streamText('', 'error', 'provider exploded'));
    const spawned = await runtime.spawn(board, spawnArgs());
    const snapshot = await waitForIdle(runtime, board, spawned.member_id);
    expect(snapshot.status).toBe('failed');
    expect(snapshot.last_error).toContain('provider exploded');
  });

  it('resets a stale last_error when a later conversation round starts', async () => {
    const root = configuredRoot();
    const board = boardFor(root);
    let round = 0;
    const streamFn: StreamFn = (_model, _context, options) => {
      round += 1;
      const stream = createAssistantMessageEventStream();
      const failed = round === 1;
      const message = failed
        ? assistantMessage('', 'error', 'provider exploded')
        : assistantMessage('Recovered reply.');
      const partial: AssistantMessage = { ...message, content: [], stopReason: 'pending' };
      stream.push({ type: 'start', partial });
      if (failed) stream.push({ type: 'error', reason: 'error', error: message });
      else stream.push({ type: 'done', reason: 'stop', message });
      stream.end(message);
      void options;
      return stream;
    };
    const runtime = runtimeFor(streamFn);
    const spawned = await runtime.spawn(board, spawnArgs());
    const failed = await waitForIdle(runtime, board, spawned.member_id);
    expect(failed.status).toBe('failed');
    expect(failed.last_error).toContain('provider exploded');

    // The next round succeeds: the failed round must not leave its error behind
    // in the status snapshot of a member that is now idle and healthy.
    await runtime.message(board, { memberId: spawned.member_id, message: 'Try again.' });
    const recovered = await waitForIdle(runtime, board, spawned.member_id);
    expect(recovered.status).toBe('idle');
    expect(recovered.last_error).toBeUndefined();
    expect(round).toBe(2);
    const runFiles = readdirSync(join(root, '.agent-team', 'default', 'external'));
    const lastRun = runFiles.sort().at(-1);
    expect(lastRun).toBeDefined();
    const lastEnd = readFileSync(join(root, '.agent-team', 'default', 'external', lastRun as string), 'utf8')
      .split(/\r?\n/u)
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .reverse()
      .find((line) => line.event === 'run_end');
    expect(lastEnd).toBeDefined();
    expect(lastEnd?.error).toBeUndefined();
  });

  it('refuses an inherit-mode write outside the write scopes of the claimed task', { timeout: 30000 }, async () => {
    const root = configuredRoot();
    const board = boardFor(root);
    const stream = controlledStream();
    const runtime = runtimeFor(stream.streamFn);
    mkdirSync(join(root, 'src', 'allowed'), { recursive: true });
    mkdirSync(join(root, 'src', 'other'), { recursive: true });
    // The configured model must allow the write, or the spawn narrows it away.
    // The scripted stream needs one turn per tool round plus a closing turn, so
    // the 4-turn default would end the round before every write is exercised.
    const turnLimit = entry({ apiKeyEnv: ENV_NAME, allowedTools: ['read_file', 'write_file'], maxTurns: 16 });
    writeConfig(root, { agent: turnLimit });
    const spawned = await runtime.spawn(board, spawnArgs({
      allowedTools: ['write_file'],
      streamFn: stream.streamFn,
    }));
    const memberId = spawned.member_id;
    await waitFor(() => stream.count() === 1, "the initial provider request");
    stream.finish("Ready.");
    await waitForIdle(runtime, board, memberId);

    // No claimed task: the member has no write scopes at all.
    const noTask = await callScripted(
      runtime,
      board,
      memberId,
      stream,
      'write_file',
      { path: 'src/other/untasked.txt', content: 'nope' },
    );
    expect(noTask.isError).toBe(true);
    expect(failureCodeOf(noTask)).toBe('TEAM_UNAUTHORIZED');
    expect(existsSync(join(root, 'src', 'other', 'untasked.txt'))).toBe(false);

    const task = await board.createTask({
      subject: 'Own src/allowed',
      description: 'Only the claimed owner may write inside src/allowed.',
      writeScopes: ['src/allowed'],
    });
    const claim = await board.updateTask({
      taskId: task.id,
      expectedRevision: task.revision,
      action: 'claim',
      caller: memberId,
    });
    expect('deleted' in claim).toBe(false);

    const outside = await callScripted(
      runtime,
      board,
      memberId,
      stream,
      'write_file',
      { path: 'src/other/blocked.txt', content: 'nope' },
    );
    expect(outside.isError).toBe(true);
    expect(failureCodeOf(outside)).toBe('TEAM_UNAUTHORIZED');
    expect(existsSync(join(root, 'src', 'other', 'blocked.txt'))).toBe(false);

    const inside = await callScripted(
      runtime,
      board,
      memberId,
      stream,
      'write_file',
      { path: 'src/allowed/ok.txt', content: 'inside' },
    );
    expect(inside.isError).toBeFalsy();
    expect(readFileSync(join(root, 'src', 'allowed', 'ok.txt'), 'utf8')).toBe('inside');

    // Code review #1: the inherit-mode guard must let this member write a handoff into
    // its own board artifact directory even though that path is outside write_scopes.
    const artifact = await callScripted(
      runtime,
      board,
      memberId,
      stream,
      'write_file',
      { path: '.agent-team/artifacts/default/summary.md', content: 'artifact handoff' },
    );
    expect(artifact.isError).toBeFalsy();
    expect(readFileSync(join(root, '.agent-team', 'artifacts', 'default', 'summary.md'), 'utf8'))
      .toBe('artifact handoff');

    // Another board's artifact directory remains outside the claimed write scopes.
    const otherBoard = await callScripted(
      runtime,
      board,
      memberId,
      stream,
      'write_file',
      { path: '.agent-team/artifacts/other/summary.md', content: 'nope' },
    );
    expect(otherBoard.isError).toBe(true);
    expect(failureCodeOf(otherBoard)).toBe('TEAM_UNAUTHORIZED');
    expect(existsSync(join(root, '.agent-team', 'artifacts', 'other', 'summary.md'))).toBe(false);
  });

  it('enforces the per-prompt turn limit', async () => {
    const root = tempRoot();
    writeConfig(root, { agent: entry({ apiKeyEnv: ENV_NAME, maxTurns: 1 }) });
    const board = boardFor(root);
    const runtime = runtimeFor(streamText('limited reply.'));
    await runtime.spawn(board, spawnArgs());
    const snapshot = await waitForIdle(runtime, board, 'ext:agent');
    expect(snapshot.status).toBe('idle');
    expect(snapshot.turn_count).toBe(1);
  });

  it('kills a member, keeps it visible and rejects later messages', async () => {
    const root = configuredRoot();
    const board = boardFor(root);
    const stream = controlledStream();
    const runtime = runtimeFor(stream.streamFn);
    const spawned = await runtime.spawn(board, spawnArgs());
    await waitFor(() => stream.count() === 1, 'the active provider stream');

    const killed = await runtime.kill(board, spawned.member_id);
    expect(stream.aborted()).toBe(true);
    expect(killed.status).toBe('killed');
    expect(killed.workspace_removed).toBe(false);
    const snapshot = (await runtime.status(board, spawned.member_id)) as MemberSnapshot;
    expect(snapshot.status).toBe('killed');

    const error = await captureError(runtime.message(board, { memberId: spawned.member_id, message: 'Are you there?' }));
    expect(error.code).toBe('TEAM_EXTERNAL_MEMBER_KILLED');
  });

  it('isolates boards and rejects unknown models, duplicate names and closed runtimes', async () => {
    const firstRoot = configuredRoot();
    const secondRoot = configuredRoot();
    const first = boardFor(firstRoot, 'default');
    const second = boardFor(secondRoot, 'default');
    const runtime = runtimeFor(streamText('board reply.'));

    const firstSpawn = await runtime.spawn(first, spawnArgs());
    await runtime.spawn(second, spawnArgs());
    await waitForIdle(runtime, first, firstSpawn.member_id);
    await waitForIdle(runtime, second, 'ext:agent');
    expect(((await runtime.status(first)) as { members: unknown[] }).members).toHaveLength(1);
    expect(((await runtime.status(second)) as { members: unknown[] }).members).toHaveLength(1);

    const duplicate = await captureError(runtime.spawn(first, spawnArgs()));
    expect(duplicate.code).toBe('TEAM_EXTERNAL_MEMBER_EXISTS');
    const unknownModel = await captureError(runtime.spawn(first, spawnArgs({ name: 'other', modelAlias: 'missing' })));
    expect(unknownModel.code).toBe('TEAM_EXTERNAL_MODEL_NOT_FOUND');

    await runtime.close();
    const closed = await captureError(runtime.spawn(first, spawnArgs({ name: 'after-close' })));
    expect(closed.code).toBe('TEAM_EXTERNAL_RUNTIME_CLOSED');
  });

  it('mounts run_command only when both the model and the spawn opt in', async () => {
    const root = tempRoot();
    writeConfig(root, { agent: entry({ apiKeyEnv: ENV_NAME, allowedTools: ['read_file', 'run_command'] }) });
    const board = boardFor(root);
    const runtime = runtimeFor(streamText('ok.'));

    const omitted = await runtime.spawn(board, spawnArgs());
    const omittedSnapshot = await waitForIdle(runtime, board, omitted.member_id);
    expect(omittedSnapshot.allowed_tools).toEqual(['read_file']);

    const explicit = await runtime.spawn(board, spawnArgs({ name: 'runner', allowedTools: ['run_command'] }));
    const explicitSnapshot = await waitForIdle(runtime, board, explicit.member_id);
    expect(explicitSnapshot.allowed_tools).toEqual(['run_command']);
  });

  it('lets exactly one Mock-LLM member win a concurrent CAS claim', async () => {
    const root = tempRoot();
    writeConfig(root, {
      worker_a: entry({ apiKeyEnv: ENV_NAME, maxTurns: 2 }),
      worker_b: entry({ apiKeyEnv: ENV_NAME, maxTurns: 2 }),
    });
    const board = boardFor(root);
    const created = await board.createTask({ subject: 'Race', description: 'Claim me exactly once.' });
    expect(created.revision).toBe(1);

    const claim = (): ScriptedToolCall => ({
      toolName: 'team_task_update',
      args: { task_id: created.id, expected_revision: created.revision, action: 'claim' } as JsonObject,
    });
    const scriptA = scriptedStream([claim(), { text: 'done a.' }]);
    const scriptB = scriptedStream([claim(), { text: 'done b.' }]);
    const runtime = runtimeFor((model, context, options) =>
      (model.name === 'worker_a' ? scriptA : scriptB)(model, context, options));

    const spawned = await Promise.all([
      runtime.spawn(board, spawnArgs({ name: 'worker_a', modelAlias: 'worker_a' })),
      runtime.spawn(board, spawnArgs({ name: 'worker_b', modelAlias: 'worker_b' })),
    ]);
    for (const member of spawned) await waitForIdle(runtime, board, member.member_id);

    const tasks = (await board.listTasks({})).tasks;
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.status).toBe('in_progress');
    expect(tasks[0]!.revision).toBe(2);
    expect(['ext:worker_a', 'ext:worker_b']).toContain(tasks[0]!.owner);

    const externalDir = join(root, '.agent-team', 'default', 'external');
    const toolEvents = readdirSync(externalDir)
      .flatMap((file) => readFileSync(join(externalDir, file), 'utf8').split('\n'))
      .filter((line) => line.length > 0)
      .map((line) => readJsonFromLine(line))
      .filter((event) => event.event === 'tool' && event.tool === 'team_task_update');
    expect(toolEvents).toHaveLength(2);
    expect(toolEvents.filter((event) => event.is_error === false)).toHaveLength(1);
    expect(toolEvents.filter((event) => event.is_error === true)).toHaveLength(1);
  });
});

function readJsonFromLine(line: string): Record<string, unknown> {
  const value = JSON.parse(line) as unknown;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected a JSON object line');
  return value as Record<string, unknown>;
}
