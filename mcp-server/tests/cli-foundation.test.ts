import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { PassThrough } from "node:stream";
import { normalizeContext, type Api, type Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCodexCliArgs, createCodexStreamFn } from "../src/external/codex-cli-adapter.js";
import { parseCodexVersion, probeCodexCapabilities } from "../src/external/cli/adapters/codex.js";
import { assertCliArguments, resolveCliBinary, windowsCmdArguments } from "../src/external/cli/binary.js";
import { CliTurnSession, MAX_LINE, normalizeCliUsage, readBoundedLines, type CliTurnEvent } from "../src/external/cli/jsonl-stream.js";
import { buildCliChildEnv, runCliProcess, startCliProcess } from "../src/external/cli/process.js";
import { CLI_PROTOCOLS, getCliAdapter, listCliAdapters } from "../src/external/cli/registry.js";
import { loadModelRegistry } from "../src/external/config.js";
import { EXTERNAL_PROTOCOLS, PROVIDER_PROTOCOLS } from "../src/external/protocols.js";
import { saveModelProvider } from "../src/external/provider-settings.js";
import { ExternalRuntime } from "../src/external/runtime.js";
import { TaskBoard } from "../src/task-board.js";

const WINDOWS = process.platform === "win32";
const cleanExit = { code: 0, stderr: "", oversizedLine: false };
const policy = {
  commandName: "Test CLI",
  allowsAssignment: (arg: string, prev: string | undefined) => prev === "-c" && arg === 'sandbox_mode="read-only"',
};
const model: Model<Api> = {
  id: "default", name: "fixture", api: "codex-cli", provider: "fixture", baseUrl: "http://127.0.0.1/codex-cli",
  reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 4096,
};
const fakeCli = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(path.join(__dirname, "argv.jsonl"), JSON.stringify(args) + "\n");
if (args[0] === "--version") {
  console.log(fs.readFileSync(path.join(__dirname, "version.txt"), "utf8"));
} else {
  fs.readFileSync(0, "utf8");
  console.log(JSON.stringify({ type: "thread.started", thread_id: "test-session" }));
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "done" } }));
  console.log(JSON.stringify({ type: "turn.completed" }));
}`;
let root: string;

beforeEach(() => { root = mkdtempSync(join(tmpdir(), "cli-foundation-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function fixture(version: string) {
  const file = join(root, "codex.cjs");
  writeFileSync(file, fakeCli);
  const versionFile = join(root, "version.txt");
  writeFileSync(versionFile, version);
  mkdirSync(join(root, ".git"));
  const log = join(root, "argv.jsonl");
  return { file, env: { AGENT_TEAM_CODEX_BIN: file }, versionFile, log,
    calls: () => readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]) };
}

describe("CLI binary and child process", () => {
  it("wraps a Windows shim path with spaces and preserves generated config quotes", () => {
    const script = String.raw`F:\Program Files\deepseek HARNESS\bin\dsh.cmd`;
    const argv = windowsCmdArguments(script, ["exec", "-c", 'sandbox_mode="read-only"', "-"], policy);
    expect(argv.slice(0, 4)).toEqual(["/d", "/v:off", "/s", "/c"]);
    expect(argv[4]).toBe(String.raw`""F:\Program Files\deepseek HARNESS\bin\dsh.cmd" "exec" "-c" "sandbox_mode=\"read-only\"" "-""`);
    for (const illegal of ['"', "%", "!", "\r", "\n", "\0"]) {
      expect(() => windowsCmdArguments(script.replace("dsh", `${illegal}dsh`), ["exec"], policy)).toThrow(/executable path/u);
    }
    for (const illegal of ["two words", "x&y", "x|y", "x^y", "x%y", "x!y", "x\ry", "x\ny", 'x"y']) {
      expect(() => windowsCmdArguments(script, [illegal], policy)).toThrow(/command argument/u);
    }
  });

  it("allows raw arguments only with explicit native opt-in and never allows NUL", () => {
    const raw = "two words\n雪";
    const allowsRawNativeArg = vi.fn((arg: string, previous: string | undefined) => previous === "--prompt" && arg.startsWith(raw));
    const rawPolicy = { ...policy, allowsRawNativeArg };
    const args = ["--prompt", raw];
    expect(() => assertCliArguments(args, rawPolicy)).toThrow(/command argument/u);
    expect(() => windowsCmdArguments(String.raw`F:\bin\cli.cmd`, args, rawPolicy)).toThrow(/command argument/u);
    expect(allowsRawNativeArg).not.toHaveBeenCalled();
    expect(() => assertCliArguments(args, rawPolicy, { allowRawNative: true })).not.toThrow();
    expect(allowsRawNativeArg).toHaveBeenCalledWith(raw, "--prompt");
    expect(() => assertCliArguments([raw], rawPolicy, { allowRawNative: true })).toThrow(/command argument/u);
    expect(() => assertCliArguments(["--prompt", raw + "\0"], rawPolicy, { allowRawNative: true })).toThrow(/command argument/u);
  });

  it("preserves raw arguments in a direct native process and closes stdin for an empty prompt", async () => {
    const script = 'console.log(JSON.stringify([process.argv[1], require("node:fs").readFileSync(0, "utf8")]));';
    const raw = "two words\n雪";
    const argumentPolicy = { ...policy, allowsRawNativeArg: (arg: string, previous: string | undefined) =>
      previous === "-e" && arg === script || previous === "--" && arg === raw };
    const received: string[] = [];
    const result = await runCliProcess({ file: process.execPath, cwd: root, env: buildCliChildEnv(process.env),
      args: ["-e", script, "--", raw], argumentPolicy, prompt: "", onLine: line => { received.push(line); }, diagnosticName: "Test CLI" });
    expect(result).toEqual(cleanExit);
    expect(received.map(line => JSON.parse(line))).toEqual([[raw, ""]]);
  });

  it("delivers raw prompt arguments to a Node script without allowing NUL", async () => {
    const file = join(root, "fixture.mjs");
    writeFileSync(file, "console.log(JSON.stringify(process.argv.slice(2)));\n");
    const options = { file, cwd: root, env: buildCliChildEnv(process.env),
      argumentPolicy: { ...policy, allowsRawNativeArg: (_arg: string, previous: string | undefined) => previous === "-p" } };
    const raw = "two words\n雪";
    const received: string[] = [];
    const result = await runCliProcess({ ...options, args: ["-p", raw], prompt: "",
      onLine: line => { received.push(line); }, diagnosticName: "Test CLI" });
    expect(result).toEqual(cleanExit);
    expect(received.map(line => JSON.parse(line))).toEqual([["-p", raw]]);
    expect(() => startCliProcess({ ...options, args: ["-p", raw + "\0"] })).toThrow(/command argument/u);
  });

  it.each(["shim.cmd", "shim.bat", "cmd.exe"])("does not enable raw arguments for %s", name => {
    expect(() => startCliProcess({ file: join(root, name), cwd: root, env: {}, args: ["two words"],
      argumentPolicy: { ...policy, allowsRawNativeArg: () => true } })).toThrow(/command argument/u);
  });

  it("accepts explicitly allowed shell-safe arguments without expanding the cmd grammar to metacharacters", () => {
    const script = String.raw`F:\bin\cli.cmd`;
    const staticPrompt = "Follow the instructions provided on stdin above.";
    const args = ["--tools", "Edit,Write,NotebookEdit", "--prompt", staticPrompt];
    const safePolicy = { ...policy, allowsSafeArg: (arg: string, previous: string | undefined) =>
      previous === "--tools" && arg === "Edit,Write,NotebookEdit" || previous === "--prompt" && arg === staticPrompt };
    expect(() => assertCliArguments(args, safePolicy)).not.toThrow();
    expect(() => assertCliArguments([staticPrompt], safePolicy)).toThrow(/command argument/u);
    expect(windowsCmdArguments(script, args, safePolicy)[4]).toBe(
      `""${script}" "--tools" "Edit,Write,NotebookEdit" "--prompt" "${staticPrompt}""`,
    );
    const permissivePolicy = { ...policy, allowsSafeArg: () => true };
    for (const char of ['"', "%", "!", "^", "&", "|", "<", ">", "(", ")", "\r", "\n", "\t", "\x7f", "\0"]) {
      const unsafe = [`a${char}b`];
      expect(() => assertCliArguments(unsafe, permissivePolicy)).toThrow(/command argument/u);
      expect(() => windowsCmdArguments(script, unsafe, permissivePolicy)).toThrow(/command argument/u);
    }
  });

  it.skipIf(!WINDOWS)("starts a nested Windows .cmd with spaces through the trusted interpreter", async () => {
    const dir = join(root, "Program Files", "deepseek HARNESS", "bin");
    mkdirSync(dir, { recursive: true });
    const script = join(dir, "dsh.cmd");
    writeFileSync(join(dir, "cmd.exe"), "never launched");
    writeFileSync(join(dir, "fixture.cjs"), "console.log(JSON.stringify(process.argv.slice(2)));\n");
    writeFileSync(script, `@"${process.execPath}" "%~dp0fixture.cjs" %*\r\n`);
    const args = ["exec", "-c", 'sandbox_mode="read-only"', "-"];
    const received: string[] = [];
    const result = await runCliProcess({ file: script, cwd: dir, env: buildCliChildEnv({ PATH: dir, COMSPEC: join(dir, "cmd.exe") }), args,
      argumentPolicy: policy, prompt: "", onLine: line => { received.push(line); }, diagnosticName: "Test CLI" });
    expect(result).toEqual(cleanExit);
    expect(received.map(line => JSON.parse(line))).toEqual([args]);
  });

  it("discovers explicit overrides, then platform candidates, then absolute PATH entries", () => {
    const explicit = join(root, "explicit.cjs");
    const platform = join(root, "platform.cjs");
    const fromPath = join(root, WINDOWS ? "test-cli.exe" : "test-cli");
    for (const file of [explicit, platform, fromPath]) { writeFileSync(file, ""); chmodSync(file, 0o755); }
    const spec = { binaryEnvVars: ["EXPLICIT"], defaultBinNames: ["test-cli"], platformCandidates: () => [platform] };
    const env = { EXPLICIT: explicit, PATH: `relative${delimiter}"${root}"` };
    expect(resolveCliBinary(env, spec)).toBe(explicit);
    expect(resolveCliBinary({ ...env, EXPLICIT: "bad\0path" }, spec)).toBe(platform);
    expect(resolveCliBinary({ PATH: env.PATH }, { ...spec, platformCandidates: () => [] })).toBe(fromPath);
    expect(resolveCliBinary({ PATH: "relative" }, { ...spec, platformCandidates: () => [] })).toBeUndefined();
  });

  it("inherits only public system keys and extras explicitly declared by the adapter", () => {
    const env = { PATH: root, LC_ALL: "C", OPENAI_API_KEY: "drop-this", OTHER_SECRET: "drop-this",
      codex_home: root, CUSTOM_STATE: root, NODE_OPTIONS: "drop-this" };
    const defaultHome = WINDOWS ? { USERPROFILE: homedir(), LOCALAPPDATA: join(homedir(), "AppData", "Local") } : { HOME: homedir() };
    expect(buildCliChildEnv(env)).toEqual({ PATH: root, LC_ALL: "C", ...defaultHome });
    expect(buildCliChildEnv(env, ["CODEX_HOME", "CUSTOM_STATE"])).toEqual({
      PATH: root, LC_ALL: "C", codex_home: root, CUSTOM_STATE: root, ...defaultHome,
    });
    if (WINDOWS) expect(buildCliChildEnv({ UserProfile: root })).toEqual({ UserProfile: root, LOCALAPPDATA: join(root, "AppData", "Local") });
  });

  it("matches explicitly allowed environment prefixes case-insensitively and ignores empty prefixes", () => {
    const env = { GOOGLE_CLOUD_PROJECT: "project", google_cloud_location: "location", GOOGLE_CLOUDY: "drop-this",
      UNRELATED: "drop-this", custom_flag: "1" };
    const child = buildCliChildEnv(env, ["CUSTOM_FLAG"], ["Google_Cloud_", ""]);
    expect(child).toEqual({ ...buildCliChildEnv({}), GOOGLE_CLOUD_PROJECT: "project", google_cloud_location: "location", custom_flag: "1" });
  });
});

