import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeContext, type Api, type Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { geminiAdapter as adapter, buildGeminiChildEnv as childEnv, buildGeminiCliArgs as args, resolveGeminiBinary as resolveBinary, GEMINI_STDIN_PROMPT } from "../src/external/cli/adapters/gemini.js";
import { MAX_LINE } from "../src/external/cli/jsonl-stream.js";
import type { CliMember } from "../src/external/cli/prompt.js";
import { ConfiguredJsonError } from "../src/external/provider-diagnostic.js";
import { TeamError } from "../src/types.js";

const WINDOWS = process.platform === "win32";
const BIN = "AGENT_TEAM_GEMINI_BIN";
const model: Model<Api> = { id: "default", name: "fixture", api: adapter.protocol as Api, provider: "fixture", baseUrl: adapter.defaultBaseUrl,
  reasoning: adapter.supportsEffort, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 4096 };
const prompt = 'raw prompt\n雪 & < > % ! "quote"';
const context = normalizeContext({ messages: [{ role: "user", content: prompt, timestamp: 0 }] });
const init = { type: "init", session_id: "session-1" };
const result = { type: "result", status: "success", stats: { input_tokens: 20, cached: 7, output_tokens: 9 } };
const line = (value: unknown) => `console.log(${JSON.stringify(JSON.stringify(value))});`;
let root: string;
let file: string;
const capture = () => join(root, "capture.json");
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "gemini-test-")); file = join(root, "fixture.mjs"); });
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
  const binary = join(root, WINDOWS ? "gemini.exe" : "gemini");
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

it("discovers Gemini models from JSON using only the fixed catalog arguments", async () => {
  const rows = [null, { modelId: "--bad" }, { id: "default" },
    { modelId: "gemini-fixture-customtools", id: "ignored", displayName: "Gemini Fixture", contextLimits: { inputTokens: 1_048_576, outputTokens: 65_536 } },
    { id: "gemini-fixture-customtools", name: "duplicate" },
    { id: "gemini-other", name: "Other", contextLimits: { inputTokens: 1024, outputTokens: 2048 } },
    { id: "gemini-unknown", contextLimits: { inputTokens: 20_000_000, outputTokens: -1 } }];
  fake(`if (process.argv.slice(2).join() !== "models,-o,json" || fs.readFileSync(0, "utf8")) process.exit(1);
    if (process.env.GEMINI_CLI_TRUST_WORKSPACE !== "true") process.exit(55);
    console.error("Startup diagnostic"); console.log(${JSON.stringify(JSON.stringify(rows, null, 2))});`);
  const env = { ...process.env, [BIN]: file };
  await expect(adapter.discoverModels(env)).resolves.toEqual([
    ...adapter.fallbackModels(), { id: "gemini-fixture-customtools", label: "Gemini Fixture", contextWindow: 1_048_576, maxTokens: 65_536 },
    { id: "gemini-other", label: "Other", contextWindow: 1024 }, { id: "gemini-unknown" },
  ]);
  fake('console.log("not a JSON array");');
  await expect(adapter.discoverModels(env)).resolves.toEqual(adapter.fallbackModels());
});

it("keeps Gemini discovery failure, timeout and cancellation diagnostics fixed", async () => {
  const env = { ...process.env, [BIN]: file };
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
  expect(args({ modelId: "inherit", reasoningEffort: "off" })).toEqual(["-o", "stream-json", "--approval-mode", "yolo", "-p", GEMINI_STDIN_PROMPT]);
  expect(args({ modelId: "fixture-model", reasoningEffort: "minimal", readOnly: true, sessionId: "session-1" })).toEqual([
    "-o", "stream-json", "-m", "fixture-model", "--approval-mode", "plan", "--resume", "session-1", "-p", GEMINI_STDIN_PROMPT,
  ]);
  expect(args({ readOnly: true, reasoningEffort: "max" })).not.toContain("--sandbox");
  expect(args({ readOnly: true })).not.toContain("");
});

it("allowlists child environment keys", () => {
  const allowed = { [BIN]: file, PATH: root, GEMINI_API_KEY: "fixture-credential", GOOGLE_GENAI_USE_VERTEXAI: "true",
    GOOGLE_APPLICATION_CREDENTIALS: root, GOOGLE_CLOUD_PROJECT: "project", google_cloud_location: "region" };
  expect(childEnv({}).GEMINI_CLI_TRUST_WORKSPACE).toBe("true");
  expect(childEnv({ ...allowed, GEMINI_CLI_TRUST_WORKSPACE: "false", OPENAI_API_KEY: "unrelated-fixture", GOOGLE_CLOUDY: "not a matching prefix" }))
    .toEqual({ ...childEnv({}), ...allowed, GEMINI_CLI_TRUST_WORKSPACE: "true" });
});

