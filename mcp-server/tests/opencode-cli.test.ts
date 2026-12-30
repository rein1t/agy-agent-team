import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { normalizeContext, type Api, type Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertOpencodeModelId, assertOpencodeTarget, buildOpencodeChildEnv, buildOpencodeCliArgs,
  createOpencodeCliStreamFn, opencodeAdapter, probeOpencodeBinary, resolveOpencodeBinary,
} from "../src/external/cli/adapters/opencode.js";
import { MAX_LINE } from "../src/external/cli/jsonl-stream.js";
import type { CliMember } from "../src/external/cli/prompt.js";
import { ConfiguredJsonError } from "../src/external/provider-diagnostic.js";
import { TeamError } from "../src/types.js";

const model: Model<Api> = {
  id: "default", name: "fixture", api: "opencode-cli", provider: "fixture", baseUrl: opencodeAdapter.defaultBaseUrl,
  reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 32_768,
};
const prompt = "--model stray/model & echo %PATH%\n第二行";
const context = normalizeContext({ messages: [{ role: "user", content: prompt, timestamp: 0 }] });
const base = ["run", "--format", "json", "--pure", "--thinking"];
const step = (type: string, part?: unknown, sessionID = "oc-1") => ({ type, sessionID, ...(part !== undefined ? { part } : {}) });
const stop = step("step_finish", { reason: "stop" });
const answer = step("text", { text: "answer" });
let root: string;

