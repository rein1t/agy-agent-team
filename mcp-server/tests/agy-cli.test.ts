import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeContext, type Api, type Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { agyAdapter as adapter, buildAgyChildEnv as childEnv, buildAgyCliArgs as args, resolveAgyBinary as resolveBinary } from "../src/external/cli/adapters/agy.js";
import { MAX_LINE } from "../src/external/cli/jsonl-stream.js";
import type { CliMember } from "../src/external/cli/prompt.js";
import { ConfiguredJsonError } from "../src/external/provider-diagnostic.js";
import { TeamError } from "../src/types.js";

const WINDOWS = process.platform === "win32";
const BIN = "AGENT_TEAM_AGY_BIN";
const model: Model<Api> = { id: "default", name: "fixture", api: adapter.protocol as Api, provider: "fixture", baseUrl: adapter.defaultBaseUrl,
  reasoning: adapter.supportsEffort, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 4096 };
const prompt = 'raw prompt\n雪 & < > % ! "quote"';
const context = normalizeContext({ messages: [{ role: "user", content: prompt, timestamp: 0 }] });
const init = { event: "init", conversation_id: "session-1" };
const result = { event: "result", usage: { input_tokens: 20, cache_read_tokens: 7, output_tokens: 6, thinking_tokens: 3 } };
const line = (value: unknown) => `console.log(${JSON.stringify(JSON.stringify(value))});`;
let root: string;
let file: string;
const capture = () => join(root, "capture.json");
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "agy-test-")); file = join(root, "fixture.mjs"); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function fake(body: string): void { writeFileSync(file, 'import fs from "node:fs";\n' + body); }
function fixture(...events: unknown[]): void {
  fake(`const stdin = fs.readFileSync(0, "utf8");
    fs.writeFileSync(${JSON.stringify(capture())}, JSON.stringify({ stdin, args: process.argv.slice(2) }));
    ${events.map(line).join("\n")}`);
}
function received() { return JSON.parse(readFileSync(capture(), "utf8")) as { stdin: string; args: string[] }; }
async function run(overrides: Partial<CliMember> = {}, signal?: AbortSignal, selected = model) {
  const session = vi.fn();
  const transcript = vi.fn();
  const modified = vi.fn();
  const member: CliMember = { cwd: root, env: { ...process.env, [BIN]: file }, name: "fixture", onSessionId: session,
    onTranscriptMessage: transcript, onModifiedFile: modified, ...overrides };
  const stream = await adapter.createStreamFn(selected, member)(selected, context, { signal });
  return { message: await stream.result(), member, session, transcript, modified };
}

it("resolves strict overrides, then absolute PATH", () => {
  const binary = join(root, WINDOWS ? "agy.exe" : "agy");
  writeFileSync(binary, ""); chmodSync(binary, 0o755);
  const env = { PATH: `"${root}"`, LOCALAPPDATA: root };
  expect(resolveBinary(env)).toBe(binary);
  expect(resolveBinary({ ...env, [BIN]: join(root, "missing") })).toBeUndefined();
  fake("");
  expect(resolveBinary({ ...env, [BIN]: file })).toBe(file);
  expect(resolveBinary({ PATH: "relative", LOCALAPPDATA: root })).toBeUndefined();
});

it("probes only --version and rejects empty, failed or missing binaries", async () => {
  const env = { ...process.env, [BIN]: file };
  fake('if (process.argv.slice(2).join() !== "--version") process.exit(1); console.log("1.2.3");');
  await expect(adapter.probe(env)).resolves.toBeUndefined();
  fake('console.log(" ");');
  await expect(adapter.probe(env)).rejects.toMatchObject({ category: "cli_unavailable" });
  fake('console.log("1.2.3"); console.error("private detail"); process.exit(9);');
  const failure = await adapter.probe(env).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(ConfiguredJsonError);
  expect(failure).toMatchObject({ category: "cli_unavailable", message: expect.not.stringContaining("private detail") });
  await expect(adapter.probe({ ...env, [BIN]: join(root, "missing") })).rejects.toMatchObject({ category: "cli_unavailable" });
  await expect(adapter.probe(env, AbortSignal.abort())).rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT" });
});