it("captures the session, passes the actual prompt via stdin, and normalizes deltas", async () => {
  fixture(init, { type: "message", role: "assistant", thought: true, content: "checking" },
    { type: "tool_use", tool_name: "read_file", tool_id: "tool-1", parameters: { path: "input" } },
    { type: "tool_result", tool_id: "tool-1", status: "success", output: "tool output" },
    { type: "message", role: "user", content: "ignore echo" },
    { type: "message", role: "assistant", delta: true, content: "hello " },
    { type: "message", role: "assistant", delta: true, content: "world" }, result);
  const out = await run({ readOnly: true });
  expect(out.message).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "hello world" }],
    usage: { input: 13, cacheRead: 7, output: 9, totalTokens: 29 } });
  expect(out.member.sessionId).toBe("session-1");
  expect(out.session).toHaveBeenCalledExactlyOnceWith("session-1");
  const content = out.transcript.mock.calls.map(([message]) => message.content[0]);
  expect(content).toContainEqual({ type: "thinking", thinking: "checking" });
  expect(content).toContainEqual(expect.objectContaining({ type: "toolCall", name: "read_file", id: "tool-1" }));
  expect(content).toContainEqual({ type: "text", text: "tool output" });
  expect(received().stdin).toContain(prompt);
  expect(received().args.slice(-2)).toEqual(["-p", GEMINI_STDIN_PROMPT]);
  expect(received().args).not.toContain(prompt);
  expect((await run({ sessionId: "session-1", readOnly: true })).message.stopReason).toBe("stop");
  expect(received().args).toContain("--resume");
});

it("rejects a mismatched resume without publishing a session or reply", async () => {
  fixture(init, result);
  const out = await run({ sessionId: "different", readOnly: true });
  expect(out.message).toMatchObject({ stopReason: "error", content: [], errorMessage: /resumed a different/u });
  expect(out.session).not.toHaveBeenCalled();
});

it.each(["write_file", "replace", "save_memory", "mcp_tool", "google_web_search", "web_fetch", "run_shell_command"])("fails closed on %s in reviewer mode", async name => {
  fixture(init, { type: "tool_use", tool_name: name, tool_id: "unsafe" }, result);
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
  fake(`${line({ type: "error", error: { message: "stdout marker " + credential + " true" } })} console.error("stderr marker", process.env.GEMINI_API_KEY); process.exitCode = 1;`);
  const { message } = await run({ env: { ...process.env, [BIN]: file, GEMINI_API_KEY: credential, GOOGLE_GENAI_USE_VERTEXAI: "true" } });
  expect(message.stopReason).toBe("error");
  expect(message.errorMessage).toContain("stdout marker [redacted] true");
  expect(message.errorMessage).toContain("stderr marker [redacted]");
  expect(message.errorMessage).not.toContain(credential);
});

it.skipIf(!WINDOWS)("runs a Windows shim with the static argument intact and actual prompt on stdin", async () => {
  fixture(init, { type: "message", role: "assistant", content: "full answer" }, result);
  const dir = join(root, "install with spaces");
  mkdirSync(dir);
  const shim = join(dir, "gemini.cmd");
  writeFileSync(shim, `@"${process.execPath}" "${file}" %*\r\n`);
  const out = await run({ env: { ...process.env, [BIN]: shim }, readOnly: true });
  expect(out.message).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "full answer" }] });
  expect(received().args).toEqual(args({ readOnly: true }));
  expect(received().stdin).toContain(prompt);
});

it("does not publish a pre-tool draft as the final review", async () => {
  fixture(init, { type: "message", role: "assistant", content: "draft" },
    { type: "tool_use", tool_name: "read_file", tool_id: "read-1", parameters: { file_path: "file.ts" } },
    { type: "tool_result", tool_id: "read-1", status: "success", output: "contents" }, result);
  const out = await run({ reviewer: true });
  expect(out.message).toMatchObject({ stopReason: "error", content: [], errorMessage: /missing final reply/u });
  expect(out.session).not.toHaveBeenCalled();
});

it("reports successful workspace edits with fallback input stats", async () => {
  fixture(init, { type: "tool_use", tool_id: "edit-1", tool_name: "write_file", parameters: { file_path: "file.ts" } },
    { type: "tool_result", tool_id: "edit-1", status: "success", modified_files: ["file.ts", "../outside.ts"] },
    { ...result, stats: { input: 8, cached: -4, output_tokens: -1 } });
  const out = await run();
  expect(out.message).toMatchObject({ stopReason: "stop", usage: { input: 8, cacheRead: 0, output: 0, totalTokens: 8 } });
  expect(out.modified).toHaveBeenCalledExactlyOnceWith("file.ts");
});
