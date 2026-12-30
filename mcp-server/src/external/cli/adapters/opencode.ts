import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { isJsonObject, type JsonObject } from "../../../state-files.js";
import { TeamError } from "../../../types.js";
import type { ReasoningEffort } from "../../config.js";
import { isLoopbackHost } from "../../configured-json.js";
import { ConfiguredJsonError } from "../../provider-diagnostic.js";
import { boundedInteger, MAX_CATALOG_MODELS, MAX_CONTEXT_WINDOW, MAX_OUTPUT_TOKENS, type ProviderCatalogModel } from "../../provider-presets.js";
import { nonNegativeFiniteNumber } from "../../runtime-usage.js";
import { assertCliArguments, resolveCliBinary, type CliArgumentPolicy, type CliBinarySpec } from "../binary.js";
import { changedWorkspaceFile, CliTurnSession, MAX_LINE, normalizeCliUsage, type CliToolEvent, type CliTurnEvent } from "../jsonl-stream.js";
import { buildCliChildEnv, runCliProcess } from "../process.js";
import { buildCliPrompt, type CliMember } from "../prompt.js";
import { CLI_DEFAULT_BASE_URLS, CLI_DISPLAY_NAMES, opencodeCliModels } from "../protocol-metadata.js";
import type { CliAdapterDescriptor } from "../registry.js";

export { opencodeCliModels } from "../protocol-metadata.js";

const PROTOCOL = "opencode-cli";
const CLI_NAME = "OpenCode CLI";
export const opencodeDisplayName = CLI_DISPLAY_NAMES[PROTOCOL];
export const opencodeDefaultBaseUrl = CLI_DEFAULT_BASE_URLS[PROTOCOL];
const INSTALL_HINT = "OpenCode CLI could not start. Install it or set AGENT_TEAM_OPENCODE_BIN to its executable.";
const BINARY_ENV_VARS = ["AGENT_TEAM_OPENCODE_BIN"] as const;
const EXTRA_CHILD_ENV = ["OPENCODE_CONFIG", "XDG_CONFIG_HOME", "XDG_DATA_HOME", ...BINARY_ENV_VARS] as const;
const binarySpec = {
  binaryEnvVars: BINARY_ENV_VARS,
  strictBinaryEnvVars: BINARY_ENV_VARS,
  defaultBinNames: ["opencode"],
  pathExtensions: process.platform === "win32" ? [".exe", ".cmd", "", ".bat"] : [""],
} satisfies CliBinarySpec;
const SESSION_ID = /^[a-z0-9][a-z0-9_.:-]{0,255}$/iu;
const READ_TOOLS = new Set(["read", "read_file", "grep", "glob", "list", "list_dir", "ls"]);
const FILE_TOOLS = new Set(["edit", "edit_file", "write", "write_file", "file_write", "file_edit", "patch", "apply_patch", "multiedit", "multi_edit", "file_change"]);
const COMMAND_TOOLS = new Set(["bash", "command", "shell", "run_command"]);
const VIOLATION: CliTurnEvent = { type: "violation", message: "OpenCode CLI read-only violation: only local read tools are allowed." };
const INVALID_STREAM = "OpenCode CLI invalid event stream.";

export function resolveOpencodeBinary(env: NodeJS.ProcessEnv): string | undefined {
  return resolveCliBinary(env, binarySpec);
}

export function buildOpencodeChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return buildCliChildEnv(env, EXTRA_CHILD_ENV);
}

export function assertOpencodeTarget(hostname: string, credentials: { apiKey?: unknown; apiKeyEnv?: unknown }): void {
  if (!isLoopbackHost(hostname) || credentials.apiKey !== undefined || credentials.apiKeyEnv !== undefined) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", `${PROTOCOL} requires a loopback baseUrl without apiKey or apiKeyEnv`, { field: "protocol" });
  }
}

export function assertOpencodeModelId(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/u.test(value)) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", `Invalid ${PROTOCOL} modelId: use 1–128 letters, digits, or . _ : / @ -, starting with a letter or digit.`, { field: "modelId" });
  }
}

const argumentPolicy: CliArgumentPolicy = {
  commandName: CLI_NAME,
  validate(arg, previous) {
    if (previous === "-m") assertOpencodeModelId(arg);
    if (previous === "--session" && !SESSION_ID.test(arg)) throw new Error("Invalid OpenCode CLI session ID.");
    if (previous === "--variant" && !/^(?:minimal|low|medium|high|xhigh|max)$/u.test(arg)) throw new Error("Invalid OpenCode CLI reasoning effort.");
  },
};

