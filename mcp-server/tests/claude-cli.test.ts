import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeContext, type Api, type Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { claudeAdapter as adapter, buildClaudeChildEnv as childEnv, buildClaudeCliArgs as args, resolveClaudeBinary as resolveBinary } from "../src/external/cli/adapters/claude.js";
import * as binary from "../src/external/cli/binary.js";
import { MAX_LINE } from "../src/external/cli/jsonl-stream.js";
import type { CliMember } from "../src/external/cli/prompt.js";
import { ConfiguredJsonError } from "../src/external/provider-diagnostic.js";
import { TeamError } from "../src/types.js";

const WINDOWS = process.platform === "win32";
const BIN = "AGENT_TEAM_CLAUDE_BIN";
const model: Model<Api> = { id: "default", name: "fixture", api: adapter.protocol as Api, provider: "fixture", baseUrl: adapter.defaultBaseUrl,
  reasoning: adapter.supportsEffort, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 4096 };
const prompt = 'raw prompt\n雪 & < > % ! "quote"';
const context = normalizeContext({ messages: [{ role: "user", content: prompt, timestamp: 0 }] });
const init = { type: "system", subtype: "init", session_id: "session-1" };
const result = { type: "result", subtype: "success", session_id: "session-1", result: "hello world",
  usage: { input_tokens: 13, cache_read_input_tokens: 7, cache_creation_input_tokens: 5, output_tokens: 9 } };
const line = (value: unknown) => `console.log(${JSON.stringify(JSON.stringify(value))});`;
let root: string;
let file: string;
const capture = () => join(root, "capture.json");
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "claude-test-")); file = join(root, "fixture.mjs"); });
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
  const binary = join(root, WINDOWS ? "claude.exe" : "claude");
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

it("validates target, model IDs, and fallback models", async () => {
  for (const host of ["127.0.0.1", "localhost", "[::1]"]) expect(() => adapter.assertTarget(host, {})).not.toThrow();
  expect(() => adapter.assertTarget("example.test", {})).toThrow(TeamError);
  expect(() => adapter.assertTarget("127.0.0.1", { apiKey: "" })).toThrow(TeamError);
  expect(() => adapter.assertTarget("127.0.0.1", { apiKeyEnv: "ENV" })).toThrow(TeamError);
  expect(() => adapter.assertModelId("provider/model@revision:1.2-3")).not.toThrow();
  for (const id of [null, "", "-f", "bad id", "model&command", "a".repeat(129)]) expect(() => adapter.assertModelId(id)).toThrow(TeamError);
  expect((await run({}, undefined, { ...model, id: "--unsafe" })).message.errorMessage).toContain("modelId");
  expect(adapter.fallbackModels().map(({ id }) => id)).toEqual(["default", "sonnet", "opus", "haiku"]);
});

const readOnlyArgs = ["--permission-mode", "plan", "--permission-prompts", "none", "--strict-mcp-config", "--disable-slash-commands",
  "--tools", "Read,Glob,Grep,LS", "--disallowedTools", "Edit,Write,NotebookEdit,WebFetch,WebSearch,Bash,PowerShell,MultiEdit,Agent,ExitPlanMode"];