beforeEach(() => { root = mkdtempSync(join(tmpdir(), "opencode-cli-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function fixture({ events = [answer, stop], version = 'console.log("1.19.6");', stderr = "", body = "" }: {
  events?: unknown[]; version?: string; stderr?: string; body?: string;
} = {}) {
  const file = join(root, "fake-opencode.mjs");
  writeFileSync(file, `
    import {readFileSync, writeFileSync} from "node:fs";
    const args = process.argv.slice(2);
    const stdin = readFileSync(0, "utf8");
    writeFileSync(new URL("./invocation.json", import.meta.url), JSON.stringify({args, stdin, env: process.env, pid: process.pid}));
    if (args[0] === "--version") { ${version} } else {
      for (const event of ${JSON.stringify(events)}) console.log(typeof event === "string" ? event : JSON.stringify(event));
      if (${JSON.stringify(stderr)}) console.error(${JSON.stringify(stderr)});
      ${body}
    }
  `);
  return {
    file,
    env: { AGENT_TEAM_OPENCODE_BIN: file, OPENCODE_CONFIG: "local.json", OTHER_SECRET: "not for child", OPENAI_API_KEY: "not for child" },
    invocation: () => JSON.parse(readFileSync(join(root, "invocation.json"), "utf8")) as {
      args: string[]; stdin: string; env: NodeJS.ProcessEnv; pid: number;
    },
  };
}

async function run(member: CliMember, options?: { signal?: AbortSignal; reasoning?: "high" }, selected = model) {
  return await (await createOpencodeCliStreamFn(selected, member)(selected, context, options)).result();
}

describe("OpenCode CLI configuration", () => {
  it("advertises its local inherited default and CLI capabilities", () => {
    expect(opencodeAdapter).toMatchObject({ protocol: "opencode-cli", displayName: "OpenCode CLI (本地)",
      credentialMode: "loopback_no_key", supportsEffort: true, supportsModelOverride: true, supportsDynamicDiscovery: true,
      requiresRunCommandForWrite: true, readOnlyPolicy: "unless_shell_enabled" });
    expect(opencodeAdapter.fallbackModels()).toEqual([{ id: "default", label: "Inherit OpenCode default", contextWindow: 200_000, maxTokens: 32_768 }]);
  });

  it("finds the platform PATH binary, but never falls back from a stale strict override", () => {
    const { file } = fixture();
    const fromPath = join(root, process.platform === "win32" ? "opencode.cmd" : "opencode");
    writeFileSync(fromPath, "");
    chmodSync(fromPath, 0o755);
    const PATH = `relative${delimiter}"${root}"`;
    expect(resolveOpencodeBinary({ PATH })).toBe(fromPath);
    expect(resolveOpencodeBinary({ PATH, AGENT_TEAM_OPENCODE_BIN: file })).toBe(file);
    expect(resolveOpencodeBinary({ PATH, AGENT_TEAM_OPENCODE_BIN: join(root, "missing.exe") })).toBeUndefined();
    expect(resolveOpencodeBinary({ PATH: "relative" })).toBeUndefined();
  });

  it("restricts targets and accepts only safe model IDs including provider/model", () => {
    for (const host of ["localhost", "127.0.0.1", "[::1]"]) expect(() => assertOpencodeTarget(host, {})).not.toThrow();
    for (const credentials of [{ apiKey: "" }, { apiKeyEnv: "SOME_ENV" }]) {
      expect(() => assertOpencodeTarget("127.0.0.1", credentials)).toThrow(TeamError);
    }
    expect(() => assertOpencodeTarget("example.test", {})).toThrow(/loopback/u);
    for (const value of ["default", "inherit", "provider/model-1.2:beta@local"]) expect(() => assertOpencodeModelId(value)).not.toThrow();
    for (const value of [undefined, "", "--auto", "model name", "x&y", "x\ny", "x".repeat(129)]) {
      expect(() => assertOpencodeModelId(value)).toThrow(TeamError);
    }
  });

  it("constructs exact fresh and resume args without positional prompts", () => {
    expect(buildOpencodeCliArgs({})).toEqual([...base, "--auto"]);
    expect(buildOpencodeCliArgs({ modelId: "inherit", reasoningEffort: "off", readOnly: true })).toEqual([...base, "--agent", "plan"]);
    expect(buildOpencodeCliArgs({ sessionId: "oc-1", modelId: "provider/model", reasoningEffort: "max" })).toEqual([
      ...base, "--auto", "-m", "provider/model", "--variant", "max", "--session", "oc-1",
    ]);
  });

  it("limits child env to system keys and explicit OpenCode keys", () => {
    expect(buildOpencodeChildEnv({ AGENT_TEAM_OPENCODE_BIN: "fixture", XDG_CONFIG_HOME: root,
      XDG_DATA_HOME: root, OPENCODE_CONFIG: "local.json", OPENCODE_EXAMPLE_KEY: "not for child", NODE_OPTIONS: "not for child" }))
      .toEqual({ ...buildOpencodeChildEnv({}), AGENT_TEAM_OPENCODE_BIN: "fixture", XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, OPENCODE_CONFIG: "local.json" });
  });

  it("probes with --version and empty stdin", async () => {
    const { env, invocation } = fixture();
    await expect(probeOpencodeBinary(env)).resolves.toBeUndefined();
    expect(invocation()).toMatchObject({ args: ["--version"], stdin: "" });
  });

  it.each(['console.error("private failure"); process.exitCode = 1;', ""])("returns a safe probe diagnostic for %s", async version => {
    const { env } = fixture({ version });
    const error = await probeOpencodeBinary(env).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ConfiguredJsonError);
    expect(error).toMatchObject({ category: "cli_unavailable", message: /AGENT_TEAM_OPENCODE_BIN/u });
    expect(String(error)).not.toContain("private failure");
  });

  it("times out a hung probe and reports external cancellation separately", async () => {
    const { env } = fixture({ version: "setInterval(() => {}, 1000);" });
    await expect(probeOpencodeBinary(env)).rejects.toMatchObject({ category: "timeout" });
    const controller = new AbortController();
    controller.abort();
    const error = await probeOpencodeBinary(env, controller.signal).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(TeamError);
    expect(error).not.toBeInstanceOf(ConfiguredJsonError);
  });
});

describe("OpenCode CLI model discovery", () => {
  it("reads verbose blocks and plain IDs, skips invalid IDs and ignores nonpositive limits", async () => {
    const { env, invocation } = fixture({ events: [
      "Loading models...", "-bad/model", "provider/model", JSON.stringify({ name: "Model", limit: { context: 200_000, output: 32_000 }, capabilities: { reasoning: true } }, null, 2),
      "provider/model", { name: "Duplicate" }, "custom/unknown", { name: "Custom", limit: { context: 0, output: 4096 } },
      "custom/bad-metadata", "{bad JSON", "custom/plain", "bad id/invalid",
    ], stderr: "provider/only-on-stderr" });
    await expect(opencodeAdapter.discoverModels(env)).resolves.toEqual([
      ...opencodeAdapter.fallbackModels(), { id: "provider/model", label: "Model", contextWindow: 200_000, maxTokens: 32_000 },
      { id: "custom/unknown", label: "Custom", maxTokens: 4096 }, { id: "custom/bad-metadata" }, { id: "custom/plain" },
    ]);
    expect(invocation()).toMatchObject({ args: ["models", "--pure", "--verbose"], stdin: "" });
  });

  it("keeps OpenCode discovery failure, timeout and cancellation diagnostics fixed", async () => {
    const { env } = fixture({ events: [], stderr: "private detail", body: "process.exitCode = 9;" });
    await expect(opencodeAdapter.discoverModels({ ...env, AGENT_TEAM_OPENCODE_BIN: join(root, "missing.exe") }))
      .rejects.toMatchObject({ category: "cli_unavailable" });
    await expect(opencodeAdapter.discoverModels(env)).rejects.toMatchObject({ category: "cli_unavailable", message: expect.not.stringContaining("private detail") });
    await expect(opencodeAdapter.discoverModels(env, AbortSignal.abort("private detail"))).rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT" });
    fixture({ events: [], body: "setInterval(() => {}, 1000);" });
    await expect(opencodeAdapter.discoverModels(env)).rejects.toMatchObject({ category: "timeout" });
  });
});

describe("OpenCode CLI stream", () => {
  it("normalizes a multi-step read-only turn with one session and combined usage", async () => {
    const { env, invocation } = fixture({ events: [
      step("step_start"), step("reasoning", { text: "thinking" }), step("text", { text: "first " }),
      step("step_finish", { reason: "tool-calls", tokens: { input: 11, output: 2, reasoning: 1, cache: { read: 4 } } }),
      step("step_start"), step("tool_use", { tool: "read", callID: "call-1", state: { status: "running", input: { filePath: "a.ts" } } }),
      step("tool_use", { type: "tool", tool: "read", callID: "call-1", state: { status: "completed", output: "read complete" } }),
      step("text", { text: "second" }), step("step_finish", { reason: "stop", tokens: { input: 7, output: 3, reasoning: 2, cache: { read: 5 } } }),
    ] });
    const onSessionId = vi.fn();
    const onTranscriptMessage = vi.fn();
    const member = { cwd: root, env, name: "agent", reviewer: true, reasoningEffort: "max" as const, onSessionId, onTranscriptMessage,
      sessionId: undefined as string | undefined };
    const selected = { ...model, id: "provider/model" };
    expect(await run(member, { reasoning: "high" }, selected)).toMatchObject({
      stopReason: "stop", content: [{ type: "text", text: "first second" }], usage: { input: 18, output: 8, cacheRead: 9, totalTokens: 35 },
    });
    expect(onSessionId).toHaveBeenCalledExactlyOnceWith("oc-1");
    expect(member.sessionId).toBe("oc-1");
    expect(onTranscriptMessage).toHaveBeenCalledWith(expect.objectContaining({ content: [{ type: "thinking", thinking: "thinking" }] }), false);
    expect(onTranscriptMessage).toHaveBeenCalledWith(expect.objectContaining({ toolCallId: "call-1", content: [{ type: "text", text: "read complete" }] }));
    expect(invocation()).toMatchObject({ args: [...base, "--agent", "plan", "-m", "provider/model", "--variant", "high"], stdin: prompt });
    expect(invocation().env).toMatchObject({ OPENCODE_CONFIG: "local.json", AGENT_TEAM_OPENCODE_BIN: env.AGENT_TEAM_OPENCODE_BIN });
    expect(invocation().env).not.toHaveProperty("OTHER_SECRET");
    expect(invocation().env).not.toHaveProperty("OPENAI_API_KEY");

    expect(await run(member, { reasoning: undefined })).toMatchObject({ stopReason: "stop" });
    expect(invocation()).toMatchObject({ args: [...base, "--agent", "plan", "--session", "oc-1"], stdin: prompt });
  });

  it("accepts an intermediate and terminal reason-less finish and tracks local writable changes", async () => {
    const { env, invocation } = fixture({ events: [
      step("step_start"), step("step_finish", { tokens: { input: 2 } }), step("step_start"),
      step("tool_use", { tool: "edit", state: { status: "completed", input: { filePath: join(root, "a.ts"), files: ["../outside.ts"] } } }),
      answer, step("step_finish", { tokens: { input: 3 } }),
    ] });
    const onModifiedFile = vi.fn();
    expect(await run({ cwd: root, env, name: "agent", onModifiedFile })).toMatchObject({ stopReason: "stop", usage: { input: 5 } });
    expect(onModifiedFile).toHaveBeenCalledExactlyOnceWith("a.ts");
    expect(invocation()).toMatchObject({ args: [...base, "--auto"], stdin: expect.stringContaining(prompt) });
  });

  it("rejects a conflicting resumed session and rejects flag-like resume IDs before spawn", async () => {
    const { env, invocation } = fixture();
    const onSessionId = vi.fn();
    const member = { cwd: root, env, name: "agent", sessionId: "wrong", onSessionId, readOnly: true };
    expect(await run(member)).toMatchObject({ stopReason: "error", content: [], errorMessage: /different session/u });
    expect(invocation().args).toEqual([...base, "--agent", "plan", "--session", "wrong"]);
    expect(onSessionId).not.toHaveBeenCalled();
    member.sessionId = "--auto";
    expect(await run(member)).toMatchObject({ stopReason: "error", errorMessage: /Invalid OpenCode CLI session ID/u });
    expect(invocation().args.at(-1)).toBe("wrong");
  });

  it.each(["edit", "write", "patch", "apply_patch", "multiedit", "webfetch", "websearch", "mcp_example", "bash", undefined])(
    "fails closed on the %s tool in read-only mode, even after accumulated text", async tool => {
      const { env } = fixture({ events: [answer, step("tool_use", { type: "tool", tool }), stop] });
      const onSessionId = vi.fn();
      const result = await run({ cwd: root, env, name: "agent", onSessionId, readOnly: true });
      expect(result).toMatchObject({ stopReason: "error", content: [], errorMessage: /read-only violation/u });
      expect(onSessionId).not.toHaveBeenCalled();
    },
  );

  it.each(["malformed", "oversized", "missing terminal finish"])("does not publish a reply on %s stdout", async scenario => {
    const events = scenario === "missing terminal finish" ? [answer, step("step_finish", { reason: "tool-calls" })]
      : [answer, stop, scenario === "malformed" ? "not json" : "x".repeat(MAX_LINE + 1)];
    const { env } = fixture({ events });
    const onSessionId = vi.fn();
    expect(await run({ cwd: root, env, name: "agent", readOnly: true, onSessionId })).toMatchObject({ stopReason: "error", content: [] });
    expect(onSessionId).not.toHaveBeenCalled();
  });

  it("kills the child when individually valid text deltas exceed the reply cap", async () => {
    const chunk = step("text", { text: "x".repeat(64 * 1024) });
    const { env, invocation } = fixture({ events: [...Array.from({ length: 17 }, () => chunk), stop],
      body: "setInterval(() => {}, 1000);" });
    const onSessionId = vi.fn();
    const result = await run({ cwd: root, env, name: "agent", readOnly: true, onSessionId }, { signal: AbortSignal.timeout(5000) });
    expect(result).toMatchObject({ stopReason: "error", content: [], errorMessage: /invalid event stream/u });
    expect(onSessionId).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(() => process.kill(invocation().pid, 0)).toThrow());
  });

  it("redacts both JSONL failures and stderr diagnostics", async () => {
    const { env } = fixture({ events: [step("error", { error: { message: "Authorization: Bearer stdout-token-private" } })],
      stderr: "Authorization: Bearer stderr-token-private", body: "process.exitCode = 1;" });
    const result = await run({ cwd: root, env, name: "agent", readOnly: true });
    expect(result).toMatchObject({ stopReason: "error", errorMessage: /Bearer.*redacted/isu });
    expect(result.errorMessage).not.toMatch(/stdout-token-private|stderr-token-private/u);
  });

  it("kills its live child on abort and never commits the session", async () => {
    const { env, invocation } = fixture({ events: [step("reasoning", { text: "running" })], body: "setInterval(() => {}, 1000);" });
    const controller = new AbortController();
    const onSessionId = vi.fn();
    const result = await run({ cwd: root, env, name: "agent", onSessionId, onActivity: () => controller.abort() }, { signal: controller.signal });
    expect(result).toMatchObject({ stopReason: "aborted", content: [] });
    expect(onSessionId).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(() => process.kill(invocation().pid, 0)).toThrow());
  });
});
