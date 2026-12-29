import { constants, existsSync, readdirSync } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { isJsonObject, type JsonObject } from "../../../state-files.js";
import { TeamError } from "../../../types.js";
import type { ReasoningEffort } from "../../config.js";
import { isLoopbackHost } from "../../configured-json.js";
import { ConfiguredJsonError } from "../../provider-diagnostic.js";
import { boundedInteger, MAX_CATALOG_MODELS, MAX_CONTEXT_WINDOW, type ProviderCatalogModel } from "../../provider-presets.js";
import { assertCliArguments, candidateStat, readEnvValue, resolveCliBinary, type CliArgumentPolicy, type CliBinarySpec } from "../binary.js";
import { changedWorkspaceFile, CliTurnSession, messageText, normalizeCliUsage, type CliToolEvent, type CliTurnEvent } from "../jsonl-stream.js";
import { buildCliChildEnv, runCliProcess } from "../process.js";
import { buildCliPrompt, type CliMember } from "../prompt.js";
import { CLI_DEFAULT_BASE_URLS, CLI_DISPLAY_NAMES, codexCliModels } from "../protocol-metadata.js";
import type { CliAdapterDescriptor } from "../registry.js";

const CLI_NAME = "Codex CLI";
const PROTOCOL = "codex-cli";
const INSTALL_HINT = "Install Codex CLI or set AGENT_TEAM_CODEX_BIN or COMMANDCODEX_CODEX_BIN to its executable.";
const READ_ONLY_VIOLATIONS = new Set(["file_change", "patch", "apply_patch", "mcp_tool_call", "web_search"]);
const BINARY_ENV_VARS = ["AGENT_TEAM_CODEX_BIN", "COMMANDCODEX_CODEX_BIN"] as const;
const EXTRA_CHILD_ENV = ["CODEX_HOME", ...BINARY_ENV_VARS] as const;

function allowsCodexGlobalMcp(env: NodeJS.ProcessEnv): boolean {
  return readEnvValue(env, "AGENT_TEAM_CODEX_ALLOW_GLOBAL_MCP")?.trim() === "1";
}

const binarySpec = {
  binaryEnvVars: BINARY_ENV_VARS,
  defaultBinNames: ["codex"],
  strictBinaryEnvVars: [BINARY_ENV_VARS[0]],
  preferPathBeforePlatformCandidates: true,
  pathExtensions: process.platform === "win32" ? [".exe", ".cmd", "", ".bat"] : ["", ".exe", ".cmd"],
  platformCandidates(env, platform) {
    if (platform !== "win32") return [];
    const userHome = readEnvValue(env, "USERPROFILE") || (() => { try { return homedir(); } catch { return ""; } })();
    const local = readEnvValue(env, "LOCALAPPDATA") ?? (userHome ? path.join(userHome, "AppData", "Local") : undefined);
    if (!local) return [];
    const bin = path.join(local, "OpenAI", "Codex", "bin");
    try {
      return readdirSync(bin, { withFileTypes: true })
        .filter(entry => entry.isDirectory())
        .map(entry => path.join(bin, entry.name))
        .map(dir => ({ dir, time: candidateStat(dir)?.mtimeMs ?? 0 }))
        .sort((a, b) => b.time - a.time)
        .map(({ dir }) => path.join(dir, "codex.exe"));
    } catch { return []; }
  },
} satisfies CliBinarySpec;

export function resolveCodexBinary(env: NodeJS.ProcessEnv): string | undefined {
  return resolveCliBinary(env, binarySpec);
}

export function buildCodexChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return buildCliChildEnv(env, EXTRA_CHILD_ENV);
}

export function assertCodexTarget(hostname: string, credentials: { apiKey?: unknown; apiKeyEnv?: unknown }): void {
  if (!isLoopbackHost(hostname) || credentials.apiKey !== undefined || credentials.apiKeyEnv !== undefined) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", `${PROTOCOL} requires a loopback baseUrl without apiKey or apiKeyEnv`, { field: "protocol" });
  }
}

export function assertCodexModelId(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/u.test(value)) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", `Invalid ${PROTOCOL} modelId: use 1–128 letters, digits, or . _ : / @ -, starting with a letter or digit.`, { field: "modelId" });
  }
}

