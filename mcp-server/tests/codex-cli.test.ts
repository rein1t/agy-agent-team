import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createAssistantMessageEventStream, normalizeContext, type Message } from "@earendil-works/pi-ai";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discoverCodexModels } from "../src/external/cli/adapters/codex.js";
import { buildCodexChildEnv, buildCodexCliArgs, createCodexStreamFn, probeCodexBinary, resolveCodexBinary } from "../src/external/codex-cli-adapter.js";
import { loadModelRegistry } from "../src/external/config.js";
import { createExternalModel } from "../src/external/model-factory.js";
import {
  discoverModelProvider, listModelProviders, saveModelProvider, testModelProvider, type ProviderDraft,
} from "../src/external/provider-settings.js";
import { ExternalRuntime } from "../src/external/runtime.js";
import { MemberTranscript } from "../src/external/runtime-state.js";
import { TaskBoard } from "../src/task-board.js";
import { createToolContext } from "../src/tools/context.js";
import { registerUiTools } from "../src/tools/ui-tools.js";

const stub = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const log = (data) => fs.appendFileSync(path.join(__dirname, "calls.jsonl"), JSON.stringify({ ...data, env: process.env }) + "\n");
if (args[0] === "--version") {
  log({ args });
  console.log("codex-cli 0.179.0");
  process.exit(fs.existsSync(path.join(__dirname, "fail-version")) ? 1 : 0);
}
if (fs.existsSync(path.join(__dirname, "exit-before-stdin"))) {
  process.stderr.write("mock CLI failed before stdin: protected-value\n", () => process.exit(23));
  return;
}
const input = fs.readFileSync(0, "utf8");
const emit = row => console.log(JSON.stringify(row));
const item = (type, data = {}, phase = "completed") => emit({ type: "item." + phase, item: { type, ...data } });
if (input.endsWith("hang")) {
  const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(()=>{}, 15000)"], { stdio: "ignore" });
  log({ args, input, pid: process.pid, child: child.pid });
  emit({ type: "thread.started", thread_id: "thread-42" });
  item("command_execution", {}, "started");
  setTimeout(() => process.exit(1), 15000);
  return;
}
log({ args, input, cwd: process.cwd() });
if (input.endsWith("early")) item("file_change", { file_path: "too-early.ts" });
if (!input.endsWith("missing-id")) {
  const thread_id = input.endsWith("wrong-id") ? "thread-other" : input.endsWith("invalid-id") ? "--bad" : "thread-42";
  emit({ type: "thread.started", thread_id });
}
if (input.endsWith("surrogate-boundaries")) {
  emit({ type: "turn.failed", error: { message: "a".repeat(2047) + "😀" } });
  console.error("😀" + "b".repeat(4095));
  return;
}
if (input.endsWith("redact")) {
  emit({ type: "turn.failed", error: { message: "a".repeat(2040) + " protected-value" } });
  console.error("protected-value " + "b".repeat(4088));
  return;
}
if (input.endsWith("fail")) {
  emit({ type: "error", message: "Reconnecting... 1/5" });
  emit({ type: "turn.failed", error: { message: "request rejected" } });
  console.error("Authorization: Bearer secret1234567890");
  process.exitCode = 1;
  return;
}
if (input.endsWith("live steps")) {
  const secret = "fixture-private-437";
  item("reasoning", { summary: [{ text: "inspect " + secret }] });
  item("agent_message", { text: "checking " + secret });
  const command = { id: "cmd-1", command: "inspect-files " + secret };
  item("command_execution", command, "started");
  item("command_execution", { ...command, exit_code: 0,
    aggregated_output: "report-data Bearer abcdefghijklmnop " + "x".repeat(4038) + " " + secret + "y".repeat(5000) + " tail-data" });
  item("web_search", { id: "web-1", query: "lookup " + secret }, "started");
  item("web_search", { id: "web-1", result: "search result" });
  item("mcp_tool_call", { id: "mcp-1", server: "docs", tool: "find", arguments: { term: secret },
    status: "failed", error: { message: "lookup error " + secret } });
  item("assistant_message", { text: "preparing patch" });
  item("message", { text: "editing now" });
  item("file_change", { id: "edit-1" }, "started");
  item("file_change", { id: "edit-1", status: "completed", changes: [{ path: "inside.ts" }, { path: "../outside.ts" }] });
  const timer = setTimeout(() => process.exit(2), 10000);
  const wait = setInterval(() => {
    if (!fs.existsSync(path.join(__dirname, "release"))) return;
    clearInterval(wait);
    clearTimeout(timer);
    item("agent_message", { text: "final answer" });
    emit({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 80, output_tokens: 7 } });
  }, 20);
  return;
}
if (input.endsWith("rotation")) {
  const keys = "fixture-private-437 rotated-private-198";
  item("command", { command: "show " + keys, output: "report " + keys });
  item("agent_message", { text: "summary " + keys });
  emit({ type: "turn.completed" });
  return;
}
if (input.endsWith("deep payload")) {
  item("file_change", { status: { toString: null }, file_path: "valid.ts" });
  const deep = "[".repeat(20000) + "0" + "]".repeat(20000);
  console.log('{"type":"item.completed","item":{"type":"mcp_tool_call","arguments":' + deep + ',"result":' + deep + '}}');
  item("mcp_tool_call", { tool: "a".repeat(500), id: "b".repeat(500), arguments: Array(2000).fill("arg") });
}
if (input.endsWith("many calls") || input.endsWith("too many open")) {
  for (let i = 0; i < 513; i++) {
    item("command", { id: "c" + i, command: "ok" }, "started");
    if (input.endsWith("many calls")) item("command", { id: "c" + i, exit_code: 0 });
  }
}
if (input.endsWith("malformed")) console.log("not json");
if (input.endsWith("oversized-change")) item("file_change", { file_path: "not-reported.ts", padding: "x".repeat(1024 * 1024) });
if (input.endsWith("non-object")) console.log("[]");
if (input.endsWith("open")) item("command", { id: "unfinished" }, "started");
if (input.endsWith("error-event")) emit({ type: "error", message: "invalid request" });
if (input.endsWith("retry")) emit({ type: "error", message: "Reconnecting... 1/5" });
const violation = /violation (item|top-level) ([a-z_]+)$/.exec(input);
if (violation?.[1] === "item") item(violation[2], {}, "started");
if (violation?.[1] === "top-level") emit({ type: violation[2] });
const readOnly = args.includes('sandbox_mode="read-only"');
item("reasoning", {}, "started");
if (readOnly) item("reasoning", { text: "checked" });
if (!readOnly) {
  item("web_search");
  item("mcp_tool_call");
}
item("command_execution", {}, "started");
item("command_execution", { command: "status", exit_code: 0 });
if (!readOnly) item("file_change", { changes: [{ path: "src/a.ts" }, { path: "../outside.ts" }], file_path: path.resolve("b.ts") });
if (input.endsWith("bad-command")) item("command_execution", { exit_code: 1 });
if (!input.endsWith("no-reply")) {
  item("agent_message", { text: "progress" });
  item("agent_message", { text: input.startsWith("You are an independent") ? "APPROVED: ok" : "finished" });
}
item("agent_message", { text: "" });
if (input.endsWith("trailing command")) item("command", { id: "last", command: "check", exit_code: 1, output: "failed" });
if (input.endsWith("oversized")) console.log("x".repeat(1100000));
if (input.endsWith("stale")) item("command", { command: "status", exit_code: 0 });
if (input.endsWith("post-reasoning")) item("reasoning", { text: "checking" });
if (input.endsWith("bad-exit")) process.exitCode = 1;
const usage = input.endsWith("boundary")
  ? { input_tokens: 2, cached_input_tokens: 3, output_tokens: -1 }
  : { input_tokens: 10000, cached_input_tokens: 8500, output_tokens: 500 };