describe("Codex capability detection", () => {
  it("builds modern exec/resume arguments but defaults to the original legacy flags", () => {
    mkdirSync(join(root, ".git"));
    const options = { cwd: root, modelId: "gpt-5.3-codex", readOnly: true, reasoningEffort: "max" as const };
    const hardening = ["-c", 'approval_policy="never"', "-c", "mcp_servers={}"];
    const modern = { modernFlags: true };
    expect(buildCodexCliArgs(options, modern)).toEqual([
      "exec", "--json", "-m", "gpt-5.3-codex", "--effort", "xhigh", "--sandbox", "read-only", ...hardening, "--web-search", "disabled", "-",
    ]);
    expect(buildCodexCliArgs({ ...options, threadId: "abc" }, modern)).toEqual([
      "exec", "resume", "--json", "-m", "gpt-5.3-codex", "--effort", "xhigh", "-c", 'sandbox_mode="read-only"',
      ...hardening, "--web-search", "disabled", "abc", "-",
    ]);
    expect(buildCodexCliArgs({ cwd: root, reasoningEffort: "minimal" }, modern)).toEqual([
      "exec", "--json", "--effort", "low", "--sandbox", "workspace-write", ...hardening, "-",
    ]);
    const legacy = ["exec", "--json", "-m", "gpt-5.3-codex", "-c", 'model_reasoning_effort="xhigh"', "-c", 'sandbox_mode="read-only"',
      ...hardening, "-c", 'web_search="disabled"', "-"];
    expect(buildCodexCliArgs(options)).toEqual(legacy);
    expect(buildCodexCliArgs(options, { modernFlags: false })).toEqual(legacy);
  });

  it("uses parsed modern flags in a turn, caches by file stamp, and falls back for old or unknown versions", async () => {
    const { file, env, versionFile, calls } = fixture("codex-cli 0.180.0");
    expect(parseCodexVersion("codex-cli 0.180.0")).toEqual({ major: 0, minor: 180, patch: 0 });
    expect(parseCodexVersion("codex-cli invalid")).toBeUndefined();
    expect(await probeCodexCapabilities(file, env)).toMatchObject({ modernFlags: true, version: { minor: 180 } });
    const run = createCodexStreamFn(model, { cwd: root, env, name: "fixture", readOnly: true, reasoningEffort: "high" });
    const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 0 }] });
    expect((await (await run(model, context)).result()).stopReason).toBe("stop");
    expect((await (await run(model, context)).result()).stopReason).toBe("stop");
    expect(calls().filter(args => args[0] === "--version")).toHaveLength(1);
    expect(calls()[1]).toEqual(["exec", "--json", "--effort", "high", "--sandbox", "read-only", "-c", 'approval_policy="never"',
      "-c", "mcp_servers={}", "--web-search", "disabled", "-"]);
    expect(calls()[2]).toEqual(["exec", "resume", "--json", "--effort", "high", "-c", 'sandbox_mode="read-only"', "-c",
      'approval_policy="never"', "-c", "mcp_servers={}", "--web-search", "disabled", "test-session", "-"]);
    for (const version of ["codex-cli 0.179.9", "codex-cli 0.180.0-rc.1", "unrecognized version banner"]) {
      writeFileSync(versionFile, version);
      const changed = new Date(statSync(file).mtimeMs + 3000);
      utimesSync(file, changed, changed);
      expect((await probeCodexCapabilities(file, env)).modernFlags).toBe(false);
      expect((await (await run(model, context)).result()).stopReason).toBe("stop");
      expect(calls().at(-1)).toContain('model_reasoning_effort="high"');
    }
    expect(calls().filter(args => args[0] === "--version")).toHaveLength(4);
  });

  it("allows deterministic capability injection without probing the binary", async () => {
    const { env, calls } = fixture("unrecognized banner");
    const run = createCodexStreamFn(model, { cwd: root, env, name: "fixture", capabilities: { modernFlags: true } });
    expect((await (await run(model, normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 0 }] }))).result()).stopReason).toBe("stop");
    expect(calls()).toEqual([["exec", "--json", "--sandbox", "workspace-write", "-c", 'approval_policy="never"', "-c", "mcp_servers={}", "-"]]);
  });
});

