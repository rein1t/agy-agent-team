import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { compileFunction, constants as vmConstants } from 'node:vm';
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import type { FetchFunction } from '@earendil-works/pi-ai';
import { build, type BuildOptions, type BuildResult, type Plugin } from 'esbuild';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { ExternalProtocol } from '../src/external/config.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const modelEntry = fileURLToPath(new URL('../src/external/model-factory.ts', import.meta.url));
// Snapshot of the merged ListTools definitions. Normalize object key order, but
// preserve tool/enum order, defaults, annotations and all metadata.
const EAGER_TOOL_DIGEST = '2429922f59975dc4addad4941d9b4fb11c29a32e3ab0e74708ce14cf2ab4b7fb';
const protocols = [
  ['openai-completions', 'openai'], ['openai-responses', 'openai'],
  ['anthropic-messages', 'anthropic'], ['google-generative-ai', 'google'],
] as const satisfies readonly [ExternalProtocol, string][];

function moduleProbe(path: string): string | undefined {
  const name = path.replaceAll('\\', '/');
  const adapter = protocols.find(([protocol]) => name.endsWith(`/pi-ai/dist/api/${protocol}.js`));
  if (adapter) return `adapter:${adapter[0]}`;
  if (/\/openai\/index\.(mjs|js)$/u.test(name)) return 'sdk:openai';
  if (/\/@anthropic-ai\/sdk\/index\.(mjs|js)$/u.test(name)) return 'sdk:anthropic';
  if (/\/@google\/genai\/dist\/node\/index\.(mjs|cjs)$/u.test(name)) return 'sdk:google';
  if (/\/@modelcontextprotocol\/sdk\/dist\/esm\/server\/index\.js$/u.test(name)) return 'mcp-server';
  return /\/mcp-server\/src\/(?:.*\/)?(board-tools|member-tools|ui-tools|doctor|task-diff|worktree-merge|runtime|model-factory)\.ts$/u.exec(name)?.[1];
}

const startupProbes: Plugin = {
  name: 'batch4-startup-probes',
  setup({ onLoad }) {
    onLoad({ filter: /\.(?:[cm]?js|ts)$/ }, async ({ path }) => {
      const label = moduleProbe(path);
      const zodExport = /[\\/]zod[\\/]v4[\\/]core[\\/]json-schema-processors\.js$/u.test(path);
      const shared = /[\\/]src[\\/]tools[\\/]shared\.ts$/u.test(path);
      if (!label && !zodExport && !shared) return;
      let contents = await readFile(path, 'utf8');
      function instrument(before: string, after: string) {
        if (!contents.includes(before)) throw new Error(`Cold-start probe could not find ${before}`);
        contents = contents.replaceAll(before, after);
      }
      if (label) contents = `__batch4Hit(${JSON.stringify(label)});\n${contents}`;
      if (zodExport) instrument('function toJSONSchema(input, params) {', 'function toJSONSchema(input, params) { __batch4Hit("schema:json");');
      if (shared) instrument('ToolSchema.shape.inputSchema.parse(', '(__batch4Hit("schema:parse"), ToolSchema.shape.inputSchema).parse(');
      return { contents, loader: path.endsWith('.ts') ? 'ts' : 'js', resolveDir: dirname(path) };
    });
  },
};

let scratch: string;
let serverCode: string;
let modelCode: string;

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'batch4-mcp-'));
  const { nodeBuildOptions } = await import(new URL('../../scripts/build.mjs', import.meta.url).href) as {
    nodeBuildOptions(): BuildOptions & { write: false };
  };
  const options = nodeBuildOptions();
  const instrumented = { ...options, plugins: [...options.plugins ?? [], startupProbes] };
  function singleBundle(result: BuildResult<{ write: false }>) {
    expect(result.outputFiles).toHaveLength(1);
    expect(result.warnings).toEqual([]);
    return result.outputFiles[0]!.text;
  }
  [serverCode, modelCode] = (await Promise.all([
    build({ ...instrumented, entryPoints: ['mcp-server/src/index.ts'] }),
    build({ ...instrumented, stdin: { resolveDir: root, contents: `
      export { createExternalModel } from './mcp-server/src/external/model-factory.ts';
      export { normalizeContext } from '@earendil-works/pi-ai/utils/transcript';
    ` } }),
  ])).map(singleBundle) as [string, string];
}, 30_000);

