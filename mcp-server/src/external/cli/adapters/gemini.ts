import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { isJsonObject, type JsonObject } from "../../../state-files.js";
import { TeamError } from "../../../types.js";
import type { ReasoningEffort } from "../../config.js";
import { isLoopbackHost } from "../../configured-json.js";
import { ConfiguredJsonError } from "../../provider-diagnostic.js";
import { boundedInteger, MAX_CATALOG_MODELS, MAX_CONTEXT_WINDOW, MAX_OUTPUT_TOKENS, type ProviderCatalogModel } from "../../provider-presets.js";
import { conservativeRedact, redactCredentialShapes, REDACTED } from "../../redaction-shapes.js";
import { assertCliArguments, readEnvValue, resolveCliBinary, type CliArgumentPolicy, type CliBinarySpec } from "../binary.js";
import { changedWorkspaceFile, CliTurnSession, MAX_LINE, messageText, normalizeCliUsage, type CliToolEvent, type CliTurnEvent } from "../jsonl-stream.js";
import { buildCliChildEnv, runCliProcess } from "../process.js";
import { buildCliPrompt, type CliMember } from "../prompt.js";
import { CLI_DEFAULT_BASE_URLS, CLI_DISPLAY_NAMES, geminiCliModels } from "../protocol-metadata.js";
import type { CliAdapterDescriptor } from "../registry.js";

export { geminiCliModels } from "../protocol-metadata.js";

const PROTOCOL = "gemini-cli";
const CLI_NAME = "Gemini CLI";
export const GEMINI_CLI_DISPLAY_NAME = CLI_DISPLAY_NAMES[PROTOCOL];
export const GEMINI_CLI_DEFAULT_BASE_URL = CLI_DEFAULT_BASE_URLS[PROTOCOL];
export const GEMINI_STDIN_PROMPT = "Follow the instructions provided on stdin above.";
const INSTALL_HINT = "Gemini CLI could not start. Install it or set AGENT_TEAM_GEMINI_BIN to its executable.";
const BINARY_ENV_VARS = ["AGENT_TEAM_GEMINI_BIN"] as const;
const SENSITIVE_CHILD_ENV = ["GEMINI_API_KEY"] as const;
const EXTRA_CHILD_ENV = [...SENSITIVE_CHILD_ENV, "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_APPLICATION_CREDENTIALS", ...BINARY_ENV_VARS] as const;
const EXTRA_CHILD_PREFIXES = ["GOOGLE_CLOUD_"] as const;
const READ_TOOLS = new Set(["read_file", "read_many_files", "list_directory", "glob", "grep", "grep_search", "search_file_content"]);
const FILE_WRITE_TOOLS = /(?:write|edit|patch|replace|delete|move|rename|create|update)_?files?\b|^(?:edit|replace|apply_patch)$/iu;
const READ_ONLY_VIOLATION = "Gemini CLI read-only violation: only known workspace-reading tools are permitted.";
const binarySpec = {
  binaryEnvVars: BINARY_ENV_VARS,
  strictBinaryEnvVars: BINARY_ENV_VARS,
  defaultBinNames: ["gemini"],
  pathExtensions: process.platform === "win32" ? [".exe", ".cmd", "", ".bat"] : [""],
} satisfies CliBinarySpec;

export function resolveGeminiBinary(env: NodeJS.ProcessEnv): string | undefined {
  return resolveCliBinary(env, binarySpec);
}

export function buildGeminiChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const child = buildCliChildEnv(env, EXTRA_CHILD_ENV, EXTRA_CHILD_PREFIXES);
  // Agent Team has already authorized this workspace. Without this, headless
  // Gemini can reject a new worktree or silently replace plan mode.
  child.GEMINI_CLI_TRUST_WORKSPACE = "true";
  return child;
}

function assertGeminiTarget(hostname: string, credentials: { apiKey?: unknown; apiKeyEnv?: unknown }): void {
  if (!isLoopbackHost(hostname) || credentials.apiKey !== undefined || credentials.apiKeyEnv !== undefined) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", `${PROTOCOL} requires a loopback baseUrl without apiKey or apiKeyEnv`, { field: "protocol" });
  }
}