describe("CLI turn boundaries", () => {
  const options = { name: "Test CLI", generatedIdPrefix: "generated-" };
  const completed: CliTurnEvent = { type: "completed", usage: normalizeCliUsage({}) };
  const reply: CliTurnEvent = { type: "item", completed: true, failed: false, item: { kind: "reply", text: "reply" } };

  it.each(["single line", "paired lines"] as const)("consumes events from %s in order", async scenario => {
    const onSessionId = vi.fn();
    const session = new CliTurnSession(model, { reviewer: true, onSessionId }, { ...options, sessionIdLabel: "session" });
    const started = { type: "session", id: "test-id" } as const;
    const final = { type: "completed", usage: normalizeCliUsage({ input: 7, output: 2 }) } as const;
    const normalized = { all: [started, reply, final], first: [started, reply], second: [final] } as const;
    for (const line of scenario === "single line" ? ['{"t":"all"}'] : ['{"t":"first"}', '{"t":"second"}']) {
      session.consumeLine(line, value => normalized[value.t as keyof typeof normalized]);
    }
    await session.finish(cleanExit);
    expect(onSessionId).toHaveBeenCalledExactlyOnceWith("test-id");
    expect(await session.stream.result()).toMatchObject({
      stopReason: "stop", content: [{ type: "text", text: "reply" }], usage: { totalTokens: 9 },
    });
  });

  it.each(["oversized", "malformed"] as const)("never publishes a read-only reply after an %s line", async scenario => {
    const onTranscriptMessage = vi.fn();
    const onPublishedReply = vi.fn();
    const onSessionId = vi.fn();
    const session = new CliTurnSession(model, { readOnly: true, onTranscriptMessage, onPublishedReply, onSessionId }, options);
    const normalized = { session: { type: "session", id: "id" }, reply, completed } satisfies Record<string, CliTurnEvent>;
    const source = new PassThrough();
    const lines: string[] = [];
    const oversized = vi.fn();
    readBoundedLines(source, line => {
      lines.push(line);
      session.consumeLine(line, value => normalized[value.t as keyof typeof normalized]);
    }, oversized);
    source.write('{"t":"session"}\n{"t":"reply"}\n');
    if (scenario === "oversized") {
      const chunk = "é".repeat(MAX_LINE / 4);
      source.write(chunk);
      source.write(chunk);
      source.write("é\n");
    } else source.write("not json\n");
    await new Promise<void>(resolve => { source.once("end", resolve); source.end('{"t":"completed"}'); });
    expect(lines.at(-1)).toBe('{"t":"completed"}');
    expect(oversized).toHaveBeenCalledTimes(Number(scenario === "oversized"));
    try { await session.finish({ ...cleanExit, oversizedLine: oversized.mock.calls.length > 0 }); }
    catch (error) { session.fail(error); }
    expect(await session.stream.result()).toMatchObject({ stopReason: "error", content: [], errorMessage: /invalid event stream/u });
    expect(onTranscriptMessage).not.toHaveBeenCalled();
    expect(onPublishedReply).not.toHaveBeenCalled();
    expect(onSessionId).not.toHaveBeenCalled();
  });

  it("redacts tool IDs, names and output before truncation and de-duplicates a published reply", async () => {
    const marker = "private-marker";
    const onTranscriptMessage = vi.fn();
    const onPublishedReply = vi.fn();
    const session = new CliTurnSession(model, { redact: text => text.replaceAll(marker, "[redacted]"), onTranscriptMessage, onPublishedReply }, options);
    const tool: CliTurnEvent = { type: "item", completed: true, failed: false, item: {
      kind: "tool", toolType: "call", id: "x".repeat(124) + marker, call: { name: "n".repeat(124) + marker, arguments: { input: marker } },
      result: "x".repeat(8188) + marker,
    } };
    for (const event of [reply, tool, completed]) session.consumeLine("{}", () => event);
    await session.finish(cleanExit);
    const [progress, call, result] = onTranscriptMessage.mock.calls.map(([message]) => message);
    expect(progress.content[0]).toEqual({ type: "text", text: "reply" });
    expect(call.content[0]).toMatchObject({ id: "x".repeat(124) + "[red", name: "n".repeat(124) + "[red", arguments: { input: "[redacted]" } });
    expect(result.content[0].text).toBe("x".repeat(8188) + "[red");
    expect(onPublishedReply).toHaveBeenCalledTimes(1);
    expect(await session.stream.result()).toMatchObject({ stopReason: "stop" });
  });
});

