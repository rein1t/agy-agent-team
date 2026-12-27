import { homedir } from "node:os";
import * as path from "node:path";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { isJsonObject, type JsonObject } from "../../../state-files.js";
import { TeamError } from "../../../types.js";
import type { ReasoningEffort } from "../../config.js";
import { isLoopbackHost } from "../../configured-json.js";
import { ConfiguredJsonError } from "../../provider-diagnostic.js";
import { CONTROL_CHARACTER, MAX_CATALOG_MODELS, type ProviderCatalogModel } from "../../provider-presets.js";
import { conservativeRedact, redactCredentialShapes } from "../../redaction-shapes.js";
import { assertCliArguments, readEnvValue, resolveCliBinary, type CliArgumentPolicy, type CliBinarySpec } from "../binary.js";
import { changedWorkspaceFile, CliTurnSession, MAX_LINE, messageText, normalizeCliUsage, type CliToolEvent, type CliTurnEvent } from "../jsonl-stream.js";
import { buildCliChildEnv, runCliProcess } from "../process.js";
import { buildCliPrompt, type CliMember } from "../prompt.js";
import { CLI_DEFAULT_BASE_URLS, CLI_DISPLAY_NAMES, agyCliModels } from "../protocol-metadata.js";
import type { CliAdapterDescriptor } from "../registry.js";

export { agyCliModels } from "../protocol-metadata.js";

const PROTOCOL = "agy-cli";
const CLI_NAME = "AGY CLI";
export const AGY_CLI_DISPLAY_NAME = CLI_DISPLAY_NAMES[PROTOCOL];
export const AGY_CLI_DEFAULT_BASE_URL = CLI_DEFAULT_BASE_URLS[PROTOCOL];
const INSTALL_HINT = "AGY CLI could not start. Install it or set AGENT_TEAM_AGY_BIN to its native executable.";
const NATIVE_ONLY = "AGY CLI requires a native executable; command shims cannot receive prompts.";
const BINARY_ENV_VARS = ["AGENT_TEAM_AGY_BIN"] as const;
const READ_TOOLS = new Set(["read_file", "view_file", "list_directory", "list_dir", "glob", "grep", "grep_search", "search_file_content", "find_files", "view_code_item"]);
const WRITE_OR_REMOTE = /writ|edit|patch|replac|delet|file_change|creat|renam|mutat|mcp|web_?(?:search|fetch)|search_?web|browser/iu;
const COMMAND = /(?:^|_)(?:shell|command)(?:_|$)/iu;
const binarySpec = {
  binaryEnvVars: BINARY_ENV_VARS, strictBinaryEnvVars: BINARY_ENV_VARS, defaultBinNames: ["agy"],
  pathExtensions: process.platform === "win32" ? [".exe", ""] : [""],
  platformCandidates(env, platform) {
    if (platform !== "win32") return [];
    const home = readEnvValue(env, "USERPROFILE") || (() => { try { return homedir(); } catch { return ""; } })();
    const local = readEnvValue(env, "LOCALAPPDATA") || (home ? path.join(home, "AppData", "Local") : "");
    return local ? [path.join(local, "agy", "bin", "agy.exe")] : [];
  },
} satisfies CliBinarySpec;

export function resolveAgyBinary(env: NodeJS.ProcessEnv): string | undefined {
  return resolveCliBinary(env, binarySpec);
}

function isCommandShim(file: string): boolean {
  const name = path.basename(file).replace(/[ .]+$/u, "");
  return /\.(?:cmd|bat)$/iu.test(name) || /^cmd(?:\.exe)?$/iu.test(name);
}

export function buildAgyChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return buildCliChildEnv(env, BINARY_ENV_VARS);
}

function assertAgyTarget(hostname: string, credentials: { apiKey?: unknown; apiKeyEnv?: unknown }): void {
  if (!isLoopbackHost(hostname) || credentials.apiKey !== undefined || credentials.apiKeyEnv !== undefined) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", `${PROTOCOL} requires a loopback baseUrl without apiKey or apiKeyEnv`, { field: "protocol" });
  }
}

function assertAgyModelId(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/u.test(value)) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", `Invalid ${PROTOCOL} modelId: use 1–128 letters, digits, or . _ : / @ -, starting with a letter or digit.`, { field: "modelId" });
  }
}