function assertGeminiModelId(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/u.test(value)) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", `Invalid ${PROTOCOL} modelId: use 1–128 letters, digits, or . _ : / @ -, starting with a letter or digit.`, { field: "modelId" });
  }
}

const argumentPolicy: CliArgumentPolicy = {
  commandName: CLI_NAME,
  validate(arg, previous) {
    if (previous === "-m") assertGeminiModelId(arg);
    if (previous === "--resume" && !/^[a-z0-9][a-z0-9_.:-]{0,255}$/iu.test(arg)) throw new Error("Invalid Gemini CLI session ID.");
  },
  allowsSafeArg: (arg, previous) => previous === "-p" && arg === GEMINI_STDIN_PROMPT,
};

export function buildGeminiCliArgs({ modelId, readOnly, sessionId }: {
  modelId?: string; readOnly?: boolean; sessionId?: string | undefined; reasoningEffort?: ReasoningEffort;
}): string[] {
  const args = ["-o", "stream-json"];
  if (modelId && modelId !== "default" && modelId !== "inherit") args.push("-m", modelId);
  // Sandbox mode needs a container runtime on Windows. CLI plan mode and the
  // event guard below are separate from the container-based flag.
  args.push("--approval-mode", readOnly ? "plan" : "yolo");
  if (sessionId) args.push("--resume", sessionId);
  args.push("-p", GEMINI_STDIN_PROMPT);
  return args;
}