it("registers all local CLI adapters in both protocol lists", () => {
  const protocols = ["codex-cli", "agy-cli", "gemini-cli", "claude-cli", "opencode-cli", "dsh-cli"] as const;
  expect(CLI_PROTOCOLS).toEqual(protocols);
  expect(EXTERNAL_PROTOCOLS).toEqual(["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai", ...protocols]);
  expect(PROVIDER_PROTOCOLS).toEqual(["openai-completions", "openai-responses", "anthropic", "google", ...protocols]);
  const adapters = listCliAdapters();
  expect(adapters.map(adapter => adapter.protocol)).toEqual(protocols);
  for (const adapter of adapters) {
    expect(adapter).toBe(getCliAdapter(adapter.protocol));
    expect(Object.isFrozen(adapter)).toBe(true);
  }
});

it.each([
  ["global", "models"],
  ["workspace", "models"],
  ["global", "providers"],
  ["workspace", "providers"],
] as const)("redacts host CLI credentials, not relay URLs or mode flags, for %s %s", (layer, kind) => {
  const env = {
    GEMINI_API_KEY: "fixture-gemini-value-abcdefgh",
    ANTHROPIC_API_KEY: "fixture-anthropic-value-ijklmnop",
    ANTHROPIC_AUTH_TOKEN: "fixture-relay-value-qrstuvwx",
    ANTHROPIC_BASE_URL: "https://relay.example.test",
    GOOGLE_GENAI_USE_VERTEXAI: "true",
    CLAUDE_CODE_USE_BEDROCK: "1",
    CLAUDE_CODE_USE_VERTEX: "0",
  };
  const options = { globalConfigPath: join(root, "global.json"), env };
  const workspaceDir = join(root, ".agent-team");
  const file = layer === "global" ? options.globalConfigPath : join(workspaceDir, "models.json");
  const records = Object.fromEntries((["gemini-cli", "claude-cli"] as const).map(protocol => {
    const { defaultBaseUrl: baseUrl } = getCliAdapter(protocol);
    return [protocol, { protocol, baseUrl, ...(kind === "models" ? { modelId: "default" } : {}) }];
  }));
  const nonSecrets = `ANTHROPIC_BASE_URL=${env.ANTHROPIC_BASE_URL} GOOGLE_GENAI_USE_VERTEXAI=true CLAUDE_CODE_USE_BEDROCK=1 CLAUDE_CODE_USE_VERTEX=0`;
  const text = `${env.GEMINI_API_KEY} ${env.ANTHROPIC_API_KEY} ${env.ANTHROPIC_AUTH_TOKEN} ${nonSecrets}`;
  expect(loadModelRegistry(root, options).redact(text)).toBe(text);
  if (layer === "workspace") mkdirSync(workspaceDir);
  writeFileSync(file, JSON.stringify({ [kind]: records }));
  expect(loadModelRegistry(root, options).redact(text)).toBe(`[redacted] [redacted] [redacted] ${nonSecrets}`);
});