const assignment = (arg: string): boolean => /^(?:mcp_servers=\{\}|sandbox_mode="(?:read-only|workspace-write)"|approval_policy="never"|web_search="disabled"|model_reasoning_effort="(?:minimal|low|medium|high|xhigh)")$/u.test(arg);
const argumentPolicy: CliArgumentPolicy = {
  commandName: "Codex",
  validate(arg, previous) {
    if (previous === "-m") assertCodexModelId(arg);
    if (previous === "-c" && !assignment(arg)) throw new Error("Invalid Codex command argument.");
  },
  allowsAssignment: (arg, previous) => previous === "-c" && assignment(arg),
};

export interface CodexVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease?: string;
}

export interface CodexCapabilities {
  readonly version?: CodexVersion;
  readonly modernFlags: boolean;
}

interface CodexArgs {
  cwd: string;
  threadId?: string | undefined;
  modelId?: string;
  reasoningEffort?: ReasoningEffort | undefined;
  readOnly?: boolean;
  allowGlobalMcp?: boolean;
  capabilities?: CodexCapabilities;
}

export function buildCodexCliArgs({ cwd, threadId, modelId, reasoningEffort, readOnly, allowGlobalMcp, capabilities }: CodexArgs,
  detected = capabilities): string[] {
  const modern = detected?.modernFlags === true;
  const args = threadId ? ["exec", "resume", "--json"] : ["exec", "--json"];
  if (modelId && modelId !== "default" && modelId !== "inherit") args.push("-m", modelId);
  if (reasoningEffort && reasoningEffort !== "off") {
    const effort = reasoningEffort === "max" ? "xhigh" : reasoningEffort;
    if (modern) args.push("--effort", effort === "minimal" ? "low" : effort);
    else args.push("-c", `model_reasoning_effort="${effort}"`);
  }
  const sandbox = readOnly ? "read-only" : "workspace-write";
  // exec resume does not support --sandbox in 0.180.0; never lose the override on resume.
  if (modern && !threadId) args.push("--sandbox", sandbox);
  else args.push("-c", `sandbox_mode="${sandbox}"`);
  args.push("-c", 'approval_policy="never"');
  if (readOnly || allowGlobalMcp !== true) args.push("-c", "mcp_servers={}");
  if (readOnly) args.push(...(modern ? ["--web-search", "disabled"] : ["-c", 'web_search="disabled"']));
  let dir = path.resolve(cwd);
  while (!existsSync(path.join(dir, ".git"))) {
    const parent = path.dirname(dir);
    if (parent === dir) {
      args.push("--skip-git-repo-check");
      break;
    }
    dir = parent;
  }
  if (threadId) args.push(threadId);
  args.push("-");
  return args;
}

export function parseCodexVersion(text: string): CodexVersion | undefined {
  const match = /^(?:codex-cli|codex)\s+(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([\w-]+(?:\.[\w-]+)*))?(?:\+[\w-]+(?:\.[\w-]+)*)?$/u.exec(text.trim());
  if (!match) return;
  const [major, minor, patch] = match.slice(1, 4).map(Number) as [number, number, number];
  if (![major, minor, patch].every(Number.isSafeInteger)) return;
  return { major, minor, patch, ...(match[4] ? { prerelease: match[4] } : {}) };
}

const LEGACY: CodexCapabilities = Object.freeze({ modernFlags: false });
const capabilityCache = new Map<string, { mtimeMs: number; capabilities: CodexCapabilities }>();

async function readVersion(file: string, env: NodeJS.ProcessEnv, signal: AbortSignal | undefined, timeout: AbortSignal) {
  const probe = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const mtimeMs = candidateStat(file)?.mtimeMs;
  let appeared = false;
  let version: CodexVersion | undefined;
  const { code, oversizedLine } = await runCliProcess({
    file, cwd: process.cwd(), args: ["--version"], env: buildCodexChildEnv(env), argumentPolicy,
    signal: probe, prompt: "", diagnosticName: CLI_NAME,
    onLine(line) { appeared = true; version ??= parseCodexVersion(line); },
  });
  if (code !== 0 || !appeared) return;
  const capabilities: CodexCapabilities = version && !oversizedLine ? Object.freeze({
    version: Object.freeze(version),
    modernFlags: version.major > 0 || version.minor > 180 || (version.minor === 180 && (version.patch > 0 || !version.prerelease)),
  }) : LEGACY;
  if (mtimeMs !== undefined && mtimeMs === candidateStat(file)?.mtimeMs) {
    capabilityCache.delete(file);
    if (capabilityCache.size >= 128) capabilityCache.delete(capabilityCache.keys().next().value!);
    capabilityCache.set(file, { mtimeMs, capabilities });
  }
  return capabilities;
}