export async function probeGeminiBinary(env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<void> {
  const timeout = AbortSignal.timeout(5000);
  const file = resolveGeminiBinary(env);
  try {
    if (file) {
      let appeared = false;
      const result = await runCliProcess({ file, cwd: process.cwd(), args: ["--version"], env: buildGeminiChildEnv(env), argumentPolicy,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout, prompt: "", diagnosticName: CLI_NAME,
        onLine() { appeared = true; },
      });
      if (result.code === 0 && appeared && !result.oversizedLine && !signal?.aborted) return;
    }
  } catch { /* Probe diagnostics expose only fixed messages. */ }
  if (signal?.aborted) throw new TeamError("TEAM_INVALID_ARGUMENT", "Model provider request was cancelled.");
  throw new ConfiguredJsonError(timeout.aborted ? "timeout" : "cli_unavailable");
}

const modelArgumentPolicy: CliArgumentPolicy = {
  commandName: CLI_NAME,
  validate(arg, previous) {
    const expected = previous === undefined ? "models" : previous === "models" ? "-o" : previous === "-o" ? "json" : undefined;
    if (arg !== expected) throw new Error("Invalid Gemini CLI discovery argument.");
  },
};

export async function discoverGeminiModels(env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<ProviderCatalogModel[]> {
  const timeout = AbortSignal.timeout(10_000);
  const lines: string[] = [];
  let bytes = 0;
  let succeeded = false;
  try {
    const file = resolveGeminiBinary(env);
    if (file) {
      const result = await runCliProcess({
        file, cwd: process.cwd(), args: ["models", "-o", "json"], env: buildGeminiChildEnv(env), argumentPolicy: modelArgumentPolicy,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout, prompt: "", diagnosticName: CLI_NAME,
        onLine(line) {
          bytes += Buffer.byteLength(line) + 1;
          if (bytes > 2 * 1024 * 1024) throw new Error("Gemini CLI discovery output is too large.");
          lines.push(line);
        },
      });
      succeeded = result.code === 0 && !result.oversizedLine;
    }
  } catch { /* Discovery diagnostics expose only fixed messages. */ }
  if (signal?.aborted) throw new TeamError("TEAM_INVALID_ARGUMENT", "Model provider request was cancelled.");
  if (!succeeded || timeout.aborted) throw new ConfiguredJsonError(timeout.aborted ? "timeout" : "cli_unavailable");

  const models: ProviderCatalogModel[] = geminiCliModels();
  let rows: unknown;
  try { rows = JSON.parse(lines.join("\n").trim()); } catch { return models; }
  if (!Array.isArray(rows)) return models;
  const seen = new Set(models.map(({ id }) => id));
  for (const row of rows) {
    if (models.length >= MAX_CATALOG_MODELS) break;
    if (!isJsonObject(row)) continue;
    const id = row.modelId ?? row.id;
    try { assertGeminiModelId(id); } catch { continue; }
    if (seen.has(id)) continue;
    seen.add(id);
    const label = row.displayName ?? row.name;
    const limits = isJsonObject(row.contextLimits) ? row.contextLimits : {};
    const contextWindow = boundedInteger(limits.inputTokens, MAX_CONTEXT_WINDOW);
    const maxTokens = boundedInteger(limits.outputTokens, Math.min(MAX_OUTPUT_TOKENS, contextWindow ?? MAX_OUTPUT_TOKENS));
    models.push({ id, ...(typeof label === "string" ? { label } : {}),
      ...(contextWindow === undefined ? {} : { contextWindow }), ...(maxTokens === undefined ? {} : { maxTokens }),
    });
  }
  return models;
}

function toolFailure(event: JsonObject): boolean {
  return event.status === "error" || event.status === "failed" || event.is_error === true || event.error != null;
}

function failure(event: JsonObject): CliTurnEvent {
  return { type: "failure", failedTurn: true, retrying: false,
    message: isJsonObject(event.error) ? event.error.message : event.error ?? event.message };
}

function item(value: CliToolEvent | { kind: "reply" | "thinking"; text: string }, completed = true, failed = false): CliTurnEvent {
  return { type: "item", completed, failed, item: value };
}

function geminiEventParser(cwd: string, readOnly: boolean) {
  let reply = "";
  let terminal = false;
  const calls = new Map<string, { name: string; args: unknown }>();
  const malformed = { type: "malformed" } as const;
  const violation = { type: "violation", message: READ_ONLY_VIOLATION } as const;
  return (event: JsonObject): CliTurnEvent | readonly CliTurnEvent[] | undefined => {
    if (typeof event.type !== "string" || terminal) return malformed;
    switch (event.type) {
      case "init": return { type: "session", id: event.session_id };
      case "message": {
        if (event.role !== "assistant") return;
        const text = messageText(event.content);
        if (event.thought === true || event.thinking === true) return item({ kind: "thinking", text });
        if (event.delta === true) {
          if (reply.length + text.length > MAX_LINE) return malformed;
          reply += text;
        } else if (text) reply = text;
        return;
      }
      case "thinking": case "reasoning":
        return item({ kind: "thinking", text: messageText(event.content ?? event.text ?? event.thinking) });
      case "tool_use": {
        const { tool_name: name, tool_id: id, parameters: args } = event;
        if (typeof name !== "string" || !/^[\w.:-]{1,128}$/u.test(name)) return malformed;
        // The rest (including all shell commands, MCP and network tools) are
        // intentionally denied: a tool name alone cannot establish safe shell effects.
        if (readOnly && !READ_TOOLS.has(name)) return violation;
        if (typeof id !== "string" || !id || id.length > 128 || calls.has(id) || calls.size >= 512) return malformed;
        // A message before a tool call is provisional, not the final reply.
        reply = "";
        calls.set(id, { name, args });
        const activity = name === "run_shell_command" ? { state: "running_cmd", tool: "run_command" } as const
          : FILE_WRITE_TOOLS.test(name) ? { state: "coding", tool: "edit_file" } as const
          : { state: "reading", tool: "read_file" } as const;
        return item({ kind: "tool", toolType: name, id, call: { name, arguments: args ?? {} }, activity }, false);
      }
      case "tool_result": {
        const id = event.tool_id;
        if (typeof id !== "string") return malformed;
        const call = calls.get(id);
        if (!call || (event.tool_name !== undefined && event.tool_name !== call.name)) return malformed;
        calls.delete(id);
        const output = isJsonObject(event.output) ? event.output : {};
        const modified = event.modified_files ?? output.modified_files;
        if (readOnly && Array.isArray(modified) && modified.length > 0) return violation;
        const failed = toolFailure(event);
        const files = new Set<string>();
        if (!failed) {
          for (const change of [...(Array.isArray(modified) ? modified : []), ...(FILE_WRITE_TOOLS.test(call.name) ? [call.args] : [])]) {
            const file = changedWorkspaceFile(cwd, change);
            if (file) files.add(file);
          }
        }
        return item({ kind: "tool", toolType: call.name, id, call: { name: call.name, arguments: call.args ?? {} },
          result: event.error ?? event.output ?? event.status, modifiedFiles: [...files] }, true, failed);
      }
      case "error": return failure(event);
      case "result": {
        terminal = true;
        if (event.status !== "success" || toolFailure(event)) return failure(event);
        if (calls.size) return malformed;
        const stats = isJsonObject(event.stats) ? event.stats : {};
        const events: CliTurnEvent[] = [];
        if (event.session_id !== undefined) events.push({ type: "session", id: event.session_id });
        if (reply) events.push(item({ kind: "reply", text: reply }));
        events.push({ type: "completed", usage: normalizeCliUsage({ input: stats.input_tokens ?? stats.input, cacheRead: stats.cached, output: stats.output_tokens }) });
        return events;
      }
    }
  };
}

function createGeminiCliStreamFn(model: Model<Api>, member: CliMember): StreamFn {
  return (_model, context, options) => {
    const signal = options?.signal;
    const env = buildGeminiChildEnv(member.env);
    const secret = readEnvValue(env, SENSITIVE_CHILD_ENV[0]);
    const turn = new CliTurnSession(model, { ...member,
      redact(text) {
        const clean = secret ? text.replaceAll(secret, REDACTED) : text;
        return conservativeRedact(redactCredentialShapes(member.redact?.(clean) ?? clean));
      },
      onSessionId(id) { member.sessionId = id; member.onSessionId?.(id); },
    }, { name: CLI_NAME, generatedIdPrefix: "gemini-", sessionIdLabel: "session" });
    const normalize = geminiEventParser(member.cwd, turn.readOnly);
    const invalidStream = () => new Error(`${CLI_NAME} turn failed: invalid event stream.`);
    async function run(): Promise<void> {
      signal?.throwIfAborted();
      const args = buildGeminiCliArgs({ modelId: model.id, readOnly: turn.readOnly, sessionId: member.sessionId });
      assertCliArguments(args, argumentPolicy);
      const file = resolveGeminiBinary(member.env);
      if (!file) throw new Error(INSTALL_HINT);
      const result = await runCliProcess({ file, cwd: member.cwd, env, args, argumentPolicy, signal,
        prompt: buildCliPrompt({ ...member, readOnly: turn.readOnly, redact: turn.redact }, context, CLI_NAME),
        onLine(line) {
          let decoded = false;
          turn.consumeLine(line, event => {
            decoded = true;
            const parsed = normalize(event);
            if (parsed && "type" in parsed && parsed.type === "malformed") throw invalidStream();
            return parsed;
          });
          if (!decoded) throw invalidStream();
        },
        onOversizedLine() { throw invalidStream(); }, redact: turn.redact, diagnosticName: CLI_NAME,
      });
      await turn.finish(result);
    }
    void run().catch((error: unknown) => turn.fail(error, signal));
    return turn.stream;
  };
}

export const geminiAdapter = {
  protocol: PROTOCOL, name: CLI_NAME, displayName: GEMINI_CLI_DISPLAY_NAME, defaultBaseUrl: GEMINI_CLI_DEFAULT_BASE_URL,
  binaryEnvVars: BINARY_ENV_VARS, defaultBinNames: binarySpec.defaultBinNames,
  extraChildEnvKeys: EXTRA_CHILD_ENV, extraChildEnvPrefixes: EXTRA_CHILD_PREFIXES, sensitiveChildEnvKeys: SENSITIVE_CHILD_ENV,
  credentialMode: "loopback_no_key", supportsEffort: false, supportsModelOverride: true, supportsDynamicDiscovery: true,
  requiresRunCommandForWrite: true, readOnlyPolicy: "unless_shell_enabled", fallbackModels: geminiCliModels,
  discoverModels: discoverGeminiModels,
  probe: probeGeminiBinary, createStreamFn: createGeminiCliStreamFn, assertModelId: assertGeminiModelId, assertTarget: assertGeminiTarget,
} satisfies CliAdapterDescriptor;