const argumentPolicy: CliArgumentPolicy = {
  commandName: CLI_NAME,
  validate(arg, previous) {
    if (previous === "--model") assertAgyModelId(arg);
    if (previous === "--resume" && !/^[a-z0-9][a-z0-9_.:-]{0,255}$/iu.test(arg)) throw new Error("Invalid AGY CLI conversation ID.");
    if (previous === "--effort" && !/^(?:none|low|medium|high|xhigh|max)$/u.test(arg)) throw new Error("Invalid AGY CLI effort.");
  },
  allowsRawNativeArg: (_arg, previous) => previous === "-p",
};

export function buildAgyCliArgs({ prompt, modelId, reasoningEffort, readOnly, sessionId }: {
  prompt: string; modelId?: string; reasoningEffort?: ReasoningEffort | undefined; readOnly?: boolean; sessionId?: string | undefined;
}): string[] {
  const args = ["--output-format", "stream-json"];
  if (modelId && modelId !== "default" && modelId !== "inherit") args.push("--model", modelId);
  if (reasoningEffort && reasoningEffort !== "off") args.push("--effort", reasoningEffort === "minimal" ? "low" : reasoningEffort);
  // In AGY 1.6.4 disabling slash commands also breaks plan mode.
  args.push("--mode", readOnly ? "plan" : "accept-edits");
  if (sessionId) args.push("--resume", sessionId);
  args.push("-p", prompt);
  return args;
}