export async function probeCodexCapabilities(file: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<CodexCapabilities> {
  signal?.throwIfAborted();
  const cached = capabilityCache.get(file);
  if (cached && cached.mtimeMs === candidateStat(file)?.mtimeMs) return cached.capabilities;
  try { return await readVersion(file, env, signal, AbortSignal.timeout(5000)) ?? LEGACY; } catch {
    signal?.throwIfAborted();
    return LEGACY;
  }
}

export async function probeCodexBinary(env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<void> {
  const timeout = AbortSignal.timeout(5000);
  // Explicit settings checks remain live; caching is only for capability detection in turns.
  const file = resolveCodexBinary(env);
  try {
    if (file && await readVersion(file, env, signal, timeout)) return;
  } catch {
    // Don't expose process errors or stderr through provider settings.
  }
  if (signal?.aborted) throw new TeamError("TEAM_INVALID_ARGUMENT", "Model provider request was cancelled.");
  throw new ConfiguredJsonError(timeout.aborted ? "timeout" : "cli_unavailable");
}

const MAX_CACHE_BYTES = 2 * 1024 * 1024;
const CACHE_NAME = "models_cache.json";
const CACHE_REASONING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const satisfies readonly ReasoningEffort[];

async function readCodexModelsCache(env: NodeJS.ProcessEnv): Promise<unknown> {
  try {
    const configured = readEnvValue(env, "CODEX_HOME");
    const windows = process.platform === "win32";
    const fullyQualified = configured && path.isAbsolute(configured) && !configured.includes("\0")
      && (!windows || /^(?:[a-z]:[\\/]|[\\/]{2}[^?.\\/])/iu.test(configured));
    const home = fullyQualified ? configured : path.join(homedir(), ".codex");
    const file = path.join(home, CACHE_NAME);
    const before = await lstat(file, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > MAX_CACHE_BYTES) return;
    // Windows lacks O_NOFOLLOW. Also check for file path redirection beyond
    // what lstat recognizes as symbolic links (allowing a redirected home).
    if (windows && path.relative(path.join(await realpath(home), CACHE_NAME), await realpath(file))) return;
    const flags = constants.O_RDONLY | (windows ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const handle = await open(file, flags);
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== before.dev || opened.ino !== before.ino
        || opened.size !== before.size) return;
      // Never read beyond the checked size, even if the cache grows after stat.
      const bytes = Buffer.alloc(Number(opened.size));
      for (let offset = 0; offset < bytes.length;) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (bytesRead === 0) return;
        offset += bytesRead;
      }
      const after = await handle.stat({ bigint: true });
      if (after.size !== opened.size || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs || after.nlink !== 1n) return;
      return JSON.parse(bytes.toString("utf8")) as unknown;
    } finally {
      await handle.close();
    }
  } catch { /* A missing, unsafe or stale cache does not prevent using Codex. */ }
}