interface OpencodeArgs {
  sessionId?: string | undefined;
  modelId?: string;
  reasoningEffort?: ReasoningEffort | undefined;
  readOnly?: boolean;
}

export function buildOpencodeCliArgs({ sessionId, modelId, reasoningEffort, readOnly }: OpencodeArgs): string[] {
  const args = ["run", "--format", "json", "--pure", "--thinking"];
  args.push(...(readOnly ? ["--agent", "plan"] : ["--auto"]));
  if (modelId && modelId !== "default" && modelId !== "inherit") args.push("-m", modelId);
  if (reasoningEffort && reasoningEffort !== "off") args.push("--variant", reasoningEffort);
  if (sessionId) args.push("--session", sessionId);
  return args;
}

export async function probeOpencodeBinary(env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<void> {
  const timeout = AbortSignal.timeout(5000);
  const file = resolveOpencodeBinary(env);
  try {
    signal?.throwIfAborted();
    if (file) {
      let appeared = false;
      const result = await runCliProcess({
        file, cwd: process.cwd(), args: ["--version"], env: buildOpencodeChildEnv(env), argumentPolicy,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout, prompt: "", diagnosticName: CLI_NAME,
        onLine() { appeared = true; },
      });
      signal?.throwIfAborted();
      if (result.code === 0 && appeared && !result.oversizedLine) return;
    }
  } catch {
    // Do not expose child output, paths or process errors in settings diagnostics.
  }
  if (signal?.aborted) throw new TeamError("TEAM_INVALID_ARGUMENT", "Model provider request was cancelled.");
  const error = new ConfiguredJsonError(timeout.aborted ? "timeout" : "cli_unavailable");
  if (error.category === "cli_unavailable") error.message = INSTALL_HINT;
  throw error;
}

const modelArgumentPolicy: CliArgumentPolicy = {
  commandName: CLI_NAME,
  validate(arg, previous) {
    const expected = previous === undefined ? "models" : previous === "--pure" ? "--verbose" : previous === "models" ? "--pure" : undefined;
    if (arg !== expected) throw new Error("Invalid OpenCode CLI discovery argument.");
  },
};

export async function discoverOpencodeModels(env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<ProviderCatalogModel[]> {
  const timeout = AbortSignal.timeout(10_000);
  const models: ProviderCatalogModel[] = opencodeCliModels();
  const seen = new Set(models.map(({ id }) => id));
  let id: string | undefined;
  let detail = "";
  let detailOverflow = false;
  function finishModel() {
    if (id === undefined) return;
    let metadata: JsonObject = {};
    if (detail && !detailOverflow) {
      try { metadata = object(JSON.parse(detail)); } catch { /* The model ID is still usable. */ }
    }
    const limits = object(metadata.limit);
    const contextWindow = boundedInteger(limits.context, MAX_CONTEXT_WINDOW);
    const maxTokens = boundedInteger(limits.output, Math.min(MAX_OUTPUT_TOKENS, contextWindow ?? MAX_OUTPUT_TOKENS));
    models.push({ id,
      ...(typeof metadata.name === "string" ? { label: metadata.name } : {}),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
    });
    seen.add(id);
    id = undefined;
    detail = "";
    detailOverflow = false;
  }
  try {
    const file = resolveOpencodeBinary(env);
    if (file) {
      const result = await runCliProcess({
        file, cwd: process.cwd(), args: ["models", "--pure", "--verbose"], env: buildOpencodeChildEnv(env), argumentPolicy: modelArgumentPolicy,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout, prompt: "", diagnosticName: CLI_NAME,
        onLine(raw) {
          if (models.length >= MAX_CATALOG_MODELS) return;
          const line = raw.trim();
          if (line.length <= 128 && /^[\w.:@-]+\/[\w.:@/-]+$/u.test(line)) {
            finishModel();
            try { assertOpencodeModelId(line); } catch { return; }
            if (models.length < MAX_CATALOG_MODELS && !seen.has(line)) id = line;
          } else if (id !== undefined && !detailOverflow && (detail || line.startsWith("{"))) {
            // Buffer only the current verbose block, not the complete provider listing.
            if (detail.length + line.length + 1 > 64 * 1024) detailOverflow = true;
            else detail += line + "\n";
          }
        },
      });
      if (result.code === 0 && !result.oversizedLine && !signal?.aborted && !timeout.aborted) {
        finishModel();
        return models;
      }
    }
  } catch { /* Discovery diagnostics expose only fixed messages. */ }
  if (signal?.aborted) throw new TeamError("TEAM_INVALID_ARGUMENT", "Model provider request was cancelled.");
  throw new ConfiguredJsonError(timeout.aborted ? "timeout" : "cli_unavailable");
}

const object = (value: unknown): JsonObject => isJsonObject(value) ? value : {};
const toolKey = (name: string): string => name.toLowerCase().replaceAll("-", "_");
const count = (value: unknown): number => nonNegativeFiniteNumber(value) ?? 0;

function opencodeTool(event: JsonObject, part: JsonObject, cwd: string, readOnly: boolean, redact: CliTurnSession["redact"]): CliTurnEvent {
  const names = [part.tool, event.tool, part.name].filter(value => value !== undefined);
  if (readOnly && (!names.length || names.some(name => typeof name !== "string" || !READ_TOOLS.has(toolKey(name))))) return VIOLATION;
  const name = names[0];
  if (typeof name !== "string" || !name.trim() || names.some(other => typeof other !== "string" || toolKey(other) !== toolKey(name))) {
    return { type: "malformed" };
  }
  const toolType = toolKey(name);
  const state = object(part.state ?? event.state);
  const input = state.input ?? part.input ?? event.input ?? {};
  const failed = state.status === "error" || state.status === "failed" || state.error != null;
  const completed = failed || (state.status !== "pending" && state.status !== "running");
  const id = part.callID ?? part.callId ?? part.id ?? event.callID;
  const tool: CliToolEvent = {
    kind: "tool", toolType, ...(typeof id === "string" ? { id } : {}),
    call: { name, arguments: input }, result: state.error ?? state.output ?? part.output ?? event.output,
    activity: FILE_TOOLS.has(toolType) ? { state: "coding", tool: "edit_file" }
      : COMMAND_TOOLS.has(toolType) ? { state: "running_cmd", tool: "run_command" } : { state: "reading", tool: redact(name) },
  };
  if (!readOnly && completed && !failed && FILE_TOOLS.has(toolType)) {
    const args = object(input);
    const metadata = object(state.metadata);
    const files = new Set<string>();
    for (const change of [part, args, args.filePath, args.file, metadata, metadata.filePath,
      ...(Array.isArray(args.files) ? args.files : []), ...(Array.isArray(metadata.files) ? metadata.files : [])]) {
      const file = changedWorkspaceFile(cwd, change);
      if (file) files.add(file);
    }
    tool.modifiedFiles = [...files];
  }
  return { type: "item", completed, failed, item: tool };
}

function failure(error: unknown): CliTurnEvent {
  const detail = object(error);
  return { type: "failure", failedTurn: true, retrying: false, message: detail.message ?? object(detail.data).message ?? error };
}

function createOpencodeNormalizer(cwd: string, readOnly: boolean, redact: CliTurnSession["redact"]) {
  const reply: string[] = [];
  let replyLength = 0;
  let input = 0;
  let cacheRead = 0;
  let output = 0;
  let finish: "none" | "tool-calls" | "unspecified" | "terminal" = "none";
  return {
    consume(event: JsonObject): CliTurnEvent[] {
      const events: CliTurnEvent[] = [];
      if (Object.hasOwn(event, "sessionID")) events.push({ type: "session", id: event.sessionID });
      const part = object(event.part);
      const type = event.type;
      if (typeof type !== "string") return [...events, { type: "malformed" }];
      if (type === "error") return [...events, failure(event.error ?? part.error ?? event.message ?? part.message)];
      const isTool = type === "tool_use" || part.type === "tool";
      const isThinking = type === "reasoning" || part.type === "reasoning";
      if (readOnly && [type, part.type].some(value => typeof value === "string"
        && (FILE_TOOLS.has(toolKey(value)) || /^(?:mcp(?:_|$)|web_?(?:search|fetch)(?:_|$))/u.test(toolKey(value))))) {
        return [...events, VIOLATION];
      }
      if (isTool || isThinking || type === "text" || type === "step_start" || type === "step_finish") {
        if (finish === "terminal") return [...events, { type: "malformed" }];
        if (type !== "step_finish") finish = "none";
      }
      if (isTool) events.push(opencodeTool(event, part, cwd, readOnly, redact));
      else if (isThinking || type === "text") {
        if (typeof part.text !== "string") events.push({ type: "malformed" });
        else if (isThinking) events.push({ type: "item", completed: true, failed: false, item: { kind: "thinking", text: part.text } });
        else if (replyLength + part.text.length > MAX_LINE) events.push({ type: "malformed" });
        else if (part.text.length > 0) {
          replyLength += part.text.length;
          reply.push(part.text);
        }
      } else if (type === "step_finish") {
        if (!isJsonObject(event.part) || (part.reason !== undefined && typeof part.reason !== "string")) {
          return [...events, { type: "malformed" }];
        }
        const tokens = object(part.tokens);
        // OpenCode reports uncached input separately from cache hits; normalizeCliUsage expects inclusive input.
        input += count(tokens.input);
        cacheRead += count(object(tokens.cache).read);
        output += count(tokens.output) + count(tokens.reasoning);
        finish = part.reason === "tool-calls" ? "tool-calls" : part.reason === undefined ? "unspecified" : "terminal";
        if (part.reason === "error") events.push(failure(part.error ?? event.error ?? part.message ?? event.message));
      }
      return events;
    },
    complete(): CliTurnEvent[] {
      if (finish !== "terminal" && finish !== "unspecified") return [];
      return [
        { type: "item", completed: true, failed: false, item: { kind: "reply", text: reply.join("") } },
        { type: "completed", usage: normalizeCliUsage({ input: input + cacheRead, cacheRead, output }) },
      ];
    },
  };
}

export function createOpencodeCliStreamFn(model: Model<Api>, member: CliMember): StreamFn {
  return (_model, context, options) => {
    const signal = options?.signal;
    const turn = new CliTurnSession(model, { ...member, onSessionId(id) {
      member.sessionId = id;
      member.onSessionId?.(id);
    } }, { name: CLI_NAME, generatedIdPrefix: "opencode-", sessionIdLabel: "session" });
    async function run(): Promise<void> {
      signal?.throwIfAborted();
      assertOpencodeModelId(model.id);
      const args = buildOpencodeCliArgs({ sessionId: member.sessionId, modelId: model.id, readOnly: turn.readOnly,
        reasoningEffort: options && Object.hasOwn(options, "reasoning") ? options.reasoning : member.reasoningEffort });
      assertCliArguments(args, argumentPolicy);
      const prompt = buildCliPrompt({ ...member, readOnly: turn.readOnly }, context, CLI_NAME);
      const file = resolveOpencodeBinary(member.env);
      if (!file) throw new Error(INSTALL_HINT);
      const normalizer = createOpencodeNormalizer(member.cwd, turn.readOnly, turn.redact);
      const result = await runCliProcess({
        file, cwd: member.cwd, env: buildOpencodeChildEnv(member.env), args, argumentPolicy, signal, prompt,
        onLine(line) {
          let parsed = false;
          turn.consumeLine(line, event => {
            parsed = true;
            const events = normalizer.consume(event);
            if (events.some(item => item.type === "malformed")) throw new Error(INVALID_STREAM);
            return events;
          });
          if (!parsed) throw new Error(INVALID_STREAM);
        },
        onOversizedLine() { throw new Error(INVALID_STREAM); },
        redact: turn.redact, diagnosticName: CLI_NAME,
      });
      // Only EOF disambiguates a reason-less step finish from an intermediate finish.
      turn.consumeLine("{}", () => normalizer.complete());
      await turn.finish(result);
    }
    void run().catch((error: unknown) => turn.fail(error, signal));
    return turn.stream;
  };
}

export const opencodeAdapter = {
  protocol: PROTOCOL,
  name: CLI_NAME,
  displayName: opencodeDisplayName,
  defaultBaseUrl: opencodeDefaultBaseUrl,
  binaryEnvVars: BINARY_ENV_VARS,
  defaultBinNames: binarySpec.defaultBinNames,
  extraChildEnvKeys: EXTRA_CHILD_ENV,
  credentialMode: "loopback_no_key",
  supportsEffort: true,
  supportsModelOverride: true,
  supportsDynamicDiscovery: true,
  requiresRunCommandForWrite: true,
  readOnlyPolicy: "unless_shell_enabled",
  fallbackModels: opencodeCliModels,
  discoverModels: discoverOpencodeModels,
  probe: probeOpencodeBinary,
  createStreamFn: createOpencodeCliStreamFn,
  assertModelId: assertOpencodeModelId,
  assertTarget: assertOpencodeTarget,
} satisfies CliAdapterDescriptor;