export async function probeAgyBinary(env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<void> {
  const timeout = AbortSignal.timeout(5000);
  const file = resolveAgyBinary(env);
  try {
    if (file && !isCommandShim(file)) {
      let appeared = false;
      const result = await runCliProcess({ file, cwd: process.cwd(), args: ["--version"], env: buildAgyChildEnv(env), argumentPolicy,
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
    if (previous !== undefined || arg !== "models") throw new Error("Invalid AGY CLI discovery argument.");
  },
};

export async function discoverAgyModels(env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<ProviderCatalogModel[]> {
  const timeout = AbortSignal.timeout(10_000);
  const models: ProviderCatalogModel[] = agyCliModels();
  const seen = new Set(models.map(({ id }) => id));
  try {
    const file = resolveAgyBinary(env);
    if (file && !isCommandShim(file)) {
      const result = await runCliProcess({
        file, cwd: process.cwd(), args: ["models"], env: buildAgyChildEnv(env), argumentPolicy: modelArgumentPolicy,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout, prompt: "", diagnosticName: CLI_NAME,
        onLine(line) {
          if (models.length >= MAX_CATALOG_MODELS) return;
          const [rawId, rawLabel] = line.replace(/\r$/u, "").split("\t", 2);
          if (rawLabel === undefined) return;
          const id = rawId?.trim();
          try { assertAgyModelId(id); } catch { return; }
          if (seen.has(id)) return;
          seen.add(id);
          const label = CONTROL_CHARACTER.test(rawLabel) ? "" : rawLabel.trim();
          models.push({ id, ...(label ? { label } : {}), contextWindow: id.startsWith("gemini-") ? 1_000_000 : 200_000, maxTokens: 32_768 });
        },
      });
      if (result.code === 0 && !result.oversizedLine && !signal?.aborted && !timeout.aborted) return models;
    }
  } catch { /* Discovery diagnostics expose only fixed messages. */ }
  if (signal?.aborted) throw new TeamError("TEAM_INVALID_ARGUMENT", "Model provider request was cancelled.");
  throw new ConfiguredJsonError(timeout.aborted ? "timeout" : "cli_unavailable");
}

function text(value: unknown): string {
  return isJsonObject(value) ? messageText(value.text ?? value.content ?? value.message) : messageText(value);
}

function kind(value: unknown): string {
  return typeof value === "string" ? value.replace(/([a-z0-9])([A-Z])/gu, "$1_$2").toLowerCase().replace(/[-. ]/gu, "_") : "";
}

function item(value: CliToolEvent | { kind: "reply" | "thinking"; text: string }, completed = true, failed = false): CliTurnEvent {
  return { type: "item", completed, failed, item: value };
}

function failure(event: JsonObject): CliTurnEvent {
  return { type: "failure", failedTurn: true, retrying: false,
    message: isJsonObject(event.error) ? event.error.message : event.error ?? event.message ?? event.result };
}

function agyEventParser(cwd: string, readOnly: boolean) {
  let reply = "";
  let terminal = false;
  const calls = new Map<string, { name: string; args: unknown }>();
  const malformed = { type: "malformed" } as const;
  const violation = { type: "violation", message: "AGY CLI read-only violation: only known workspace-reading tools are permitted." } as const;
  return (event: JsonObject): CliTurnEvent | readonly CliTurnEvent[] | undefined => {
    if (typeof event.event !== "string" || terminal) return malformed;
    switch (event.event) {
      case "init": return { type: "session", id: event.conversation_id };
      case "error": return failure(event);
      case "result": {
        terminal = true;
        const res = isJsonObject(event.result) ? event.result : event;
        if (/^(?:error|failed|failure)$/u.test(kind(res.status)) || res.is_error === true || res.error != null) return failure(res);
        if (calls.size) return malformed;
        const usage = isJsonObject(res.usage) ? res.usage : {};
        const finalText = text(res.response) || text(res.result) || text(res.text) || text(res.message) || text(res.content) || text(event.text) || reply;
        const events: CliTurnEvent[] = [];
        if (res.conversation_id !== undefined) events.push({ type: "session", id: res.conversation_id });
        if (finalText) events.push(item({ kind: "reply", text: finalText }));
        // AGY includes thinking tokens in output_tokens.
        events.push({ type: "completed", usage: normalizeCliUsage({ input: usage.input_tokens, cacheRead: usage.cache_read_tokens,
          output: usage.output_tokens ?? usage.thinking_tokens }) });
        return events;
      }
      case "step_update": {
        // Updates may be flat or wrapped in step_update or step.
        const step = isJsonObject(event.step_update) ? event.step_update : isJsonObject(event.step) ? event.step : event;
        const wrapped = step.tool_call ?? step.tool_use ?? step.tool_result ?? step.tool ?? step.item ?? step.message ?? step.content;
        const detail = isJsonObject(wrapped) ? wrapped : step;
        const types = [event.step_type, event.type, step.step_type, step.type, step.kind, detail.type, detail.kind].map(kind).filter(Boolean);
        const idValue = detail.tool_call_id ?? detail.tool_id ?? step.tool_call_id ?? step.tool_id ?? detail.id ?? step.id;
        const rawName = detail.tool_name ?? step.tool_name ?? (typeof step.tool === "string" ? step.tool : undefined) ?? detail.name ?? step.name;
        const id = typeof idValue === "string" && idValue ? idValue : undefined;
        const previous = id ? calls.get(id) : undefined;
        const explicitTool = step.tool_call != null || step.tool_use != null || step.tool_result != null || step.tool != null || step.tool_name != null;
        const namedType = types.find(type => READ_TOOLS.has(type) || WRITE_OR_REMOTE.test(type) || COMMAND.test(type));
        if (readOnly && types.some(type => WRITE_OR_REMOTE.test(type) || COMMAND.test(type))) return violation;
        if (explicitTool || namedType || types.some(type => /^(?:tool|function)(?:_|$)/u.test(type))) {
          const name = typeof rawName === "string" ? rawName : previous?.name ?? namedType;
          if (readOnly && (!name || !READ_TOOLS.has(kind(name)))) return violation;
          if (!name || !/^[\w.:-]{1,128}$/u.test(name) || (id && id.length > 128) || (previous && previous.name !== name)) return malformed;
          const status = detail.status ?? step.status ?? event.status;
          const resultStep = step.tool_result != null || types.some(type => /(?:^|_)(?:result|completed|finished)$/u.test(type));
          const failed = status === "error" || status === "failed" || detail.is_error === true || detail.error != null;
          const args = detail.arguments ?? detail.parameters ?? detail.input ?? detail.args ?? previous?.args;
          const modified = detail.modified_files ?? step.modified_files ?? detail.changes ?? step.changes;
          if (readOnly && Array.isArray(modified) && modified.length) return violation;
          const completed = resultStep || failed || /^(?:completed|success|done|finished)$/u.test(kind(status))
            || detail.result !== undefined || detail.output !== undefined;
          // A single, otherwise unqualified step can be a complete tool record.
          // Explicit tool-call frames expect a distinct result frame.
          const started = !completed && (step.tool_call != null || step.tool_use != null || types.some(type => /(?:^|_)(?:call|start|started|use)$/u.test(type))
            || /^(?:pending|running|started|in_progress)$/u.test(kind(status)));
          reply = "";
          if (started && id) {
            if (!previous && calls.size >= 512) return malformed;
            calls.set(id, { name, args });
            // step_update can report an already-running tool more than once.
            if (previous) return;
          } else if (id) calls.delete(id);
          const files = new Set<string>();
          if (!started && !failed) {
            for (const change of [...(Array.isArray(modified) ? modified : []), ...(WRITE_OR_REMOTE.test(name) ? [args, detail] : [])]) {
              const file = changedWorkspaceFile(cwd, change);
              if (file) files.add(file);
            }
          }
          const activity = COMMAND.test(kind(name)) ? { state: "running_cmd", tool: "run_command" } as const
            : WRITE_OR_REMOTE.test(name) ? { state: "coding", tool: "edit_file" } as const
            : { state: "reading", tool: "read_file" } as const;
          return item({ kind: "tool", toolType: name, ...(id ? { id } : {}), call: { name, arguments: args ?? {} }, activity,
            result: detail.error ?? detail.result ?? detail.output ?? detail.content ?? status, modifiedFiles: [...files] }, !started, failed);
        }
        if (types.some(type => /think|reason|thought/u.test(type)) || detail.thinking != null || detail.reasoning != null) {
          return item({ kind: "thinking", text: text(detail.thinking ?? detail.reasoning ?? detail.delta ?? detail.text ?? detail.content) });
        }
        const role = detail.role ?? step.role ?? event.role;
        if (role && role !== "assistant" && role !== "model") return;
        const textDelta = text(step.text_delta);
        const delta = detail.delta ?? step.delta ?? event.delta;
        const chunk = textDelta || text(delta) || text(step.response) || text(detail.text) || text(detail.content) || text(detail.message) || text(step.message);
        if (chunk && (textDelta || role || types.length === 0 || types.some(type => /assistant|message|text|reply|response/u.test(type)) || delta !== undefined)) {
          if (textDelta || delta === true || typeof delta === "string" || isJsonObject(delta) || types.some(type => type.endsWith("_delta"))) {
            if (reply.length + chunk.length > MAX_LINE) return malformed;
            reply += chunk;
          } else reply = chunk;
        }
        return;
      }
    }
  };
}

function createAgyCliStreamFn(model: Model<Api>, member: CliMember): StreamFn {
  return (_model, context, options) => {
    const signal = options?.signal;
    const turn = new CliTurnSession(model, { ...member,
      redact: value => conservativeRedact(redactCredentialShapes(member.redact?.(value) ?? value)),
      onSessionId(id) { member.sessionId = id; member.onSessionId?.(id); },
    }, { name: CLI_NAME, generatedIdPrefix: "agy-", sessionIdLabel: "conversation" });
    const normalize = agyEventParser(member.cwd, turn.readOnly);
    const invalidStream = () => new Error(`${CLI_NAME} turn failed: invalid event stream.`);
    async function run(): Promise<void> {
      signal?.throwIfAborted();
      const prompt = buildCliPrompt({ ...member, readOnly: turn.readOnly, redact: turn.redact }, context, CLI_NAME);
      const args = buildAgyCliArgs({ prompt, modelId: model.id, readOnly: turn.readOnly, sessionId: member.sessionId,
        reasoningEffort: options && Object.hasOwn(options, "reasoning") ? options.reasoning : member.reasoningEffort });
      assertCliArguments(args, argumentPolicy, { allowRawNative: true });
      const file = resolveAgyBinary(member.env);
      if (!file) throw new Error(INSTALL_HINT);
      if (isCommandShim(file)) throw new Error(NATIVE_ONLY);
      const result = await runCliProcess({ file, cwd: member.cwd, env: buildAgyChildEnv(member.env), args, argumentPolicy, signal, prompt: "",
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

export const agyAdapter = {
  protocol: PROTOCOL, name: CLI_NAME, displayName: AGY_CLI_DISPLAY_NAME, defaultBaseUrl: AGY_CLI_DEFAULT_BASE_URL,
  binaryEnvVars: BINARY_ENV_VARS, defaultBinNames: binarySpec.defaultBinNames, extraChildEnvKeys: BINARY_ENV_VARS,
  credentialMode: "loopback_no_key", supportsEffort: true, supportsModelOverride: true, supportsDynamicDiscovery: true,
  requiresRunCommandForWrite: true, readOnlyPolicy: "unless_shell_enabled", fallbackModels: agyCliModels,
  discoverModels: discoverAgyModels,
  probe: probeAgyBinary, createStreamFn: createAgyCliStreamFn, assertModelId: assertAgyModelId, assertTarget: assertAgyTarget,
} satisfies CliAdapterDescriptor;