process.stdout.write(JSON.stringify({ type: "turn.completed", usage }));
`;

const allowedTools = ["read_file", "edit_file", "run_command"] as const;
const draft: ProviderDraft = {
  id: "codex-cli", displayName: "Codex CLI (本地)", protocol: "codex-cli", baseUrl: "http://127.0.0.1/codex-cli",
  models: [{ id: "default", alias: "local", contextWindow: 256, maxTokens: 64, allowedTools: [...allowedTools] },
    { id: "limited", alias: "limited", allowedTools: ["read_file", "edit_file"] },
    { id: "gpt-5.3-codex", alias: "high", reasoningEffort: "high" }],
};
const worker = { name: "worker", modelAlias: "local", rolePrompt: "Implement carefully", initialMessage: "first task", allowedTools };
const writableArgs = ["-c", 'sandbox_mode="workspace-write"', "-c", 'approval_policy="never"', "-c", "mcp_servers={}"];
const readOnlyArgs = ["-c", 'sandbox_mode="read-only"', "-c", 'approval_policy="never"', "-c", "mcp_servers={}", "-c", 'web_search="disabled"'];
let root: string;
let env: NodeJS.ProcessEnv;
let board: TaskBoard;
let runtime: ExternalRuntime;
let globalConfigPath: string;

function context() {
  return { workspaceRoot: root, home: root, env };
}

// Most runtime assertions concern turns, not the cached capability preflight.
function calls(includeVersion = false): { args: string[]; input: string; cwd: string; pid: number; child: number; env: NodeJS.ProcessEnv }[] {
  const file = join(root, "calls.jsonl");
  const log: ReturnType<typeof calls> = existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  return includeVersion ? log : log.filter(call => call.args[0] !== "--version");
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "codex cli test "));
  const script = join(root, "codex.cjs");
  writeFileSync(script, stub);
  env = { AGENT_TEAM_CODEX_BIN: script };
  globalConfigPath = join(root, "global.json");
  board = new TaskBoard({ workspaceRoot: root, boardId: "default" });
  runtime = new ExternalRuntime({ policyText: "API policy: team_task_get", home: root, env, globalConfigPath });
  await saveModelProvider(context(), "workspace", draft);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await runtime.close();
  await board.close();
  rmSync(root, { recursive: true, force: true });
});

function testStream(options: Partial<Parameters<typeof createCodexStreamFn>[1]> = {}, modelId?: string) {
  const registry = loadModelRegistry(root, { globalConfigPath, env });
  const { model: configured } = createExternalModel(registry.getModel("local"), registry.getApiKey("local"));
  const model = { ...configured, id: modelId ?? configured.id };
  const fn = createCodexStreamFn(model, { cwd: root, env, name: "worker", ...options });
  return (content: string | Message[]) => fn(model, normalizeContext({
    messages: typeof content === "string" ? [{ role: "user", content, timestamp: 0 }] : content,
  }));
}

describe("codex-cli", () => {
  it("publishes redacted steps on all journal pages before exit and appends the final answer once", async () => {
    writeFileSync(globalConfigPath, JSON.stringify({ models: { other: {
      protocol: "openai-completions", baseUrl: "https://example.invalid", modelId: "example", apiKey: "fixture-private-437",
    } } }));
    const { member_id } = await runtime.spawn(board, { ...worker, initialMessage: "private request live steps" });
    const record = runtime["boardState"](board).members.get(member_id)!;
    await expect.poll(() => record.modifiedFiles.has("inside.ts"), { timeout: 4000 }).toBe(true);
    const tail = await runtime.memberTranscriptTail(board, member_id);
    expect(record.agent?.state.isStreaming).toBe(true);
    expect(record.activityState).toBe("thinking");
    expect(record.usage.totalTokens).toBe(0);
    expect(record.cliSessionId).toBeUndefined();
    expect(record.transcriptDiverged).toBe(true);
    expect((await runtime.memberTranscript(board, member_id)).entries).toEqual(tail.entries);
    expect((await runtime.memberTranscriptBefore(board, member_id, tail.latest_index)).entries).toEqual(tail.entries.slice(0, -1));
    const blocks = tail.entries.flatMap(entry => entry.blocks);
    expect(blocks.map(block => block.kind)).toEqual([
      "text", "thinking", "text", "tool_call", "tool_result", "tool_call", "tool_result",
      "tool_call", "tool_result", "text", "text", "tool_call", "tool_result",
    ]);
    expect(blocks[1]!.text).toBe("inspect [redacted]");
    expect(blocks[2]!.text).toBe("checking [redacted]");
    expect(blocks[3]).toMatchObject({ id: "cmd-1", tool: "run_command", text: '{"command":"inspect-files [redacted]"}' });
    expect(blocks[4]).toMatchObject({ id: "cmd-1", tool: "run_command", text: expect.stringContaining("Exit code: 0\nreport-data Bearer [redacted]") });
    expect(blocks[4]!.truncated).toBe(true);
    expect(blocks[4]!.text.length).toBe(4096);
    expect(blocks[5]).toMatchObject({ id: "web-1", tool: "web_search", text: '{"query":"lookup [redacted]"}' });
    expect(blocks[6]).toMatchObject({ id: "web-1", text: "search result" });
    expect(blocks[7]).toMatchObject({ id: "mcp-1", tool: "docs/find", text: '{"term":"[redacted]"}' });
    expect(blocks[8]!.text).toContain("[error]");
    expect(blocks.slice(9, 11).map(block => block.text)).toEqual(["preparing patch", "editing now"]);
    expect(blocks[11]).toMatchObject({ id: "edit-1", tool: "edit_file", text: '{"files":["inside.ts"]}' });
    expect(blocks[12]!.text).toContain("completed\ninside.ts");
    expect(readFileSync(record.transcript.filePath, "utf8")).not.toMatch(/fixture-priv|abcdefghijklmnop|outside\.ts|tail-data/u);
    const activity = () => readFileSync(join(root, ".agent-team", "default", "activity.json"), "utf8");
    await expect.poll(activity, { timeout: 3000 }).toContain("edit_file");
    expect(activity()).not.toMatch(/private request|inspect-files|report-data|fixture-private|inside\.ts|editing now|docs\/find|lookup error/u);
    writeFileSync(join(root, "release"), "");
    const result = await runtime.wait(board, { timeoutSeconds: 4 });
    expect(result.members[0]).toMatchObject({ status: "idle", last_summary: "final answer", usage: { total_tokens: 107 } });
    const final = await runtime.memberTranscript(board, member_id, tail.next_index);
    expect(final.entries).toHaveLength(1);
    expect(final.entries[0]).toMatchObject({ role: "assistant", blocks: [{ kind: "text", text: "final answer" }] });
    expect(Date.parse(final.entries[0]!.at!)).toBeGreaterThanOrEqual(Date.parse(tail.entries.at(-1)!.at!));
    expect(record.agent?.state.messages.at(-1)).toMatchObject({ content: [{ type: "text", text: "final answer" }] });
  });

  it("keeps a reply already published before a trailing command exactly once", async () => {
    const { member_id } = await runtime.spawn(board, { ...worker, initialMessage: "trailing command" });
    const result = await runtime.wait(board, { timeoutSeconds: 4 });
    expect(result.members[0]).toMatchObject({ status: "idle", last_summary: "finished" });
    const { entries } = await runtime.memberTranscriptTail(board, member_id);
    const blocks = entries.flatMap(entry => entry.blocks);
    expect(blocks.filter(block => block.text === "finished")).toHaveLength(1);
    expect(blocks.slice(-2)).toMatchObject([
      { id: "last", kind: "tool_call", tool: "run_command" },
      { id: "last", kind: "tool_result", text: "[error]\nExit code: 1\nfailed" },
    ]);
  });

  it("writes the final reply if a failed progress batch was followed by a successful write", async () => {
    const store = new MemberTranscript(root, "default", "ext:worker", text => text);
    const reply = { role: "assistant", content: [{ type: "text", text: "final" }], timestamp: 1 };
    const writer = store as unknown as { writeChunk: () => Promise<void> };
    vi.spyOn(writer, "writeChunk").mockRejectedValueOnce(new Error("temporary write failure"));
    store.appendStep(reply, true);
    await expect(store.flush()).rejects.toThrow("temporary write failure");
    store.appendStep({ role: "assistant", content: [{ type: "thinking", thinking: "later" }] });
    await store.flush();
    await store.markPublished(reply);
    store.append([reply]);
    expect((await store.readTail()).entries.map(entry => entry.blocks[0]?.text)).toEqual(["later", "final"]);
  });

  it("recovers a user request behind several pages of tool results", async () => {
    const { member_id } = await runtime.spawn(board, worker);
    await runtime.wait(board, { timeoutSeconds: 4 });
    const record = runtime["boardState"](board).members.get(member_id)!;
    record.transcript.append(Array.from({ length: 220 }, (_, i) => ({
      role: "toolResult", toolCallId: "id-" + i, toolName: "run_command", isError: false,
      content: [{ type: "text", text: "tool noise" }], timestamp: Date.now(),
    })));
    const before = vi.spyOn(record.transcript, "readBefore");
    const prior = await runtime["recovery"]["loadResumeMessages"](record);
    expect(before).toHaveBeenCalledTimes(2);
    expect(prior.messages[0]).toMatchObject({
      role: "user", content: [{ type: "text", text: expect.stringContaining("User: first task") }],
    });
    expect(JSON.stringify(prior.messages)).not.toContain("tool noise");
  });

  it("keeps journal cursors monotonic while streaming after switching away from Codex", async () => {
    await saveModelProvider(context(), "workspace", {
      id: "api", displayName: "Local API", protocol: "openai-completions", baseUrl: "http://127.0.0.1/v1",
      models: [{ id: "other", alias: "other" }],
    });
    const { member_id } = await runtime.spawn(board, worker);
    await runtime.wait(board, { timeoutSeconds: 4 });
    const previous = await runtime.memberTranscriptTail(board, member_id);
    const record = runtime["boardState"](board).members.get(member_id)!;
    expect(previous.entries.length).toBeGreaterThan(record.agent!.state.messages.length);
    await runtime.switchModel(board, member_id, "other");
    const stream = createAssistantMessageEventStream();
    const next = vi.fn(() => stream);
    record.streamFn = next;
    await runtime.message(board, { memberId: member_id, message: "next request" });
    await expect.poll(() => next.mock.calls.length).toBe(1);
    expect(record.agent?.state.isStreaming).toBe(true);
    const live = await runtime.memberTranscript(board, member_id, previous.next_index);
    expect(live.entries).toMatchObject([{ index: previous.latest_index + 1, role: "user", blocks: [{ text: "next request" }] }]);
    expect((await runtime.memberTranscriptTail(board, member_id, 1)).entries).toEqual(live.entries);
    expect((await runtime.memberTranscriptBefore(board, member_id, live.next_index)).entries).toEqual(previous.entries);
    const last = record.agent!.state.messages.find(message => message.role === "assistant");
    if (last?.role !== "assistant") throw new Error("Missing Codex response");
    stream.end({ ...last, api: "openai-completions", model: "other", content: [{ type: "text", text: "next answer" }] });
    await runtime.wait(board, { timeoutSeconds: 4 });
    const after = await runtime.memberTranscript(board, member_id, live.next_index);
    expect(after.entries).toMatchObject([{ index: previous.latest_index + 2, role: "assistant", blocks: [{ text: "next answer" }] }]);
    await runtime.switchModel(board, member_id, "high");
    await runtime.message(board, { memberId: member_id, message: "continue here" });
    await runtime.wait(board, { timeoutSeconds: 4 });
    expect(calls().at(-1)!.input).toContain("user: next request\n\nassistant: next answer\n\ncontinue here");
    expect(calls().at(-1)!.input).not.toContain("team_task_get");
  });

  it("bounds and redacts prior context and continues from a trailing tool result", async () => {
    const run = testStream({ redact: text => text.replaceAll("private-value", "[redacted]") });
    const first = await (await run("initial")).result();
    const fresh = testStream({ redact: text => text.replaceAll("private-value", "[redacted]") });
    const result = await (await fresh([
      { role: "user", content: "omitted " + "x".repeat(14000) + " private-value", timestamp: 1 },
      first,
      { role: "toolResult", toolCallId: "cmd", toolName: "run_command", isError: false, timestamp: 2,
        content: [{ type: "text", text: "recent tool result private-value" }] },
    ])).result();
    expect(result.stopReason).toBe("stop");
    const prompt = calls().at(-1)!.input;
    expect(prompt.length).toBeLessThan(12500);
    expect(prompt).toContain("[redacted]\n\nassistant: finished");
    expect(prompt).toContain("Continue from the latest tool result:\nrecent tool result [redacted]");
    expect(prompt).not.toMatch(/omitted|private-value/u);
  });

  it("retains previous credential rules and redacts rotated credentials in streams, journals and summaries", async () => {
    const configure = (apiKey: string) => writeFileSync(globalConfigPath, JSON.stringify({ models: { other: {
      protocol: "openai-completions", baseUrl: "https://example.invalid", modelId: "example", apiKey,
    } } }));
    configure("fixture-private-437");
    // Instrument the real registry loads, keeping both rule sets and their behavior intact.
    const loadRegistry = runtime["loadRegistry"].bind(runtime);
    const loads: { redact: (text: string) => string; check: (text: string) => boolean }[] = [];
    const loader = runtime as unknown as { loadRegistry: typeof loadRegistry };
    vi.spyOn(loader, "loadRegistry").mockImplementation((state, workspaceRoot) => {
      const registry = loadRegistry(state, workspaceRoot);
      const redact = vi.fn(state.redact);
      const check = vi.fn(registry.containsConfiguredCredential);
      state.redact = redact;
      loads.push({ redact, check });
      return { ...registry, containsConfiguredCredential: check };
    });
    const { member_id } = await runtime.spawn(board, worker);
    await runtime.wait(board, { timeoutSeconds: 4 });
    const record = runtime["boardState"](board).members.get(member_id)!;
    const redact = record.redact;
    const expectActiveLoads = (...active: number[]) => {
      for (const load of loads) {
        vi.mocked(load.redact).mockClear();
        vi.mocked(load.check).mockClear();
      }
      expect(redact("ordinary text")).toBe("ordinary text");
      expect(record.containsConfiguredCredential("ordinary text")).toBe(false);
      for (const [index, load] of loads.entries()) {
        expect(load.redact).toHaveBeenCalledTimes(Number(active.includes(index)));
        expect(load.check).toHaveBeenCalledTimes(Number(active.includes(index)));
      }
    };
    await runtime.switchModel(board, member_id, "other");
    await runtime.switchModel(board, member_id, "high");
    expect(loads).toHaveLength(3);
    expectActiveLoads(0);

    configure("rotated-private-198");
    await runtime.switchModel(board, member_id, "high");
    await runtime.switchModel(board, member_id, "high");
    expect(loads).toHaveLength(5);
    expectActiveLoads(0, 3);
    const secrets = "fixture-private-437 rotated-private-198";
    expect(redact(secrets)).toBe("[redacted] [redacted]");
    for (const secret of secrets.split(" ")) expect(record.containsConfiguredCredential(secret)).toBe(true);
    await runtime.message(board, { memberId: member_id, message: "rotation" });
    const result = await runtime.wait(board, { timeoutSeconds: 4 });
    expect(result.members[0]?.last_summary).toBe("summary [redacted] [redacted]");
    await record.transcript.flush();
    const lines = readFileSync(record.transcript.filePath, "utf8");
    expect(lines).toContain("report [redacted] [redacted]");
    expect(lines).not.toMatch(/fixture-private|rotated-private/u);
    const log = record.runFile!;
    log.append({ event: "diagnostic", message: secrets });
    await log.close();
    expect(readFileSync(log.path, "utf8")).toContain('"message":"[redacted] [redacted]"');
  });

  it("accepts fetch, test and save through the MCP app's bound model settings dispatch", async () => {
    for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]) vi.stubEnv(key, root);
    const defaultCodexHome = join(root, ".codex");
    mkdirSync(defaultCodexHome);
    writeFileSync(join(defaultCodexHome, "models_cache.json"), JSON.stringify({ models: [{ slug: "cached-model", visibility: "list" }] }));
    const server = new Server({ name: "codex-settings", version: "1" });
    vi.spyOn(server, "getClientCapabilities").mockReturnValue({ extensions: { "io.modelcontextprotocol/ui": {} } });
    const tools = createToolContext(server, false);
    const { dispatchUiTool } = registerUiTools({ ...tools, providerEnv: env });
    const signal = new AbortController().signal;
    try {
      const opened = await dispatchUiTool("team_ui_open", { workspace_root: root }, signal);
      const args = { scope: "workspace", view_token: opened._meta?.view_token, draft };
      const call = async (action: string) => (await dispatchUiTool("team_ui_models_" + action, args, signal)).structuredContent;
      expect((await call("fetch"))?.models).toMatchObject([{ id: "default" }, { id: "cached-model" }]);
      expect(await call("test")).toMatchObject({ ok: true, modelCount: 2 });
      expect(await call("save")).toMatchObject({ providers: [{ id: "codex-cli", protocol: "codex-cli" }] });
      expect(calls(true).map(call => call.args)).toEqual([["--version"], ["--version"]]);
    } finally {
      await tools.closeBoards();
      await server.close();
    }
  });

  it("filters credentials and unrelated variables for both probe and exec", async () => {
    const allowed = { CODEX_HOME: root, LANG: "C", LC_ALL: "C", https_proxy: "http://localhost:8888",
      NO_PROXY: "localhost", Path: root, TEMP: root, COMMANDCODEX_CODEX_BIN: env.AGENT_TEAM_CODEX_BIN };
    const injectedHome = process.platform === "win32"
      ? { USERPROFILE: homedir(), LOCALAPPDATA: join(homedir(), "AppData", "Local") } : { HOME: homedir() };
    const denied = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "XAI_API_KEY", "DEEPSEEK_API_KEY", "GEMINI_API_KEY", "OTHER_SECRET"];
    Object.assign(env, allowed);
    for (const key of denied) env[key] = "must-not-leak";
    expect(buildCodexChildEnv(env)).toEqual({ ...allowed, ...injectedHome, AGENT_TEAM_CODEX_BIN: env.AGENT_TEAM_CODEX_BIN });
    await testModelProvider(context(), "workspace", draft);
    expect((await (await testStream()("hello")).result()).stopReason).toBe("stop");
    expect(calls(true)).toHaveLength(2);
    for (const call of calls(true)) {
      expect(call.env).toMatchObject({ ...allowed, ...injectedHome });
      for (const key of denied) expect(call.env).not.toHaveProperty(key);
    }
  });

  it("uses the read-only sandbox for default tools even without a role lock", async () => {
    const { member_id } = await runtime.spawn(board, { ...worker, modelAlias: "high" });
    await runtime.wait(board, { timeoutSeconds: 4 });
    const record = runtime["boardState"](board).members.get(member_id)!;
    expect(record.readOnly).toBe(false);
    expect(record.allowedTools).toEqual(["read_file"]);
    expect(calls()[0]!.args.slice(-(readOnlyArgs.length + 2))).toEqual([...readOnlyArgs, "--skip-git-repo-check", "-"]);
  });

  it("rejects write access without shell opt-in before spawn or switch changes a member", async () => {
    const invalid = { code: "TEAM_INVALID_ARGUMENT", message: expect.stringMatching(/run_command/u) };
    await expect(runtime.spawn(board, { ...worker, allowedTools: ["read_file", "edit_file"] })).rejects.toMatchObject(invalid);
    expect(runtime["boardState"](board).members.size).toBe(0);
    const { member_id } = await runtime.spawn(board, worker);
    await runtime.wait(board, { timeoutSeconds: 4 });
    const record = runtime["boardState"](board).members.get(member_id)!;
    const original = record.streamFn;
    await expect(runtime.switchModel(board, member_id, "limited")).rejects.toMatchObject(invalid);
    expect(record.modelAlias).toBe("local");
    expect(record.allowedTools).toEqual(allowedTools);
    expect(record.streamFn).toBe(original);
    expect(calls()).toHaveLength(1);
  });

  it("protects global protocol identity even for the same keyless URL", async () => {
    const global = { id: "api", displayName: "HTTP", protocol: "openai-responses", baseUrl: draft.baseUrl,
      models: [{ id: "default", alias: "LOCAL" }] };
    await saveModelProvider(context(), "global", global);
    await expect(saveModelProvider(context(), "workspace", draft)).rejects.toThrow(/cannot override protocol/u);
    await expect(discoverModelProvider(context(), "workspace", draft)).rejects.toThrow(/cannot override protocol/u);
    const config = join(root, ".gemini", "config", "agent-team", "models.json");
    expect(() => loadModelRegistry(root, { globalConfigPath: config, env })).toThrow(/cannot override protocol/u);
    expect(calls()).toEqual([]);
  });

  it.each([{ baseUrl: "https://remote.invalid" }, { apiKey: "forbidden" }, { apiKeyEnv: "OPENAI_API_KEY" }])(
    "rejects non-local or credentialed Codex entries in drafts and storage (%#)", async change => {
      await expect(saveModelProvider(context(), "workspace", { ...draft, ...change })).rejects.toThrow(/codex-cli/u);
      const model = { modelId: "default", protocol: draft.protocol, baseUrl: draft.baseUrl, ...change };
      writeFileSync(join(root, ".agent-team", "models.json"), JSON.stringify({ models: { local: model } }));
      expect(() => loadModelRegistry(root, { globalConfigPath, env })).toThrow(/codex-cli/u);
      expect(() => listModelProviders(context(), "workspace")).toThrow(/codex-cli/u);
    },
  );

  it("commits only successful thread IDs and keeps the known thread after a resume mismatch", async () => {
    const onThreadId = vi.fn();
    const run = testStream({ onThreadId });
    for (const input of ["fail", "bad-exit", "missing-id", "invalid-id"]) {
      expect((await (await run(input)).result()).stopReason).toBe("error");
    }
    expect(onThreadId).not.toHaveBeenCalled();
    expect((await (await run("ok")).result()).stopReason).toBe("stop");
    expect(calls().every(call => !call.args.includes("resume"))).toBe(true);
    expect((await (await run("wrong-id")).result()).errorMessage).toMatch(/different thread/u);
    expect(onThreadId.mock.calls).toEqual([["thread-42"]]);
    expect((await (await run("missing-id")).result()).stopReason).toBe("stop");
    expect(calls().at(-1)!.args.slice(-2)).toEqual(["thread-42", "-"]);
  });

  it("blocks all side effects from mismatched threads and unconfirmed fresh threads", async () => {
    const effects = { onTranscriptMessage: vi.fn(), onActivity: vi.fn(), onModifiedFile: vi.fn() };
    const resume = testStream({ threadId: "thread-42", ...effects });
    expect((await (await resume("wrong-id")).result()).errorMessage).toMatch(/different thread/u);
    const fresh = testStream(effects);
    expect((await (await fresh("missing-id")).result()).stopReason).toBe("error");
    for (const callback of Object.values(effects)) expect(callback).not.toHaveBeenCalled();
    expect((await (await fresh("early")).result()).stopReason).toBe("stop");
    expect(effects.onModifiedFile).not.toHaveBeenCalledWith("too-early.ts");
    expect(effects.onModifiedFile).toHaveBeenCalledWith("src/a.ts");
  });

  it("contains malformed statuses and bounds deep and wide structured tool payloads", async () => {
    const onTranscriptMessage = vi.fn();
    const run = testStream({ onTranscriptMessage });
    expect((await (await run("deep payload")).result()).stopReason).toBe("stop");
    const steps = onTranscriptMessage.mock.calls.map(([message]) => message);
    expect(steps[1].content[0].text).toBe("completed\nvalid.ts");
    expect(steps[3].content[0].text).toContain("[truncated]");
    expect(steps[4].content[0].name).toHaveLength(128);
    expect(steps[4].content[0].id).toHaveLength(128);
    expect(steps[4].content[0].arguments.length).toBeLessThanOrEqual(512);
  });

  it("stops the process tree and returns a controlled error when a stream callback throws", async () => {
    const run = testStream({ onActivity: () => { throw new Error("callback failed"); } });
    const result = await (await run("hang")).result();
    expect(result).toMatchObject({ stopReason: "error", errorMessage: "callback failed" });
    const { pid, child } = calls()[0]!;
    for (const id of [pid, child]) {
      await expect.poll(() => {
        try { process.kill(id, 0); return true; } catch { return false; }
      }).toBe(false);
    }
  });

  it("releases completed calls, caps concurrent calls and accepts a recovered retry", async () => {
    const run = testStream({ reviewer: true });
    expect((await (await run("You are an independent reviewer many calls")).result()).stopReason).toBe("stop");
    expect((await (await run("You are an independent reviewer too many open")).result()).errorMessage).toMatch(/too many open/iu);
    expect((await (await run("You are an independent reviewer retry")).result()).stopReason).toBe("stop");
    expect(calls()[0]!.args).toEqual(["exec", "--json", ...readOnlyArgs, "--skip-git-repo-check", "-"]);
  });

  it("passes intact context and sends all pending user messages once, in order", async () => {
    const { member_id } = await runtime.spawn(board, worker);
    await runtime.wait(board, { timeoutSeconds: 4 });
    const record = runtime["boardState"](board).members.get(member_id)!;
    const agent = record.agent!;
    expect(await runtime["metering"].transformContext(record, agent.state.messages)).toBe(agent.state.messages);
    await agent.prompt([
      { role: "user", content: "first queued", timestamp: 1 },
      { role: "user", content: [{ type: "text", text: "second: " }, { type: "text", text: "details" }], timestamp: 2 },
    ]);
    expect(calls().map(call => call.input).slice(1)).toEqual(["first queued\n\nsecond: details"]);
  });

  it.each(["oversized", "bad-command", "no-reply", "malformed", "non-object",
    "open", "error-event", "stale", "post-reasoning"])(
    "rejects missing or unreliable reviewer verdicts (%s)", async reason => {
      const onThreadId = vi.fn();
      const run = testStream({ reviewer: true, readOnly: true, onThreadId });
      const result = await (await run("You are an independent reviewer " + reason)).result();
      expect(result).toMatchObject({ stopReason: "error", content: [], errorMessage: expect.stringMatching(/review failed/u) });
      expect(onThreadId).not.toHaveBeenCalled();
    },
  );

  it("redacts diagnostics before cutting the failure prefix and stderr tail", async () => {
    const run = testStream({ redact: text => text.replaceAll("protected-value", "[redacted]") });
    const result = await (await run("redact")).result();
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("[redact");
    expect(result.errorMessage).not.toMatch(/protect|d-value/u);
  });

  it("does not split surrogate pairs at the failure and stderr truncation boundaries", async () => {
    const result = await (await testStream()("surrogate-boundaries")).result();
    expect(result.errorMessage?.split("\n").slice(1)).toEqual(["a".repeat(2047), "b".repeat(4095)]);
  });

  it.each([false, true])("isolates global MCP by default for fresh and resumed turns (modern flags: %s)", modernFlags => {
    mkdirSync(join(root, ".git"));
    for (const threadId of [undefined, "thread-42"]) {
      const options = { cwd: root, threadId, capabilities: { modernFlags } };
      const prefix = threadId ? ["exec", "resume", "--json"] : ["exec", "--json"];
      const suffix = threadId ? [threadId, "-"] : ["-"];
      const sandboxArgs = (mode: string) => modernFlags && !threadId ? ["--sandbox", mode] : ["-c", `sandbox_mode="${mode}"`];
      const approvalArgs = ["-c", 'approval_policy="never"'];
      const writable = [...prefix, ...sandboxArgs("workspace-write"), ...approvalArgs];
      expect(buildCodexCliArgs(options)).toEqual([...writable, "-c", "mcp_servers={}", ...suffix]);
      expect(buildCodexCliArgs({ ...options, allowGlobalMcp: true })).toEqual([...writable, ...suffix]);
      expect(buildCodexCliArgs({ ...options, readOnly: true, allowGlobalMcp: true })).toEqual([
        ...prefix, ...sandboxArgs("read-only"), ...approvalArgs, "-c", "mcp_servers={}",
        ...(modernFlags ? ["--web-search", "disabled"] : ["-c", 'web_search="disabled"']), ...suffix,
      ]);
    }
  });

  it.each([["1", true], [" 1 ", true], ["true", false]] as const)(
    "only enables writable global MCP for the value 1 (received %j)", async (setting, allowGlobalMcp) => {
      env.AGENT_TEAM_CODEX_ALLOW_GLOBAL_MCP = setting;
      expect((await (await testStream()("hello")).result()).stopReason).toBe("stop");
      expect(calls()[0]!.args).toEqual([
        "exec", "--json", ...(allowGlobalMcp ? writableArgs.slice(0, -2) : writableArgs), "--skip-git-repo-check", "-",
      ]);
      for (const call of calls(true)) expect(call.env).not.toHaveProperty("AGENT_TEAM_CODEX_ALLOW_GLOBAL_MCP");
    },
  );

  it.each([
    ["off", undefined], ["low", "low"], ["medium", "medium"], ["high", "high"], ["xhigh", "xhigh"], ["max", "xhigh"],
  ] as const)("maps the %s reasoning effort to the CLI override", (effort, expected) => {
    mkdirSync(join(root, ".git"));
    expect(buildCodexCliArgs({ cwd: root, reasoningEffort: effort })).toEqual([
      "exec", "--json", ...(expected ? ["-c", `model_reasoning_effort="${expected}"`] : []), ...writableArgs, "-",
    ]);
  });

  it.each([
    ["item", "file_change"], ["item", "patch"], ["top-level", "apply_patch"], ["item", "mcp_tool_call"], ["item", "web_search"],
  ])(
    "fails closed on %s %s for both read-only members and reviewers", async (shape, kind) => {
      for (const mode of [{ readOnly: true }, { reviewer: true }]) {
        const effects = { onThreadId: vi.fn(), onModifiedFile: vi.fn(), onTranscriptMessage: vi.fn() };
        const result = await (await testStream({ ...mode, ...effects })(`violation ${shape} ${kind}`)).result();
        expect(result).toMatchObject({ stopReason: "error", content: [], errorMessage: expect.stringMatching(/read-only violation/u) });
        for (const callback of Object.values(effects)) expect(callback).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["oversized-change", "malformed", "non-object"])(
    "rejects an invalid stream before publishing a read-only reply or saving the thread (%s)", async reason => {
      const effects = { onThreadId: vi.fn(), onModifiedFile: vi.fn(), onPublishedReply: vi.fn(), onTranscriptMessage: vi.fn() };
      const run = testStream({ readOnly: true, ...effects });
      const result = await (await run(reason)).result();
      expect(result).toMatchObject({ stopReason: "error", content: [], errorMessage: expect.stringMatching(/invalid event stream/u) });
      expect(effects.onThreadId).not.toHaveBeenCalled();
      expect(effects.onModifiedFile).not.toHaveBeenCalled();
      expect(effects.onPublishedReply).not.toHaveBeenCalled();
      expect(effects.onTranscriptMessage.mock.calls.some(([message]) =>
        message.role === "assistant" && message.content.some((block: { type: string }) => block.type === "text"))).toBe(false);
      expect((await (await run("retry normally")).result()).stopReason).toBe("stop");
      expect(calls().map(call => call.args[0])).toEqual(["exec", "exec"]);
      expect(calls()[1]!.args).not.toContain("resume");
      expect(effects.onThreadId.mock.calls).toEqual([["thread-42"]]);
    },
  );

  it("allows reasoning and command events but ignores the global MCP opt-in in the read-only sandbox", async () => {
    env.AGENT_TEAM_CODEX_ALLOW_GLOBAL_MCP = "1";
    const onTranscriptMessage = vi.fn();
    const result = await (await testStream({ readOnly: true, onTranscriptMessage })("inspect only")).result();
    expect(result.stopReason).toBe("stop");
    expect(calls()[0]!.args).toEqual(["exec", "--json", ...readOnlyArgs, "--skip-git-repo-check", "-"]);
    expect(onTranscriptMessage.mock.calls.map(([message]) => message.content[0])).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "thinking", thinking: "checked" }),
      expect.objectContaining({ type: "toolCall", name: "run_command" }),
    ]));
  });

  it("drains redacted stderr and reports the real exit when the CLI does not read a large prompt", async () => {
    writeFileSync(join(root, "exit-before-stdin"), "");
    const run = testStream({ redact: text => text.replaceAll("protected-value", "[redacted]") });
    const result = await (await run("x".repeat(1024 * 1024))).result();
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("Codex CLI turn failed (exit 23)\nmock CLI failed before stdin: [redacted]");
    expect(result.errorMessage).not.toContain("protected-value");
  });

  it.skipIf(process.platform !== "win32")("round-trips a Windows .cmd shim without using a workspace cmd.exe", async () => {
    const shim = join(root, "codex wrapper.cmd");
    writeFileSync(shim, `@"${process.execPath}" "%~dp0codex.cjs" %*\r\n`);
    writeFileSync(join(root, "cmd.exe"), "Not a Windows executable");
    env.AGENT_TEAM_CODEX_BIN = shim;
    env.PATH = root;
    env.COMSPEC = join(root, "cmd.exe");
    await probeCodexBinary(env);
    const result = await (await testStream({ reasoningEffort: "max", readOnly: true }, "gpt-5.3-codex")("hello")).result();
    expect(result).toMatchObject({ stopReason: "stop" });
    expect(calls(true).map(call => call.args)).toEqual([
      ["--version"], ["exec", "--json", "-m", "gpt-5.3-codex", "-c", 'model_reasoning_effort="xhigh"', ...readOnlyArgs, "--skip-git-repo-check", "-"],
    ]);
  });

  it.skipIf(process.platform !== "win32")("does not fall back to interpreter lookup without an absolute System32 file", async () => {
    const shim = join(root, "codex wrapper.cmd");
    writeFileSync(shim, `@"${process.execPath}" "%~dp0codex.cjs" %*\r\n`);
    mkdirSync(join(root, "System32", "cmd.exe"), { recursive: true });
    vi.stubEnv("SYSTEMROOT", root);
    vi.stubEnv("WINDIR", "relative-windows");
    env.AGENT_TEAM_CODEX_BIN = shim;
    const result = await (await testStream()("hello")).result();
    expect(result).toMatchObject({ stopReason: "error", errorMessage: "Unable to locate Windows System32 cmd.exe." });
    expect(calls()).toEqual([]);
  });

  it.each(['a"b', "two words", " o3", "o3\n", "-m", "a&b", "a|b", "a<b", "a>b", "a^b", "a%b", "a!b"])(
    "rejects unsafe model IDs before saving, loading, or launching (%j)", async modelId => {
      await expect(saveModelProvider(context(), "workspace", { ...draft, models: [{ id: modelId }] })).rejects.toThrow();
      const result = await (await testStream({}, modelId)("hello")).result();
      expect(result).toMatchObject({ stopReason: "error", errorMessage: expect.stringMatching(/modelId/u) });
      expect(calls(true)).toEqual([]);
      writeFileSync(join(root, ".agent-team", "models.json"), JSON.stringify({ models: { local: {
        modelId, protocol: draft.protocol, baseUrl: draft.baseUrl,
      } } }));
      expect(() => loadModelRegistry(root, { globalConfigPath, env })).toThrow(/modelId/u);
    },
  );

  it("skips invalid candidates without breaking the provider list", () => {
    expect(resolveCodexBinary({ AGENT_TEAM_CODEX_BIN: "bad\0path" })).toBeUndefined();
    const broken = { LOCALAPPDATA: "bad\0path", PATH: join(root, "bad\0path") };
    expect(listModelProviders({ ...context(), env: broken }, "workspace").providers).toHaveLength(1);
  });

  it("starts keyless, meters cached input and resumes the same thread with only the new user text", async () => {
    const { member_id } = await runtime.spawn(board, { ...worker, maxCostUsd: 0.01 });
    const record = runtime["boardState"](board).members.get(member_id)!;
    const first = await runtime.wait(board, { timeoutSeconds: 4 });
    expect(first.members[0]).toMatchObject({
      protocol: "codex-cli", status: "idle", last_summary: "finished", cost_estimable: true,
      usage: { input: 1500, cache_read: 8500, output: 500, total_tokens: 10500, cost: { total: 0 } },
    });
    expect(record.cliSessionId).toBe("thread-42");
    expect(record.costUnmeasurable).toBe(false);
    expect(record.agent?.state.tools).toEqual([]);
    expect(record.allowedTools.length).toBeGreaterThan(0);
    expect(record.modifiedFiles).toEqual(new Set(["src/a.ts", "b.ts"]));
    expect(record.activityLogs).toEqual(expect.arrayContaining([
      expect.objectContaining({ state: "thinking" }), expect.objectContaining({ state: "reading", tool: "web_search" }),
      expect.objectContaining({ state: "reading", tool: "mcp_tool_call" }),
      expect.objectContaining({ state: "running_cmd", tool: "run_command" }),
      expect.objectContaining({ state: "coding", tool: "edit_file" }),
    ]));
    const next = "继续检查\n" + "a".repeat(2048);
    await runtime.message(board, { memberId: member_id, message: next });
    const second = await runtime.wait(board, { timeoutSeconds: 4 });
    expect(second.members[0]).toMatchObject({ status: "idle", usage: { total_tokens: 21000 } });
    expect(record.compactionCount).toBe(0);
    const log = calls();
    expect(log).toHaveLength(2);
    expect(log[0]!.args).toEqual(["exec", "--json", ...writableArgs, "--skip-git-repo-check", "-"]);
    expect(log[0]!.input).toBe("Member: worker\nImplement carefully\nWorkspace: " + log[0]!.cwd
      + "\nStay inside this workspace and respect task write scopes.\nAllowed tools: read_file, edit_file, run_command\n\nfirst task");
    expect(log[1]).toMatchObject({ args: ["exec", "resume", "--json", ...writableArgs, "--skip-git-repo-check", "thread-42", "-"], input: next });
  });

  it.each([[undefined, "high"], ["medium", "medium"]] as const)(
    "refreshes read-only Codex bindings and reasoning when switching from HTTP (effort: %s)", async (effort, expected) => {
      await saveModelProvider(context(), "workspace", {
        id: "api", displayName: "Local API", protocol: "openai-completions", baseUrl: "http://127.0.0.1/v1",
        models: [{ id: "other", alias: "other" }],
      });
      const { member_id } = await runtime.spawn(board, { ...worker, readOnly: true });
      await runtime.wait(board, { timeoutSeconds: 4 });
      expect(calls()[0]!.args).toEqual(["exec", "--json", ...readOnlyArgs, "--skip-git-repo-check", "-"]);
      expect(calls()[0]!.input).toContain("Read-only");
      const record = runtime["boardState"](board).members.get(member_id)!;
      await runtime.switchModel(board, member_id, "other", { reasoningEffort: "low" });
      expect(record.agent?.state.tools.length).toBeGreaterThan(0);
      const switched = await runtime.switchModel(board, member_id, "high", effort === undefined ? undefined : { reasoningEffort: effort });
      expect(record.turnEffort).toBe(expected);
      expect(record.agent?.state.thinkingLevel).toBe(expected);
      if (effort === undefined) expect(switched).not.toHaveProperty("reasoning_effort");
      else expect(switched).toMatchObject({ previous_reasoning_effort: "low", reasoning_effort: effort });
      await runtime.message(board, { memberId: member_id, message: "check again" });
      await runtime.wait(board, { timeoutSeconds: 4 });
      expect(calls()[1]!.args).toEqual(["exec", "--json", "-m", "gpt-5.3-codex", "-c", `model_reasoning_effort="${expected}"`,
        ...readOnlyArgs, "--skip-git-repo-check", "-"]);
      expect(record.agent?.state.tools).toEqual([]);
    },
  );

  it("passes the original independent review prompt to a read-only reviewer and records its verdict", async () => {
    env.AGENT_TEAM_CODEX_ALLOW_GLOBAL_MCP = "1";
    const task = await board.createTask({ subject: "Inspect", description: "Inspect the patch.", caller: "lead",
      reviewModel: "local", maxReviewRounds: 1 });
    const author = { taskId: task.id, caller: "ext:worker", callerRole: "member" } as const;
    const claimed = await board.updateTask({ ...author, action: "claim", expectedRevision: task.revision });
    await board.updateTask({ ...author, action: "complete", expectedRevision: claimed.revision, output: "done" });
    expect((await runtime.recoverReviewTasks(board)).redispatched).toEqual([task.id]);
    await expect.poll(async () => (await board.getTask({ taskId: task.id })).review_verdict, { timeout: 4000 }).toBe("approved");
    expect(await board.getTask({ taskId: task.id, includeReviewText: true })).toMatchObject({ accepted: true, review_output: "APPROVED: ok" });
    expect(calls()[0]!.input).toMatch(/^You are an independent Fresh-Context Reviewer/u);
    expect(calls()[0]!.args).toEqual(["exec", "--json", ...readOnlyArgs, "--skip-git-repo-check", "-"]);
  });

  it("reports activity before completion and kills the CLI and its child on abort", async () => {
    const { member_id } = await runtime.spawn(board, { ...worker, initialMessage: "hang" });
    const record = runtime["boardState"](board).members.get(member_id)!;
    await expect.poll(() => record.activityState, { timeout: 3000 }).toBe("running_cmd");
    const agent = record.agent!;
    const { pid, child } = calls()[0]!;
    expect((await runtime.kill(board, member_id)).status).toBe("killed");
    expect(agent.state.messages.at(-1)).toMatchObject({ stopReason: "aborted" });
    for (const id of [pid, child]) {
      expect(id).toBeGreaterThan(0);
      await expect.poll(() => {
        try { process.kill(id, 0); return true; } catch { return false; }
      }).toBe(false);
    }
  });

  it("probes only --version for discovery and testing, and reports missing or broken installations", async () => {
    const request = vi.fn();
    const preset = listModelProviders(context(), "workspace").presets.find(row => row.id === "codex-cli")!;
    expect(preset).toMatchObject({ displayName: draft.displayName, protocol: draft.protocol, baseUrl: draft.baseUrl });
    expect(preset.apiKeyEnv).toBeUndefined();
    env.CODEX_HOME = root;
    const { models } = await discoverModelProvider(context(), "workspace", draft, undefined, request);
    expect(models).toEqual(preset.models);
    expect(models.map(model => model.id)).toEqual(["default"]);
    expect(await testModelProvider(context(), "workspace", draft, undefined, request)).toEqual({ ok: true, modelCount: 1 });
    expect(calls(true).map(call => call.args)).toEqual([["--version"], ["--version"]]);
    writeFileSync(join(root, "fail-version"), "");
    const diagnostic = { code: "TEAM_PROVIDER_REQUEST_FAILED", details: { category: "cli_unavailable" } };
    await expect(testModelProvider(context(), "workspace", draft, undefined, request)).rejects.toMatchObject(diagnostic);
    env.AGENT_TEAM_CODEX_BIN = join(root, "absent");
    await expect(discoverModelProvider(context(), "workspace", draft, undefined, request)).rejects.toMatchObject(diagnostic);
    expect(request).not.toHaveBeenCalled();
  });

  it("maps Codex cache rows, preferring listed models and dropping hidden or invalid rows", async () => {
    env.CODEX_HOME = root;
    writeFileSync(join(root, "models_cache.json"), JSON.stringify({ models: [
      { slug: "gpt-cached", display_name: "Non-listed duplicate" },
      { slug: "--bad", visibility: "list" }, { slug: "hidden", visibility: "hide" }, { slug: "default" }, null,
      { slug: "gpt-cached", display_name: "GPT Cached", visibility: "list", context_window: 500_000, default_reasoning_level: "medium" },
      { slug: "gpt-other", context_window: 12_000_000, default_reasoning_level: "unknown" },
      { slug: "gpt-max", default_reasoning_level: "max" },
    ] }));
    expect((await discoverModelProvider(context(), "workspace", draft)).models).toEqual([
      { id: "default", label: "Inherit ~/.codex/config.toml", contextWindow: 200_000, maxTokens: 32_768 },
      { id: "gpt-cached", label: "GPT Cached", contextWindow: 500_000, reasoningEffort: "medium" },
      { id: "gpt-other" }, { id: "gpt-max", reasoningEffort: "max" },
    ]);
    expect(calls(true).map(call => call.args)).toEqual([["--version"]]);
  });

  it("falls back for malformed, oversized or multiply linked Codex cache files", async () => {
    env.CODEX_HOME = root;
    const cacheFile = join(root, "models_cache.json");
    const catalogIds = async () => (await discoverModelProvider(context(), "workspace", draft)).models.map(({ id }) => id);
    writeFileSync(cacheFile, "{not JSON}");
    expect(await catalogIds()).toEqual(["default"]);
    writeFileSync(cacheFile, JSON.stringify({ models: [{ slug: "must-not-read" }] }));
    const hardlink = join(root, "hardlink.json");
    linkSync(cacheFile, hardlink);
    expect(await catalogIds()).toEqual(["default"]);
    rmSync(hardlink);
    // Keep the oversized cache valid JSON using trailing whitespace.
    const extraBytes = 2 * 1024 * 1024 + 1 - readFileSync(cacheFile).length;
    const payload = readFileSync(cacheFile, "utf8");
    writeFileSync(cacheFile, payload + " ".repeat(extraBytes));
    expect(await catalogIds()).toEqual(["default"]);
  });

  it("falls back for a symlinked Codex cache file", async ({ skip }) => {
    env.CODEX_HOME = root;
    const target = join(root, "target.json");
    writeFileSync(target, JSON.stringify({ models: [{ slug: "must-not-read" }] }));
    try {
      symlinkSync(target, join(root, "models_cache.json"), "file");
    } catch (error) {
      if (!["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      skip("File symlinks are unavailable on this host.");
      return;
    }
    expect((await discoverModelProvider(context(), "workspace", draft)).models.map(({ id }) => id)).toEqual(["default"]);
  });

  it.runIf(process.platform === "win32")("accepts a junction for CODEX_HOME but rejects a junction at models_cache.json", async () => {
    const targetDir = join(root, "cache-target");
    mkdirSync(targetDir);
    writeFileSync(join(targetDir, "models_cache.json"), JSON.stringify({ models: [{ slug: "junction-model", visibility: "list" }] }));

    const junctionHome = join(root, "junction-home");
    symlinkSync(targetDir, junctionHome, "junction");
    const redirected = await discoverCodexModels({ ...env, CODEX_HOME: junctionHome });
    expect(redirected.map(({ id }) => id)).toEqual(["default", "junction-model"]);

    const regularHome = join(root, "regular-home");
    mkdirSync(regularHome);
    symlinkSync(targetDir, join(regularHome, "models_cache.json"), "junction");
    const rejected = await discoverCodexModels({ ...env, CODEX_HOME: regularHome });
    expect(rejected.map(({ id }) => id)).toEqual(["default"]);
  });

  it.runIf(process.platform === "win32")("resolves Windows overrides before PATH, then falls back to the Codex Desktop cache", () => {
    const pathDir = join(root, "path-bin");
    const pathExe = join(pathDir, "codex.exe");
    const cacheExe = join(root, "OpenAI", "Codex", "bin", "cached-version", "codex.exe");
    const explicitExe = join(root, "explicit-codex.exe");
    const commandCodexExe = join(root, "commandcodex.exe");
    mkdirSync(pathDir);
    mkdirSync(dirname(cacheExe), { recursive: true });
    for (const file of [pathExe, cacheExe, explicitExe, commandCodexExe]) writeFileSync(file, "");

    const lookupEnv = { PATH: pathDir, LOCALAPPDATA: root };
    const overrides = { ...lookupEnv, COMMANDCODEX_CODEX_BIN: commandCodexExe };
    const stale = join(root, "stale.exe");
    expect(resolveCodexBinary({ ...overrides, AGENT_TEAM_CODEX_BIN: explicitExe })).toBe(explicitExe);
    expect(resolveCodexBinary({ ...overrides, AGENT_TEAM_CODEX_BIN: stale })).toBeUndefined();
    expect(resolveCodexBinary(overrides)).toBe(commandCodexExe);
    expect(resolveCodexBinary({ ...lookupEnv, COMMANDCODEX_CODEX_BIN: stale })).toBe(pathExe);
    expect(resolveCodexBinary(lookupEnv)).toBe(pathExe);
    expect(resolveCodexBinary({ ...lookupEnv, PATH: root })).toBe(cacheExe);
  });

  it("resolves explicit binaries, falls back on stale COMMANDCODEX_CODEX_BIN, and respects an ancestor Git checkout", () => {
    const file = env.AGENT_TEAM_CODEX_BIN!;
    expect(resolveCodexBinary({ COMMANDCODEX_CODEX_BIN: file })).toBe(file);
    expect(resolveCodexBinary({ COMMANDCODEX_CODEX_BIN: join(root, "stale-codex"), PATH: dirname(file) })).toBe(
      resolveCodexBinary({ PATH: dirname(file) }),
    );
    expect(resolveCodexBinary({ AGENT_TEAM_CODEX_BIN: join(root, "stale-codex"), PATH: dirname(file) })).toBeUndefined();
    if (process.platform === "win32") expect(resolveCodexBinary({ agent_team_codex_bin: file })).toBe(file);
    mkdirSync(join(root, ".git"));
    expect(buildCodexCliArgs({ cwd: join(root, "src"), modelId: "inherit", reasoningEffort: "off" })).toEqual(["exec", "--json", ...writableArgs, "-"]);
  });

  it("streams final text, clamps negative usage, and redacts failed turns", async () => {
    const run = testStream();
    const stream = await run("boundary");
    const events = [];
    for await (const event of stream) events.push(event.type);
    expect(events).toEqual(["start", "text_start", "text_delta", "text_end", "done"]);
    const usage = (await stream.result()).usage;
    expect(usage).toMatchObject({ input: 0, cacheRead: 2, output: 0, totalTokens: 2 });
    expect(usage.input + usage.cacheRead + usage.output).toBe(usage.totalTokens);
    const error = await (await run("fail")).result();
    expect(error.stopReason).toBe("error");
    expect(error.errorMessage).toContain("request rejected");
    expect(error.errorMessage).toContain("[redacted]");
    expect(error.errorMessage).not.toMatch(/secret123|Reconnecting/u);
  });
});