it("kills a stalled --version probe on its five-second timeout", async () => {
  fake("setInterval(() => {}, 1000);");
  await expect(adapter.probe({ ...process.env, [BIN]: file })).rejects.toMatchObject({ category: "timeout" });
});

it("discovers AGY models from stdout TSV, skipping noise and bounding the catalog", async () => {
  const rows = ["Fetching available models...", "--bad\tInvalid", "default\tDuplicate default", "gemini-fixture\t Gemini Fixture  ",
    "gemini-fixture\tDuplicate", "other-model\tOther Model", "model-with-control\tBad\u000b", ...Array.from({ length: 300 }, (_, i) => `m-${i}\tExtra`)];
  fake(`if (process.argv.slice(2).join() !== "models" || fs.readFileSync(0, "utf8")) process.exit(1);
    console.error("not-a-model\\tIgnore stderr"); console.log(${JSON.stringify(rows.join("\r\n"))});`);
  const models = await adapter.discoverModels({ ...process.env, [BIN]: file });
  expect(models.slice(0, 4)).toEqual([
    ...adapter.fallbackModels(), { id: "gemini-fixture", label: "Gemini Fixture", contextWindow: 1_000_000, maxTokens: 32_768 },
    { id: "other-model", label: "Other Model", contextWindow: 200_000, maxTokens: 32_768 },
    { id: "model-with-control", contextWindow: 200_000, maxTokens: 32_768 },
  ]);
  expect(models).toHaveLength(256);
  expect(models.at(-1)?.id).toBe("m-251");
});

it("rejects AGY shims and reports safe discovery failures, timeout and cancellation", async () => {
  const env = { ...process.env, [BIN]: file };
  for (const ext of [".cmd", ".bat"]) {
    const shim = join(root, "agy" + ext);
    writeFileSync(shim, "@echo would-be-shim"); chmodSync(shim, 0o755);
    await expect(adapter.discoverModels({ ...env, [BIN]: shim })).rejects.toMatchObject({ category: "cli_unavailable" });
  }
  await expect(adapter.discoverModels(env)).rejects.toMatchObject({ category: "cli_unavailable" });
  fake('console.error("private detail"); process.exit(9);');
  await expect(adapter.discoverModels(env)).rejects.toMatchObject({ category: "cli_unavailable", message: expect.not.stringContaining("private detail") });
  await expect(adapter.discoverModels(env, AbortSignal.abort("private detail"))).rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT" });
  fake("setInterval(() => {}, 1000);");
  await expect(adapter.discoverModels(env)).rejects.toMatchObject({ category: "timeout" });
});

it("validates target, model IDs, and fallback models", async () => {
  for (const host of ["127.0.0.1", "localhost", "[::1]"]) expect(() => adapter.assertTarget(host, {})).not.toThrow();
  expect(() => adapter.assertTarget("example.test", {})).toThrow(TeamError);
  expect(() => adapter.assertTarget("127.0.0.1", { apiKey: "" })).toThrow(TeamError);
  expect(() => adapter.assertTarget("127.0.0.1", { apiKeyEnv: "ENV" })).toThrow(TeamError);
  expect(() => adapter.assertModelId("provider/model@revision:1.2-3")).not.toThrow();
  for (const id of [null, "", "-f", "bad id", "model&command", "a".repeat(129)]) expect(() => adapter.assertModelId(id)).toThrow(TeamError);
  expect((await run({}, undefined, { ...model, id: "--unsafe" })).message.errorMessage).toContain("modelId");
  expect(adapter.fallbackModels().map(({ id }) => id)).toEqual(["default"]);
});

it("builds exact fresh writable and resumed read-only arguments", () => {
  expect(args({ prompt, modelId: "inherit", reasoningEffort: "off" })).toEqual(["--output-format", "stream-json", "--mode", "accept-edits", "-p", prompt]);
  expect(args({ prompt, modelId: "fixture-model", reasoningEffort: "minimal", readOnly: true, sessionId: "session-1" })).toEqual([
    "--output-format", "stream-json", "--model", "fixture-model", "--effort", "low", "--mode", "plan", "--resume", "session-1", "-p", prompt,
  ]);
  expect(args({ prompt, readOnly: true })).not.toContain("--disable-slash-commands");
});