it("keeps a session only across switches within the same CLI protocol", async () => {
  const { env, calls } = fixture("codex-cli 0.180.0");
  const adapter = getCliAdapter("codex-cli");
  const settings = { workspaceRoot: root, home: root, env };
  await saveModelProvider(settings, "workspace", { id: "cli", displayName: "Local CLI", protocol: adapter.protocol, baseUrl: adapter.defaultBaseUrl,
    models: [{ id: "default", alias: "cli-one" }, { id: "gpt-5.3-codex", alias: "cli-two" }] });
  await saveModelProvider(settings, "workspace", { id: "api", displayName: "Local HTTP", protocol: "openai-completions", baseUrl: "http://127.0.0.1/v1",
    models: [{ id: "model", alias: "api-model" }] });
  const board = new TaskBoard({ workspaceRoot: root, boardId: "default" });
  const runtime = new ExternalRuntime({ policyText: "Test fixture policy", home: root, env, globalConfigPath: join(root, "global.json") });
  try {
    const { member_id } = await runtime.spawn(board, { name: "worker", modelAlias: "cli-one", rolePrompt: "Test fixture", initialMessage: "first" });
    await runtime.wait(board, { timeoutSeconds: 5 });
    const record = runtime["boardState"](board).members.get(member_id)!;
    expect(record.cliSessionId).toBe("test-session");
    await runtime.switchModel(board, member_id, "cli-two", { reasoningEffort: "medium" });
    expect(record.cliSessionId).toBe("test-session");
    await runtime.message(board, { memberId: member_id, message: "resume" });
    await runtime.wait(board, { timeoutSeconds: 5 });
    expect(calls().at(-1)?.slice(0, 2)).toEqual(["exec", "resume"]);
    await runtime.switchModel(board, member_id, "api-model");
    expect(record.cliSessionId).toBeUndefined();
    record.cliSessionId = "stale-id";
    await runtime.switchModel(board, member_id, "cli-one");
    expect(record.cliSessionId).toBeUndefined();
    await runtime.message(board, { memberId: member_id, message: "fresh" });
    await runtime.wait(board, { timeoutSeconds: 5 });
    expect(calls().at(-1)?.slice(0, 2)).toEqual(["exec", "--json"]);
  } finally {
    await runtime.close();
    await board.close();
  }
});