export async function discoverCodexModels(env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<ProviderCatalogModel[]> {
  await probeCodexBinary(env, signal);
  const cache = await readCodexModelsCache(env);
  if (signal?.aborted) throw new TeamError("TEAM_INVALID_ARGUMENT", "Model provider request was cancelled.");
  const models: ProviderCatalogModel[] = codexCliModels();
  if (!isJsonObject(cache) || !Array.isArray(cache.models)) return models;
  const seen = new Set(models.map(({ id }) => id));
  // Prefer explicitly listed entries for duplicates and the catalog limit.
  for (const listed of [true, false]) {
    for (const row of cache.models) {
      if (models.length >= MAX_CATALOG_MODELS) return models;
      if (!isJsonObject(row) || row.visibility === "hide" || (row.visibility === "list") !== listed) continue;
      const id = row.slug;
      try { assertCodexModelId(id); } catch { continue; }
      if (seen.has(id)) continue;
      seen.add(id);
      const contextWindow = boundedInteger(row.context_window, MAX_CONTEXT_WINDOW);
      const reasoningEffort = CACHE_REASONING_LEVELS.find(effort => effort === row.default_reasoning_level);
      models.push({ id, ...(typeof row.display_name === "string" ? { label: row.display_name } : {}),
        ...(contextWindow === undefined ? {} : { contextWindow }), ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      });
    }
  }
  return models;
}

function codexTool(item: JsonObject, toolType: string, done: boolean, failed: boolean, cwd: string): CliToolEvent | undefined {
  const tool: CliToolEvent = { kind: "tool", toolType, ...(typeof item.id === "string" ? { id: item.id } : {}) };
  switch (toolType) {
    case "command_execution": case "command": {
      tool.activity = { state: "running_cmd", tool: "run_command" };
      if (!done && (typeof item.command !== "string" || !item.command)) return tool;
      tool.call = { name: "run_command", arguments: { command: typeof item.command === "string" ? item.command : "" } };
      tool.resultPrefix = "Exit code: " + (typeof item.exit_code === "number" ? item.exit_code : "unknown") + "\n";
      tool.result = item.aggregated_output ?? item.output ?? item.error ?? item.stdout ?? item.stderr;
      return tool;
    }
    case "file_change": case "patch": case "apply_patch": {
      tool.activity = { state: "coding", tool: "edit_file", always: true };
      if (!done) return tool;
      const files = new Set<string>();
      const changes = Array.isArray(item.changes) ? item.changes : [];
      for (const change of [item, ...changes]) {
        const file = changedWorkspaceFile(cwd, change);
        if (file) files.add(file);
      }
      tool.modifiedFiles = [...files];
      tool.call = { name: "edit_file", arguments: { files: tool.modifiedFiles } };
      const status = typeof item.status === "string" ? item.status : failed ? "failed" : "completed";
      tool.result = [status, ...files].join("\n");
      return tool;
    }
    case "web_search": case "mcp_tool_call": {
      tool.activity = { state: "reading", tool: toolType };
      tool.call = toolType === "web_search" ? {
        name: toolType, arguments: { query: item.query ?? (isJsonObject(item.action) ? item.action.query : undefined) },
      } : {
        name: [item.server, item.tool].filter(value => typeof value === "string" && value).join("/") || toolType,
        arguments: item.arguments ?? item.args ?? {},
      };
      tool.result = item.error ?? item.result ?? item.results ?? item.output ?? item.status ?? (failed ? "failed" : "completed");
      return tool;
    }
    default: return;
  }
}

function normalizeCodexEvent(event: JsonObject, cwd: string, readOnly: boolean): CliTurnEvent | undefined {
  if (typeof event.type !== "string") return { type: "malformed" };
  const itemType = event.type.startsWith("item.") && isJsonObject(event.item) ? event.item.type : undefined;
  if (readOnly && (READ_ONLY_VIOLATIONS.has(event.type)
    || (typeof itemType === "string" && READ_ONLY_VIOLATIONS.has(itemType)))) {
    return { type: "violation", message: "Codex CLI read-only violation: file changes, MCP tool calls and web search are disabled." };
  }
  switch (event.type) {
    case "thread.started": case "session.started": return { type: "session", id: event.thread_id ?? event.session_id };
    case "turn.completed": {
      const usage = isJsonObject(event.usage) ? event.usage : {};
      return { type: "completed", usage: normalizeCliUsage({ input: usage.input_tokens, cacheRead: usage.cached_input_tokens, output: usage.output_tokens }) };
    }
    case "turn.failed": case "error": {
      const message = isJsonObject(event.error) ? event.error.message : event.message ?? event.error;
      return { type: "failure", failedTurn: event.type === "turn.failed", message, retrying: typeof message === "string" && /^reconnecting\b/iu.test(message.trim()) };
    }
    case "item.started": case "item.completed": {
      const item = event.item;
      if (!isJsonObject(item) || typeof item.type !== "string") return { type: "malformed" };
      const completed = event.type === "item.completed";
      const malformed = (item.status != null && typeof item.status !== "string") || (item.exit_code != null && typeof item.exit_code !== "number");
      const failed = item.status === "failed" || (typeof item.exit_code === "number" && item.exit_code !== 0)
        || item.is_error === true || item.error != null || (isJsonObject(item.result) && item.result.isError === true);
      const base = { type: "item", completed, malformed, failed } as const;
      if (item.type === "reasoning") return { ...base, item: { kind: "thinking", text: completed ? messageText(item.text ?? item.summary ?? item.content) : "" } };
      if (item.type === "agent_message" || item.type === "assistant_message" || item.type === "message") {
        return { ...base, item: { kind: "reply", text: completed ? messageText(item.text ?? item.content) : "" } };
      }
      const tool = codexTool(item, item.type, completed, failed, cwd);
      return tool ? { ...base, item: tool } : base;
    }
  }
}

interface CodexMember extends Omit<CliMember, "sessionId" | "onSessionId">, Omit<CodexArgs, "allowGlobalMcp"> {
  onThreadId?: (id: string) => void;
}

function createCodexCliStreamFn(model: Model<Api>, member: CliMember & { capabilities?: CodexCapabilities }): StreamFn {
  return (_model, context, options) => {
    const signal = options?.signal;
    const turn = new CliTurnSession(model, { ...member, onSessionId(id) {
      member.sessionId = id;
      member.onSessionId?.(id);
    } }, { name: CLI_NAME, generatedIdPrefix: "codex-", sessionIdLabel: "thread" });
    async function run(): Promise<void> {
      signal?.throwIfAborted();
      const argsSpec = {
        cwd: member.cwd, readOnly: turn.readOnly, threadId: member.sessionId, modelId: model.id,
        allowGlobalMcp: !turn.readOnly && allowsCodexGlobalMcp(member.env),
        reasoningEffort: options && Object.hasOwn(options, "reasoning") ? options.reasoning : member.reasoningEffort,
      };
      const prompt = buildCliPrompt({ ...member, readOnly: turn.readOnly }, context, CLI_NAME);
      const legacyArgs = buildCodexCliArgs(argsSpec);
      assertCliArguments(legacyArgs, argumentPolicy);
      const file = resolveCodexBinary(member.env);
      if (!file) throw new Error(INSTALL_HINT);
      const capabilities = member.capabilities ?? await probeCodexCapabilities(file, member.env, signal);
      const args = capabilities.modernFlags ? buildCodexCliArgs(argsSpec, capabilities) : legacyArgs;
      const result = await runCliProcess({
        file, cwd: member.cwd, env: buildCodexChildEnv(member.env), args, argumentPolicy, signal, prompt,
        onLine: line => turn.consumeLine(line, event => normalizeCodexEvent(event, member.cwd, turn.readOnly)),
        redact: turn.redact, diagnosticName: CLI_NAME,
      });
      await turn.finish(result);
    }
    void run().catch((error: unknown) => turn.fail(error, signal));
    return turn.stream;
  };
}

/** Legacy public shape: keep reading/updating threadId on the supplied member. */
export function createCodexStreamFn(model: Model<Api>, member: CodexMember): StreamFn {
  return createCodexCliStreamFn(model, {
    ...member,
    get sessionId() { return member.threadId; },
    set sessionId(id) { member.threadId = id; },
    onSessionId(id) { member.onThreadId?.(id); },
  });
}

export const codexAdapter = {
  protocol: PROTOCOL,
  displayName: CLI_DISPLAY_NAMES[PROTOCOL],
  name: CLI_NAME,
  defaultBaseUrl: CLI_DEFAULT_BASE_URLS[PROTOCOL],
  binaryEnvVars: BINARY_ENV_VARS,
  defaultBinNames: binarySpec.defaultBinNames,
  extraChildEnvKeys: EXTRA_CHILD_ENV,
  credentialMode: "loopback_no_key",
  supportsEffort: true,
  supportsModelOverride: true,
  supportsDynamicDiscovery: true,
  requiresRunCommandForWrite: true,
  readOnlyPolicy: "unless_shell_enabled",
  fallbackModels: codexCliModels,
  discoverModels: discoverCodexModels,
  probe: probeCodexBinary,
  createStreamFn: createCodexCliStreamFn,
  assertModelId: assertCodexModelId,
  assertTarget: assertCodexTarget,
} satisfies CliAdapterDescriptor;