it("allowlists child environment keys", () => {
  const allowed = { [BIN]: file, PATH: root };
  expect(childEnv({ ...allowed, OPENAI_API_KEY: "unrelated-fixture", GEMINI_API_KEY: "other-fixture" })).toEqual({ ...childEnv({}), ...allowed });
});

it("captures the session, passes raw prompt natively with empty stdin, and normalizes the stream", async () => {
  fixture(init, { event: "step_update", step: { type: "thinking", content: "checking" } },
    { event: "step_update", step: { type: "tool_call", name: "read_file", id: "tool-1", arguments: { path: "input" } } },
    { event: "step_update", step: { type: "tool_call", id: "tool-1", status: "running" } },
    { event: "step_update", step: { type: "tool_result", tool_id: "tool-1", output: "tool output" } },
    { event: "step_update", step: { type: "assistant_message", text: "old snapshot" } },
    { event: "step_update", step: { type: "assistant_message", text: "hello " } },
    { event: "step_update", step_type: "text_delta", delta: "world" }, result);
  const out = await run({ readOnly: true });
  expect(out.message).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "hello world" }],
    usage: { input: 13, cacheRead: 7, output: 6, totalTokens: 26 } });
  expect(out.member.sessionId).toBe("session-1");
  expect(out.session).toHaveBeenCalledExactlyOnceWith("session-1");
  const content = out.transcript.mock.calls.map(([message]) => message.content[0]);
  expect(content).toContainEqual({ type: "thinking", thinking: "checking" });
  expect(content).toContainEqual(expect.objectContaining({ type: "toolCall", name: "read_file", id: "tool-1" }));
  expect(content).toContainEqual({ type: "text", text: "tool output" });
  expect(received().stdin).toBe("");
  expect(received().args.at(-2)).toBe("-p");
  expect(received().args.at(-1)).toContain(prompt);
  expect((await run({ sessionId: "session-1", readOnly: true })).message.stopReason).toBe("stop");
  expect(received().args).toContain("--resume");
});

it("normalizes the AGY 1.6.4 plan-mode stream", async () => {
  const conversation_id = "59ea29c1-0000-4000-8000-000000000000";
  const step = { conversation_id, step_index: 2, step_type: "agent_response" };
  const usage = { input_tokens: 31124, output_tokens: 141, thinking_tokens: 139, cache_read_tokens: 0, total_tokens: 31265 };
  fixture({ event: "init", conversation_id, init: {} },
    { event: "step_update", step_update: { ...step, state: "ACTIVE", text_delta: "OK" } },
    { event: "step_update", step_update: { ...step, state: "DONE", text_delta: "\n", usage } },
    { event: "result", result: { conversation_id, status: "SUCCESS", response: "OK\n", duration_seconds: 10.66, num_turns: 1, usage } });
  const out = await run({ readOnly: true });
  expect(out.message).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "OK\n" }],
    usage: { input: 31124, output: 141, cacheRead: 0, totalTokens: 31265 } });
  expect(out.member.sessionId).toBe(conversation_id);
  expect(out.session).toHaveBeenCalledExactlyOnceWith(conversation_id);
});

it("assembles wrapped response snapshots and deltas when the result has no text", async () => {
  fixture({ event: "step_update", step_update: { step_type: "agent_response", response: "OK" } },
    { event: "step_update", step_update: { step_type: "agent_response", text_delta: "!" } },
    { event: "step_update", step_update: { step_type: "agent_response", text_delta: "\n" } },
    { event: "result", result: { conversation_id: "session-1", status: "SUCCESS", usage: { thinking_tokens: 3 } } });
  const out = await run({ readOnly: true });
  expect(out.message).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "OK!\n" }], usage: { output: 3, totalTokens: 3 } });
  expect(out.session).toHaveBeenCalledExactlyOnceWith("session-1");
});

it("fails on a nested terminal error without publishing a reply or session", async () => {
  fixture(init, { event: "result", result: { status: "FAILED", message: "terminal failure", response: "not a reply" } });
  const out = await run();
  expect(out.message).toMatchObject({ stopReason: "error", content: [], errorMessage: /terminal failure/u });
  expect(out.session).not.toHaveBeenCalled();
});

it("rejects a mismatched resume without publishing a session or reply", async () => {
  fixture(init, result);
  const out = await run({ sessionId: "different", readOnly: true });
  expect(out.message).toMatchObject({ stopReason: "error", content: [], errorMessage: /resumed a different/u });
  expect(out.session).not.toHaveBeenCalled();
});

