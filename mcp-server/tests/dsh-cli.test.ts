import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { normalizeContext, type Api, type Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertDshModelId, assertDshTarget, buildDshChildEnv, buildDshCliArgs, createDshCliStreamFn,
  dshAdapter, probeDshBinary, resolveDshBinary,
} from "../src/external/cli/adapters/dsh.js";
import { MAX_LINE } from "../src/external/cli/jsonl-stream.js";
import type { CliMember } from "../src/external/cli/prompt.js";
import { ConfiguredJsonError } from "../src/external/provider-diagnostic.js";
import { TeamError } from "../src/types.js";

const WINDOWS = process.platform === "win32";
const model: Model<Api> = {
  id: "default", name: "fixture", api: "dsh-cli", provider: "fixture", baseUrl: dshAdapter.defaultBaseUrl,
  reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 32_768,
};
const prompt = "--permission-mode injected & echo %PATH%\n第二行";
const context = normalizeContext({ messages: [{ role: "user", content: prompt, timestamp: 0 }] });
const args = (mode: string) => ["--profile", "headless", "--json", "--permission-mode", mode, "--approval-policy", "never"];
const session = { type: "session", sessionId: "dsh-1" };
const text = { type: "text", text: "answer" };
const final = { type: "final" };
const opaqueCredential = "fixture-opaque-credential";
const baseUrl = "https://relay.example.test";
const suffix = ["deepseek HARNESS", "resources", "runtime", "cli", "bin"];
let root: string;