afterAll(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

// IPC carries the in-memory CJS program and counters; stdin/stdout remain real
// MCP stdio (or one JSON line for the CLI). No built server is written to disk.
const CHILD = `
  let start;
  const hits = {};
  const hit = (label) => { hits[label] = (hits[label] ?? 0) + 1; };
  const stats = () => ({ hits, elapsed: performance.now() - start });
  process.once('message', ({ code, entry, args }) => {
    process.argv = [process.execPath, entry, ...args];
    const requireEntry = require('node:module').createRequire(entry);
    const module = { exports: {} };
    if (args.length === 0) {
      process.on('message', () => process.send(stats()));
      process.channel.unref();
    } else {
      process.once('beforeExit', () => process.send(stats()));
    }
    start = performance.now();
    new Function('require', 'module', 'exports', '__filename', '__dirname', '__batch4Hit', code)(
      requireEntry, module, module.exports, entry, require('node:path').dirname(entry), hit,
    );
  });
`;

type Stats = { hits: Record<string, number>; elapsed: number };

function launch(args: string[]) {
  const child = spawn(process.execPath, ['-e', CHILD], {
    cwd: scratch,
    env: { ...getDefaultEnvironment(), HOME: scratch, USERPROFILE: scratch },
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'], windowsHide: true,
  });
  const { stdin, stdout, stderr: errors } = child;
  if (!stdin || !stdout || !errors) {
    child.kill();
    throw new Error('Expected piped child stdio');
  }
  child.send({ code: serverCode, entry: join(scratch, 'index.js'), args });
  let stderr = '';
  errors.setEncoding('utf8').on('data', text => { stderr += text; });
  const deadline = setTimeout(() => child.kill(), 15_000).unref();
  child.once('close', () => clearTimeout(deadline));
  return { child, stdin, stdout, closed: once(child, 'close'), stderr: () => stderr };
}

function expectNoModels(hits: Stats['hits']) {
  expect(Object.keys(hits).filter(key => /^(adapter:|sdk:|model-factory$|runtime$)/u.test(key))).toEqual([]);
}

function expectNoSchemas(hits: Stats['hits']) {
  expect(hits['schema:json'] ?? 0).toBe(0);
  expect(hits['schema:parse'] ?? 0).toBe(0);
}

function digest(tools: Tool[]) {
  return createHash('sha256').update(JSON.stringify(tools, (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : value,
  )).digest('hex');
}

it('starts CLI and stdio without exporting schemas; caches the exact 62 schemas on first ListTools', async () => {
  const cli = launch(['--board', 'list', scratch, 'coldstart-cli']);
  let output = '';
  cli.stdout.setEncoding('utf8').on('data', text => { output += text; });
  let cliStats: Stats;
  try {
    const [[stats], [code]] = await Promise.all([once(cli.child, 'message'), cli.closed]);
    cliStats = stats as Stats;
    expect(cli.stderr()).toBe('');
    expect(code).toBe(0);
    expect(JSON.parse(output)).toMatchObject({ tasks: [], total: 0 });
    expect(output.trim().split(/\r?\n/u)).toHaveLength(1);
    expect(cliStats.hits['board-tools']).toBe(1);
    for (const name of ['mcp-server', 'member-tools', 'ui-tools', 'doctor', 'task-diff', 'worktree-merge']) {
      expect(cliStats.hits[name], name).toBeUndefined();
    }
    expectNoSchemas(cliStats.hits);
    expectNoModels(cliStats.hits);
  } finally {
    if (cli.child.exitCode === null) cli.child.kill();
  }

  const mcp = launch([]);
  const lines = createInterface({ input: mcp.stdout });
  const messages = lines[Symbol.asyncIterator]();
  let id = 0;
  async function rpc<T>(method: string, params?: object): Promise<T> {
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    const line = await messages.next();
    if (line.done) throw new Error(`MCP exited before ${method}: ${mcp.stderr()}`);
    const response = JSON.parse(line.value);
    expect(response).toMatchObject({ jsonrpc: '2.0', id });
    expect(response.error).toBeUndefined();
    return response.result as T;
  }
  async function stats() {
    const response = once(mcp.child, 'message');
    mcp.child.send('stats');
    return (await response)[0] as Stats;
  }
  try {
    await rpc('initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'batch4-probe', version: '1' },
    });
    mcp.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const started = await stats();
    expect(started.hits['mcp-server']).toBe(1);
    expectNoSchemas(started.hits);
    expectNoModels(started.hits);
    const board = { workspace_root: scratch, board_id: 'coldstart-mcp' };
    for (const name of ['team_task_list', 'team_plan_get']) {
      const result = await rpc<CallToolResult>('tools/call', { name, arguments: board });
      expect(result.isError).toBeUndefined();
    }
    for (const name of ['team_external_message', 'team_ui_doctor', 'team_ui_task_diff']) {
      const result = await rpc<CallToolResult>('tools/call', { name, arguments: {} });
      expect(result.isError).toBe(true);
    }
    const routed = await stats();
    expectNoSchemas(routed.hits);
    expectNoModels(routed.hits);
    expect(routed.hits.doctor).toBeUndefined();
    expect(routed.hits['task-diff']).toBeUndefined();

    const firstStart = performance.now();
    const first = await rpc<{ tools: Tool[] }>('tools/list');
    const firstMs = performance.now() - firstStart;
    const listed = await stats();
    expect(first.tools).toHaveLength(62);
    expect(new Set(first.tools.map(tool => tool.name)).size).toBe(62);
    expect(first.tools.filter(tool => (tool._meta?.ui as { visibility?: string[] } | undefined)?.visibility?.[0] === 'app')).toHaveLength(46);
    const summaryTools = new Map([['team_board_summary', 'model'], ['team_ui_board_summary', 'app']]);
    const switchModel = first.tools.find(tool => tool.name === 'team_ui_member_switch_model');
    expect(switchModel?.inputSchema.properties?.reasoning_effort).toEqual({
      type: 'string', enum: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
    });
    expect(switchModel?.inputSchema.required ?? []).not.toContain('reasoning_effort');
    expect(digest(first.tools)).toBe(EAGER_TOOL_DIGEST);
    for (const [name, visibility] of summaryTools) {
      expect(first.tools.find(tool => tool.name === name)).toMatchObject({
        annotations: { readOnlyHint: true }, _meta: { ui: { visibility: [visibility] } },
        inputSchema: { additionalProperties: false, properties: {
          format: { enum: ['handover', 'pr'] }, locale: { enum: ['zh-CN', 'en'] },
        } },
      });
    }
    expect(listed.hits['schema:json']).toBe(62);
    expect(listed.hits['schema:parse']).toBe(62);
    const secondStart = performance.now();
    const second = await rpc<{ tools: Tool[] }>('tools/list');
    const secondMs = performance.now() - secondStart;
    expect(second).toEqual(first);
    expect((await stats()).hits).toEqual(listed.hits);
    expectNoModels(listed.hits);

    mcp.stdin.end();
    expect((await mcp.closed)[0]).toBe(0);
    expect(mcp.stderr()).toBe('');
    console.info(`Cold-start comparison: --board ${cliStats.elapsed.toFixed(1)} ms (0 schemas); ` +
      `MCP initialize ${started.elapsed.toFixed(1)} ms (0 schemas); ` +
      `ListTools first ${firstMs.toFixed(1)} ms (62 conversions) vs cached ${secondMs.toFixed(1)} ms (0 additional).`);
  } finally {
    lines.close();
    if (mcp.child.exitCode === null) mcp.child.kill();
  }
}, 20_000);

type ModelExports = Pick<typeof import('../src/external/model-factory.js'), 'createExternalModel'> &
  Pick<typeof import('@earendil-works/pi-ai'), 'normalizeContext'>;

function loadModelBundle(hit: (label: string) => void) {
  const module = { exports: {} };
  compileFunction(modelCode, ['require', 'module', 'exports', '__filename', '__dirname', '__batch4Hit'], {
    filename: modelEntry, importModuleDynamically: vmConstants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
  })(createRequire(modelEntry), module, module.exports, modelEntry, dirname(modelEntry), hit);
  return module.exports as ModelExports;
}

function createModel({ createExternalModel }: ModelExports, protocol: ExternalProtocol) {
  return createExternalModel({
    alias: 'batch4-local', baseUrl: 'http://127.0.0.1:54321/v1', protocol,
    modelId: 'fixture', contextWindow: 4096, maxTokens: 128, maxTurns: 2, allowedTools: [],
  }, '');
}

it.each(protocols)('%s loads only its adapter and SDK for overlapping first requests', async (protocol, sdk) => {
  const hits: string[] = [];
  const entry = loadModelBundle(label => hits.push(label));
  const model = createModel(entry, protocol);
  const other = createModel(entry, protocol);
  const context = entry.normalizeContext({ messages: [{ role: 'user', content: 'test', timestamp: 0 }] });
  const providerHits = () => hits.filter(label => /^(adapter:|sdk:)/u.test(label)).sort();
  expect(providerHits()).toEqual([]);
  const request = vi.fn<FetchFunction>(async () => new Response('{"error":{"message":"fixture unavailable"}}', {
    status: 400, headers: { 'content-type': 'application/json' },
  }));
  const controller = new AbortController();
  const streams = [
    model.streamFn(model.model, context, { fetch: request, maxRetries: 0, signal: controller.signal }),
    model.streamFn(model.model, context, { fetch: request, maxRetries: 0 }),
    other.streamFn(other.model, context, { fetch: request, maxRetries: 0 }),
  ];
  controller.abort();
  const outcomes = await Promise.all(streams.map(async pending => {
    const stream = await pending;
    const types: string[] = [];
    for await (const event of stream) types.push(event.type);
    expect(types.at(-1)).toBe('error');
    return (await stream.result()).stopReason;
  }));
  expect(outcomes).toEqual(['aborted', 'error', 'error']);
  expect(request).toHaveBeenCalledTimes(2);
  const warm = model.streamFn(model.model, context, { fetch: request, maxRetries: 0 });
  expect('result' in warm).toBe(true);
  expect((await (await warm).result()).stopReason).toBe('error');
  expect(request).toHaveBeenCalledTimes(3);
  expect(providerHits()).toEqual([`adapter:${protocol}`, `sdk:${sdk}`]);
});

it('delivers a redacted terminal event if a lazy import fails', async () => {
  let loads = 0;
  const entry = loadModelBundle(label => {
    if (label === 'adapter:openai-completions') {
      loads++;
      throw new Error('private adapter import diagnostic');
    }
  });
  const model = createModel(entry, 'openai-completions');
  const context = entry.normalizeContext({ messages: [] });
  const fetch = vi.fn<FetchFunction>();
  await Promise.all(Array.from({ length: 2 }, async () => {
    const stream = await model.streamFn(model.model, context, { fetch });
    const first = await stream[Symbol.asyncIterator]().next();
    expect(first.value).toMatchObject({ type: 'error', reason: 'error' });
    expect(await stream.result()).toMatchObject({ stopReason: 'error', errorMessage: 'Could not load the external model adapter.' });
  }));
  expect(loads).toBe(1);
  expect(fetch).not.toHaveBeenCalled();
});