it("builds exact fresh writable and resumed read-only arguments", () => {
  expect(args({ modelId: "inherit", reasoningEffort: "off" })).toEqual(["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "acceptEdits", "--permission-prompts", "none"]);
  expect(args({ modelId: "fixture-model", reasoningEffort: "minimal", readOnly: true, sessionId: "session-1" })).toEqual([
    "-p", "--output-format", "stream-json", "--verbose", "--model", "fixture-model", "--effort", "low", "--resume", "session-1", ...readOnlyArgs,
  ]);
  expect(args({ reasoningEffort: "max" })).toContain("max");
});

it("rejects tampered comma-separated tool arguments", async () => {
  const assertArgs = vi.spyOn(binary, "assertCliArguments");
  try {
    fixture(init, result);
    expect((await run({ readOnly: true })).message.stopReason).toBe("stop");
    const policy = assertArgs.mock.calls[0]?.[1];
    if (!policy) throw new Error("Claude Code CLI did not validate arguments.");
    for (const [flag, value] of [["--tools", "Read,Write"], ["--disallowedTools", "Edit,Write"]] as const) {
      const tampered = args({ readOnly: true });
      tampered[tampered.indexOf(flag) + 1] = value;
      expect(() => binary.assertCliArguments(tampered, policy)).toThrow("Invalid Claude Code CLI command argument.");
    }
  } finally { assertArgs.mockRestore(); }
});

it("allowlists child environment keys", () => {
  const allowed = { [BIN]: file, PATH: root, ANTHROPIC_API_KEY: "fixture-credential", ANTHROPIC_AUTH_TOKEN: "fixture-relay-credential",
    ANTHROPIC_BASE_URL: "https://relay.example.test", CLAUDE_CODE_USE_VERTEX: "true", CLAUDE_CODE_USE_BEDROCK: "0" };
  expect(childEnv({ ...allowed, OPENAI_API_KEY: "unrelated-fixture", GOOGLE_CLOUD_PROJECT: "not allowed" })).toEqual({ ...childEnv({}), ...allowed });
});

it("captures the session, sends the prompt via stdin, and normalizes message blocks", async () => {
  fixture(init, { type: "assistant", message: { content: [{ type: "thinking", thinking: "checking" },
      { type: "tool_use", name: "Read", id: "tool-1", input: { file_path: "input" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tool-1", content: [{ type: "text", text: "tool output" }] }] } },
    { type: "assistant", message: { content: [{ type: "text", text: "draft" }] } }, result);
  const out = await run({ readOnly: true });
  expect(out.message).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "hello world" }],
    usage: { input: 13, cacheRead: 7, cacheWrite: 5, output: 9, totalTokens: 34 } });
  expect(out.member.sessionId).toBe("session-1");
  expect(out.session).toHaveBeenCalledExactlyOnceWith("session-1");
  const content = out.transcript.mock.calls.map(([message]) => message.content[0]);
  expect(content).toContainEqual({ type: "thinking", thinking: "checking" });
  expect(content).toContainEqual(expect.objectContaining({ type: "toolCall", name: "Read", id: "tool-1" }));
  expect(content).toContainEqual({ type: "text", text: "tool output" });
  expect(received().stdin).toContain(prompt);
  expect(received().args[0]).toBe("-p");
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

it.each(["Edit", "Write", "NotebookEdit", "MultiEdit", "mcp__tool", "WebFetch", "WebSearch", "Bash"])("fails closed on %s in reviewer mode", async name => {
  fixture(init, { type: "assistant", message: { content: [{ type: "tool_use", name, id: "unsafe" }] } }, result);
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

it("redacts relay credentials from replies without hiding the endpoint", async () => {
  const credential = "fixture-opaque-credential";
  const relayToken = `${credential}-relay`;
  const baseUrl = "https://relay.example.test";
  fixture(init, { ...result, result: `reply marker ${credential} ${relayToken} ${baseUrl}` });
  const { message } = await run({ env: { ...process.env, [BIN]: file, ANTHROPIC_API_KEY: credential,
    ANTHROPIC_AUTH_TOKEN: relayToken, ANTHROPIC_BASE_URL: baseUrl } });
  expect(message).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: `reply marker [redacted] [redacted] ${baseUrl}` }] });
});

it("redacts failed stdout and stderr diagnostics", async () => {
  const credential = "fixture-opaque-credential";
  const relayToken = "fixture-opaque-relay-token";
  const baseUrl = "https://relay.example.test";
  fake(`${line({ type: "result", subtype: "error_during_execution", is_error: true, result: `stdout marker ${relayToken} ${baseUrl} true` })}
    console.error("stderr marker", process.env.ANTHROPIC_API_KEY, process.env.ANTHROPIC_AUTH_TOKEN, process.env.ANTHROPIC_BASE_URL);
    process.exitCode = 1;`);
  const { message } = await run({ env: { ...process.env, [BIN]: file, ANTHROPIC_API_KEY: credential,
    ANTHROPIC_AUTH_TOKEN: relayToken, ANTHROPIC_BASE_URL: baseUrl, CLAUDE_CODE_USE_VERTEX: "true" } });
  expect(message.stopReason).toBe("error");
  expect(message.errorMessage).toContain(`stdout marker [redacted] ${baseUrl} true`);
  expect(message.errorMessage).toContain(`stderr marker [redacted] [redacted] ${baseUrl}`);
  expect(message.errorMessage).not.toContain(credential);
  expect(message.errorMessage).not.toContain(relayToken);
});

it.skipIf(!WINDOWS)("runs a Windows shim with read-only isolation flags and stdin", async () => {
  fixture(init, result);
  const dir = join(root, "install with spaces");
  mkdirSync(dir);
  const shim = join(dir, "claude.cmd");
  writeFileSync(shim, `@"${process.execPath}" "${file}" %*\r\n`);
  const out = await run({ env: { ...process.env, [BIN]: shim }, readOnly: true });
  expect(out.message.stopReason).toBe("stop");
  expect(received().args).toEqual(["-p", "--output-format", "stream-json", "--verbose", ...readOnlyArgs]);
  expect(received().stdin).toContain(prompt);
});

it("falls back to assistant text and clamps usage components independently", async () => {
  fixture(init, { type: "assistant", message: { content: [{ type: "text", text: "full " }, { type: "text", text: "answer" }] } },
    { type: "result", subtype: "success", usage: { input_tokens: -8, cache_read_input_tokens: 4, cache_creation_input_tokens: -5, output_tokens: -1 } });
  expect((await run()).message).toMatchObject({ content: [{ type: "text", text: "full answer" }],
    usage: { input: 0, cacheRead: 4, cacheWrite: 0, output: 0, totalTokens: 4 } });
});