beforeEach(() => { root = mkdtempSync(join(tmpdir(), "dsh-cli-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function fixture({ events = [session, text, final], version = 'console.log("0.4.0-alpha.2");', stderr = "", body = "", dir = root }: {
  events?: unknown[]; version?: string; stderr?: string; body?: string; dir?: string;
} = {}) {
  const file = join(dir, "fake-dsh.mjs");
  writeFileSync(file, `
    import {readFileSync, writeFileSync} from "node:fs";
    const args = process.argv.slice(2);
    const stdin = readFileSync(0, "utf8");
    writeFileSync(new URL("./invocation.json", import.meta.url), JSON.stringify({args, stdin, env: process.env, pid: process.pid}));
    if (args[0] === "--version") { ${version} } else {
      if (${JSON.stringify(stderr)}) console.error(${JSON.stringify(stderr)});
      for (const event of ${JSON.stringify(events)}) console.log(typeof event === "string" ? event : JSON.stringify(event));
      ${body}
    }
  `);
  return {
    file,
    env: { AGENT_TEAM_DSH_BIN: file, DSH_HOME: join(root, "local state"), DSH_UNKNOWN_SECRET: "not for child",
      DEEPSEEK_API_KEY: opaqueCredential, DEEPSEEK_BASE_URL: baseUrl },
    invocation: () => JSON.parse(readFileSync(join(dir, "invocation.json"), "utf8")) as {
      args: string[]; stdin: string; env: NodeJS.ProcessEnv; pid: number;
    },
  };
}

async function run(member: CliMember, options?: { signal?: AbortSignal; reasoning?: "max" }, selected = model) {
  return await (await createDshCliStreamFn(selected, member)(selected, context, options)).result();
}

describe("dsh headless CLI configuration", () => {
  it("advertises an inherited local default and no model or effort override", () => {
    expect(dshAdapter).toMatchObject({ protocol: "dsh-cli", displayName: "DeepSeek Harness Headless (本地)",
      credentialMode: "loopback_no_key", supportsEffort: false, supportsModelOverride: false, supportsDynamicDiscovery: false,
      requiresRunCommandForWrite: true, readOnlyPolicy: "unless_shell_enabled", sensitiveChildEnvKeys: ["DEEPSEEK_API_KEY"] });
    expect(dshAdapter.fallbackModels()).toEqual([{ id: "default", label: "Inherit DSH_HOME config", contextWindow: 128_000, maxTokens: 32_768 }]);
  });

  it("honors the strict override before absolute PATH entries and never falls back from a stale override", () => {
    const { file } = fixture();
    const fromPath = join(root, WINDOWS ? "dsh.cmd" : "dsh");
    writeFileSync(fromPath, "");
    chmodSync(fromPath, 0o755);
    const PATH = `relative${delimiter}"${root}"`;
    expect(resolveDshBinary({ PATH })).toBe(fromPath);
    expect(resolveDshBinary({ PATH, AGENT_TEAM_DSH_BIN: file })).toBe(file);
    expect(resolveDshBinary({ PATH, AGENT_TEAM_DSH_BIN: join(root, "missing.exe") })).toBeUndefined();
  });

  it.skipIf(!WINDOWS).each(["ProgramFiles", "ProgramFiles(x86)", "LocalAppData"])("finds its nested %s Windows installation before PATH", variable => {
    const parent = join(root, "Program Files");
    const dir = variable === "LocalAppData" ? join(parent, "Programs", ...suffix) : join(parent, ...suffix);
    mkdirSync(dir, { recursive: true });
    const executable = join(dir, "dsh.cmd");
    writeFileSync(executable, "");
    writeFileSync(join(root, "dsh.exe"), "");
    expect(resolveDshBinary({ [variable]: parent, PATH: root })).toBe(executable);
    expect(resolveDshBinary({ [variable]: parent, PATH: root, AGENT_TEAM_DSH_BIN: join(root, "not-present.cmd") })).toBeUndefined();
  });

  it("restricts targets to credential-free loopback and accepts literally only default", () => {
    for (const host of ["localhost", "127.0.0.1", "[::1]"]) expect(() => assertDshTarget(host, {})).not.toThrow();
    for (const credentials of [{ apiKey: "" }, { apiKeyEnv: "SOME_ENV" }]) {
      expect(() => assertDshTarget("127.0.0.1", credentials)).toThrow(TeamError);
    }
    expect(() => assertDshTarget("example.test", {})).toThrow(/loopback/u);
    expect(() => assertDshModelId("default")).not.toThrow();
    for (const value of [undefined, null, "", "inherit", "Default", "deepseek/v4", "--model"]) {
      expect(() => assertDshModelId(value)).toThrow(TeamError);
      expect(() => assertDshModelId(value)).toThrow(/does not support per-request --model override.*"default".*DSH_HOME/u);
    }
  });

  it("constructs exact fresh and resume args with the stdin marker and ignores effort", () => {
    expect(buildDshCliArgs({})).toEqual([...args("workspace-write"), "-"]);
    expect(buildDshCliArgs({ readOnly: true, reasoningEffort: "max" })).toEqual([...args("read-only"), "-"]);
    expect(buildDshCliArgs({ sessionId: "dsh-1", reasoningEffort: "off" })).toEqual([...args("workspace-write"), "--session-id", "dsh-1", "-"]);
  });

  it.each([
    ["DEEPSEEK_API_KEY", "DEEPSEEK_BASE_URL"],
    ["DeepSeek_Api_Key", "deepseek_base_url"],
  ])("passes %s and %s through while stripping unknown secrets and NODE_OPTIONS", (keyName, urlName) => {
    const allowed = { DSH_HOME: root, AGENT_TEAM_DSH_BIN: "fixture", [keyName]: opaqueCredential, [urlName]: baseUrl };
    expect(buildDshChildEnv({ ...allowed, DSH_UNKNOWN_SECRET: "not for child", NODE_OPTIONS: "not for child" }))
      .toEqual({ ...buildDshChildEnv({}), ...allowed });
  });

  it("probes 0.4.0-alpha.2 via --version and empty stdin", async () => {
    const { env, invocation } = fixture();
    await expect(probeDshBinary(env)).resolves.toBeUndefined();
    expect(invocation()).toMatchObject({ args: ["--version"], stdin: "" });
  });

  it.each(['console.error("private failure"); process.exitCode = 1;', ""])("returns a safe probe diagnostic for %s", async version => {
    const { env } = fixture({ version });
    const error = await probeDshBinary(env).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ConfiguredJsonError);
    expect(error).toMatchObject({ category: "cli_unavailable", message: /AGENT_TEAM_DSH_BIN/u });
    expect(String(error)).not.toContain("private failure");
  });

  it("times out a hung probe and reports external cancellation separately", async () => {
    const { env } = fixture({ version: "setInterval(() => {}, 1000);" });
    await expect(probeDshBinary(env)).rejects.toMatchObject({ category: "timeout" });
    const controller = new AbortController();
    controller.abort();
    const error = await probeDshBinary(env, controller.signal).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(TeamError);
    expect(error).not.toBeInstanceOf(ConfiguredJsonError);
  });
});

describe("dsh headless CLI stream", () => {
  it("normalizes session/status/text/final, keeps stderr isolated and ignores requested effort", async () => {
    const { env, invocation } = fixture({ events: [
      { type: "session", session_id: "dsh-1" }, { type: "thinking", content: "working" },
      { type: "status", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
      { type: "tool_call", id: "call-1", tool: "read_file", input: { path: "a.ts" } },
      { type: "tool_result", tool_call_id: "call-1", result: "file contents" },
      { type: "text", text: "first " }, { type: "text", delta: "second " }, { type: "text", content: "third" },
      { type: "status", usage: { inputTokens: 12, outputTokens: 4, totalTokens: 19, cacheReadTokens: 3 } }, final,
    ], stderr: JSON.stringify({ type: "session", sessionId: "fake-stderr-session" }) + "\nnot JSON" });
    const onSessionId = vi.fn();
    const onTranscriptMessage = vi.fn();
    const member = { cwd: root, env, name: "agent", reviewer: true, reasoningEffort: "high" as const, onSessionId, onTranscriptMessage,
      sessionId: undefined as string | undefined };
    expect(await run(member, { reasoning: "max" })).toMatchObject({
      stopReason: "stop", content: [{ type: "text", text: "first second third" }], usage: { input: 12, output: 4, cacheRead: 3, totalTokens: 19 },
    });
    expect(member.sessionId).toBe("dsh-1");
    expect(onSessionId).toHaveBeenCalledExactlyOnceWith("dsh-1");
    expect(onTranscriptMessage).toHaveBeenCalledWith(expect.objectContaining({ content: [{ type: "thinking", thinking: "working" }] }), false);
    expect(onTranscriptMessage).toHaveBeenCalledWith(expect.objectContaining({ toolCallId: "call-1", content: [{ type: "text", text: "file contents" }] }));
    expect(invocation()).toMatchObject({ args: [...args("read-only"), "-"], stdin: prompt });
    expect(invocation().env).toMatchObject({ DSH_HOME: env.DSH_HOME, AGENT_TEAM_DSH_BIN: env.AGENT_TEAM_DSH_BIN,
      DEEPSEEK_API_KEY: opaqueCredential, DEEPSEEK_BASE_URL: baseUrl });
    expect(invocation().env).not.toHaveProperty("DSH_UNKNOWN_SECRET");

    expect(await run(member)).toMatchObject({ stopReason: "stop" });
    expect(invocation()).toMatchObject({ args: [...args("read-only"), "--session-id", "dsh-1", "-"], stdin: prompt });
  });

  it("preserves disjoint cached and uncached token counts from DSH step_end usage", async () => {
    const usage = { inputTokens: 4923, cacheReadTokens: 5632, outputTokens: 3, totalTokens: 10558 };
    const { env } = fixture({ events: [session, text, { type: "status", phase: "step_end", turn: 1, step: 1, usage }, final] });
    expect(await run({ cwd: root, env, name: "agent" })).toMatchObject({
      stopReason: "stop", usage: { input: 4923, cacheRead: 5632, output: 3, totalTokens: 10558 },
    });
  });

  it.skipIf(!WINDOWS)("executes a nested .cmd path with two spaces, retaining exact args and prompt stdin", async () => {
    const parent = join(root, "Program Files");
    const dir = join(parent, ...suffix);
    mkdirSync(dir, { recursive: true });
    const { invocation } = fixture({ dir });
    writeFileSync(join(dir, "cmd.exe"), "must not be executed");
    writeFileSync(join(dir, "dsh.cmd"), `@"${process.execPath}" "%~dp0fake-dsh.mjs" %*\r\n`);
    const env = { ProgramFiles: parent, PATH: dir, COMSPEC: join(dir, "cmd.exe") };
    await expect(probeDshBinary(env)).resolves.toBeUndefined();
    expect(invocation().args).toEqual(["--version"]);
    expect(await run({ cwd: root, env, name: "agent", sessionId: "dsh-1" })).toMatchObject({
      stopReason: "stop", content: [{ type: "text", text: "answer" }],
    });
    expect(invocation()).toMatchObject({ args: [...args("workspace-write"), "--session-id", "dsh-1", "-"], stdin: prompt });
  });

  it("prefers terminal text and usage over chunks and status usage", async () => {
    const { env, invocation } = fixture({ events: [session, { type: "status", usage: { inputTokens: 1 } }, text,
      { type: "final", text: "terminal text", usage: { inputTokens: 17, outputTokens: 2, totalTokens: 19 } }] });
    expect(await run({ cwd: root, env, name: "agent" })).toMatchObject({
      stopReason: "stop", content: [{ type: "text", text: "terminal text" }], usage: { input: 17, output: 2, totalTokens: 19 },
    });
    expect(invocation()).toMatchObject({ args: [...args("workspace-write"), "-"], stdin: expect.stringContaining(prompt) });
  });

  it("rejects model overrides and flag-like resume IDs before spawn, and conflicting resumed sessions", async () => {
    const { env, invocation } = fixture();
    const onSessionId = vi.fn();
    const member = { cwd: root, env, name: "agent", sessionId: "wrong", onSessionId, readOnly: true };
    expect(await run(member, undefined, { ...model, id: "inherit" })).toMatchObject({ stopReason: "error", errorMessage: /DSH_HOME/u });
    expect(invocation).toThrow(/ENOENT/u);
    expect(await run(member)).toMatchObject({ stopReason: "error", content: [], errorMessage: /different session/u });
    expect(invocation().args).toEqual([...args("read-only"), "--session-id", "wrong", "-"]);
    expect(onSessionId).not.toHaveBeenCalled();
    member.sessionId = "--json";
    expect(await run(member)).toMatchObject({ stopReason: "error", errorMessage: /Invalid dsh headless CLI session ID/u });
    expect(invocation().args.at(-2)).toBe("wrong");
  });

  it.each(["edit_file", "write", "patch", "apply_patch", "web_search", "webfetch", "mcp_custom", "shell", undefined])(
    "fails closed on the %s tool in read-only mode", async tool => {
      const { env } = fixture({ events: [session, text, { type: "tool_start", tool }, final] });
      const onSessionId = vi.fn();
      expect(await run({ cwd: root, env, name: "agent", readOnly: true, onSessionId })).toMatchObject({
        stopReason: "error", content: [], errorMessage: /read-only violation/u,
      });
      expect(onSessionId).not.toHaveBeenCalled();
    },
  );

  it.each(["malformed", "oversized", "missing final"])("does not publish a reply on %s stdout", async scenario => {
    const events = scenario === "missing final" ? [session, text] : [session, text, final, scenario === "malformed" ? "not json" : "x".repeat(MAX_LINE + 1)];
    const { env } = fixture({ events });
    const onSessionId = vi.fn();
    expect(await run({ cwd: root, env, name: "agent", readOnly: true, onSessionId })).toMatchObject({ stopReason: "error", content: [] });
    expect(onSessionId).not.toHaveBeenCalled();
  });

  it("kills the child when individually valid text deltas exceed the reply cap", async () => {
    const chunk = { type: "text", delta: "x".repeat(64 * 1024) };
    const { env, invocation } = fixture({ events: [session, ...Array.from({ length: 17 }, () => chunk), final],
      body: "setInterval(() => {}, 1000);" });
    const onSessionId = vi.fn();
    const result = await run({ cwd: root, env, name: "agent", readOnly: true, onSessionId }, { signal: AbortSignal.timeout(5000) });
    expect(result).toMatchObject({ stopReason: "error", content: [], errorMessage: /invalid event stream/u });
    expect(onSessionId).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(() => process.kill(invocation().pid, 0)).toThrow());
  });

  it("redacts the opaque child credential from replies without hiding the relay URL", async () => {
    const { env } = fixture({ events: [session], body: `
      console.log(JSON.stringify({ type: "final", text: "reply marker " + process.env.DEEPSEEK_API_KEY + " " + process.env.DEEPSEEK_BASE_URL }));
    ` });
    expect(await run({ cwd: root, env, name: "agent" })).toMatchObject({
      stopReason: "stop", content: [{ type: "text", text: `reply marker [redacted] ${baseUrl}` }],
    });
  });

  it.each([{ type: "final", status: "failed" }, { type: "error" }])("redacts failed %s output and stderr", async event => {
    const stdoutMarker = "stdout-token-private";
    const stderrMarker = "stderr-token-private";
    const { env } = fixture({ events: [session, text, { ...event,
      error: { message: `stdout marker ${opaqueCredential} ${baseUrl} Authorization: Bearer ${stdoutMarker}` } }],
      body: `console.error("stderr marker", process.env.DEEPSEEK_API_KEY, process.env.DEEPSEEK_BASE_URL, "Authorization: Bearer ${stderrMarker}");
        process.exitCode = 1;`,
    });
    const result = await run({ cwd: root, env, name: "agent", readOnly: true });
    expect(result).toMatchObject({ stopReason: "error", content: [] });
    expect(result.errorMessage).toContain(`stdout marker [redacted] ${baseUrl} Authorization: Bearer [redacted]`);
    expect(result.errorMessage).toContain(`stderr marker [redacted] ${baseUrl} Authorization: Bearer [redacted]`);
    expect(result.errorMessage).not.toContain(opaqueCredential);
    expect(result.errorMessage).not.toContain(stdoutMarker);
    expect(result.errorMessage).not.toContain(stderrMarker);
  });

  it("kills its live child on abort and never commits the session", async () => {
    const { env, invocation } = fixture({ events: [session, { type: "reasoning", text: "working" }], body: "setInterval(() => {}, 1000);" });
    const controller = new AbortController();
    const onSessionId = vi.fn();
    const result = await run({ cwd: root, env, name: "agent", onSessionId, onActivity: () => controller.abort() }, { signal: controller.signal });
    expect(result).toMatchObject({ stopReason: "aborted", content: [] });
    expect(onSessionId).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(() => process.kill(invocation().pid, 0)).toThrow());
  });
});