it.each(["write_file", "ApplyPatch", "edit_file", "mcp__tool", "web_search", "run_command"])("fails closed on %s in reviewer mode", async name => {
  fixture(init, { event: "step_update", step: { type: "tool_call", tool: { name, id: "unsafe" } } }, result);
  const out = await run({ reviewer: true });
  expect(out.message).toMatchObject({ stopReason: "error", content: [], errorMessage: /read-only violation/u });
  expect(out.session).not.toHaveBeenCalled();
  expect(out.transcript).not.toHaveBeenCalled();
});

it("fails closed on tool calls inside the step_update wrapper", async () => {
  fixture(init, { event: "step_update", step_update: { step_type: "tool_call", tool_call: { name: "write_file", id: "unsafe" } } }, result);
  const out = await run({ reviewer: true });
  expect(out.message).toMatchObject({ stopReason: "error", content: [], errorMessage: /read-only violation/u });
  expect(out.session).not.toHaveBeenCalled();
  expect(out.transcript).not.toHaveBeenCalled();
});

it.each([false, true])("fails closed on malformed and oversized streams (readOnly=%s)", async readOnly => {
  for (const source of ['console.log("not JSON");', `console.log("x".repeat(${MAX_LINE + 1}));`]) {
    fake(`${line(init)} ${source} ${line(result)}`);
    const out = await run({ readOnly });
    expect(out.message).toMatchObject({ stopReason: "error", content: [], errorMessage: /invalid event stream/u });
    expect(out.session).not.toHaveBeenCalled();
  }
});

it("aborts a running child and waits for termination", async () => {
  fake(`fs.writeFileSync(${JSON.stringify(capture())}, String(process.pid)); setInterval(() => {}, 1000);`);
  const controller = new AbortController();
  const pending = run({}, controller.signal);
  try {
    const pid = await vi.waitFor(() => Number(readFileSync(capture(), "utf8")));
    expect(pid).toBeGreaterThan(0);
    controller.abort();
    expect((await pending).message).toMatchObject({ stopReason: "aborted", content: [] });
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
  } finally { controller.abort(); await pending; }
});

it("redacts failed stdout and stderr diagnostics", async () => {
  const credential = "fixture-opaque-credential";
  fake(`${line({ event: "error", error: { message: "stdout marker " + credential } })} console.error("stderr marker", ${JSON.stringify(credential)}); process.exitCode = 1;`);
  const { message } = await run({ redact: text => text.replaceAll(credential, "[redacted]") });
  expect(message.stopReason).toBe("error");
  expect(message.errorMessage).toContain("stdout marker [redacted]");
  expect(message.errorMessage).toContain("stderr marker [redacted]");
  expect(message.errorMessage).not.toContain(credential);
});

it.skipIf(!WINDOWS)("prefers the per-user install over PATH, including USERPROFILE fallback", () => {
  const local = join(root, "AppData", "Local");
  const dir = join(local, "agy", "bin");
  mkdirSync(dir, { recursive: true });
  const executable = join(dir, "agy.exe");
  writeFileSync(executable, "");
  writeFileSync(join(root, "agy.exe"), "");
  expect(resolveBinary({ PATH: root, LOCALAPPDATA: local })).toBe(executable);
  expect(resolveBinary({ PATH: root, USERPROFILE: root })).toBe(executable);
});

it("rejects a command shim before passing a prompt", async () => {
  const shim = join(root, "agy.cmd");
  writeFileSync(shim, "@echo not launched"); chmodSync(shim, 0o755);
  expect((await run({ env: { [BIN]: shim } })).message.errorMessage).toMatch(/requires a native executable/u);
});

it("prefers result text and clamps usage components independently", async () => {
  fixture(init, { event: "step_update", type: "assistant_message", text: "draft" }, { event: "result", result: { text: "final answer",
    usage: { input_tokens: 5, cache_read_tokens: 99, output_tokens: -8, thinking_tokens: 4 } } });
  expect((await run()).message).toMatchObject({ content: [{ type: "text", text: "final answer" }],
    usage: { input: 0, cacheRead: 5, output: 0, totalTokens: 5 } });
});
