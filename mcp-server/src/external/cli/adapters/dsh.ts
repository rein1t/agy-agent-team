import * as path from "node:path";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import { isJsonObject, type JsonObject } from "../../../state-files.js";
import { TeamError } from "../../../types.js";
import type { ReasoningEffort } from "../../config.js";
import { isLoopbackHost } from "../../configured-json.js";
import { ConfiguredJsonError } from "../../provider-diagnostic.js";
import { conservativeRedact, redactCredentialShapes, REDACTED } from "../../redaction-shapes.js";
import { nonNegativeFiniteNumber } from "../../runtime-usage.js";
import { assertCliArguments, readEnvValue, resolveCliBinary, type CliArgumentPolicy, type CliBinarySpec } from "../binary.js";
import { CliTurnSession, MAX_LINE, messageText, normalizeCliUsage, type CliToolEvent, type CliTurnEvent } from "../jsonl-stream.js";
import { buildCliChildEnv, runCliProcess } from "../process.js";
import { buildCliPrompt, type CliMember } from "../prompt.js";
import { CLI_DEFAULT_BASE_URLS, CLI_DISPLAY_NAMES, dshCliModels } from "../protocol-metadata.js";
import type { CliAdapterDescriptor } from "../registry.js";

export { dshCliModels } from "../protocol-metadata.js";

const PROTOCOL = "dsh-cli";
const CLI_NAME = "dsh headless CLI";
export const dshDisplayName = CLI_DISPLAY_NAMES[PROTOCOL];
export const dshDefaultBaseUrl = CLI_DEFAULT_BASE_URLS[PROTOCOL];
const INSTALL_HINT = "dsh headless CLI could not start. Install DeepSeek Harness or set AGENT_TEAM_DSH_BIN to its executable.";
const BINARY_ENV_VARS = ["AGENT_TEAM_DSH_BIN"] as const;
const SENSITIVE_CHILD_ENV = ["DEEPSEEK_API_KEY"] as const;
const EXTRA_CHILD_ENV = [...SENSITIVE_CHILD_ENV, "DEEPSEEK_BASE_URL", "DSH_HOME", ...BINARY_ENV_VARS] as const;
const binarySpec = {
  binaryEnvVars: BINARY_ENV_VARS,
  strictBinaryEnvVars: BINARY_ENV_VARS,
  defaultBinNames: ["dsh"],
  pathExtensions: process.platform === "win32" ? [".exe", ".cmd", "", ".bat"] : [""],
  *platformCandidates(env, platform) {
    if (platform !== "win32") return;
    const suffix = ["deepseek HARNESS", "resources", "runtime", "cli", "bin", "dsh.cmd"];
    for (const key of ["PROGRAMFILES", "PROGRAMFILES(X86)"]) {
      const root = readEnvValue(env, key);
      if (root) yield path.join(root, ...suffix);
    }
    const local = readEnvValue(env, "LOCALAPPDATA");
    if (local) yield path.join(local, "Programs", ...suffix);
  },
} satisfies CliBinarySpec;
const SESSION_ID = /^[a-z0-9][a-z0-9_.:-]{0,255}$/iu;
const READ_TOOLS = new Set(["read", "read_file", "grep", "glob", "list", "list_dir", "ls"]);
const COMMAND_TOOLS = new Set(["bash", "command", "shell", "run_command"]);
const FILE_TOOLS = new Set(["edit", "edit_file", "write", "write_file", "file_write", "file_edit", "patch", "apply_patch", "multiedit", "multi_edit", "file_change"]);
const TOOL_EVENTS = new Set(["tool_call", "tool_use", "tool_start", "tool_result", "tool_end"]);
const FAILED_STATUSES = new Set(["error", "failed", "failure", "cancelled", "canceled", "aborted"]);
const VIOLATION: CliTurnEvent = { type: "violation", message: "dsh headless CLI read-only violation: only local read tools are allowed." };
const INVALID_STREAM = "dsh headless CLI invalid event stream.";

export function resolveDshBinary(env: NodeJS.ProcessEnv): string | undefined {
  const file = resolveCliBinary(env, binarySpec);
  if (file || process.platform !== "win32" || readEnvValue(env, BINARY_ENV_VARS[0])?.trim()) return file;
  // Probe the known secondary-drive installation only after explicit, standard and PATH locations.
  return resolveCliBinary({ PROGRAMFILES: "F:\\Program Files" }, binarySpec);
}

export function buildDshChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return buildCliChildEnv(env, EXTRA_CHILD_ENV);
}

export function assertDshTarget(hostname: string, credentials: { apiKey?: unknown; apiKeyEnv?: unknown }): void {
  if (!isLoopbackHost(hostname) || credentials.apiKey !== undefined || credentials.apiKeyEnv !== undefined) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", `${PROTOCOL} requires a loopback baseUrl without apiKey or apiKeyEnv`, { field: "protocol" });
  }
}

export function assertDshModelId(value: unknown): asserts value is "default" {
  if (value !== "default") {
    throw new TeamError("TEAM_INVALID_ARGUMENT", 'dsh-cli does not support per-request --model override. Use "default" and configure the model via DSH_HOME.', { field: "modelId" });
  }
}

const argumentPolicy: CliArgumentPolicy = {
  commandName: CLI_NAME,
  validate(arg, previous) {
    if (previous === "--session-id" && !SESSION_ID.test(arg)) throw new Error("Invalid dsh headless CLI session ID.");
  },
};

interface DshArgs {
  sessionId?: string | undefined;
  readOnly?: boolean;
  reasoningEffort?: ReasoningEffort | undefined;
}

export function buildDshCliArgs({ sessionId, readOnly }: DshArgs): string[] {
  const args = ["--profile", "headless", "--json", "--permission-mode", readOnly ? "read-only" : "workspace-write", "--approval-policy", "never"];
  if (sessionId) args.push("--session-id", sessionId);
  args.push("-");
  return args;
}

export async function probeDshBinary(env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<void> {
  const timeout = AbortSignal.timeout(5000);
  const file = resolveDshBinary(env);
  try {
    signal?.throwIfAborted();
    if (file) {
      let appeared = false;
      const result = await runCliProcess({
        file, cwd: process.cwd(), args: ["--version"], env: buildDshChildEnv(env), argumentPolicy,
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

const object = (value: unknown): JsonObject => isJsonObject(value) ? value : {};
const toolKey = (name: string): string => name.toLowerCase().replaceAll("-", "_");
const hasError = (value: unknown): boolean => value != null && value !== false && value !== "";

function failed(event: JsonObject): boolean {
  return (typeof event.status === "string" && FAILED_STATUSES.has(event.status.toLowerCase()))
    || event.success === false || event.failed === true || event.isError === true || event.is_error === true || hasError(event.error);
}

function failure(event: JsonObject): CliTurnEvent {
  return { type: "failure", failedTurn: true, retrying: false, message: object(event.error).message ?? event.message ?? event.error };
}

function dshUsage(usage: JsonObject): Usage {
  // DSH reports uncached input and cache hits separately.
  const uncached = nonNegativeFiniteNumber(usage.inputTokens) ?? 0;
  const cacheRead = nonNegativeFiniteNumber(usage.cacheReadTokens) ?? 0;
  const output = nonNegativeFiniteNumber(usage.outputTokens) ?? 0;
  const normalized = normalizeCliUsage({ input: uncached + cacheRead, cacheRead, output });
  return { ...normalized, totalTokens: nonNegativeFiniteNumber(usage.totalTokens) ?? normalized.totalTokens };
}

function createDshNormalizer(readOnly: boolean, redact: CliTurnSession["redact"]) {
  const reply: string[] = [];
  let replyLength = 0;
  const toolNames = new Map<string, string>();
  let latestUsage: JsonObject | undefined;
  let terminal = false;

  function normalizeTool(event: JsonObject, type: string): CliTurnEvent {
    const info = object(event.tool ?? event.call);
    const fn = object(info.function ?? event.function);
    const id = event.toolCallId ?? event.tool_call_id ?? event.callId ?? event.call_id ?? info.id ?? event.id;
    if (id !== undefined && (typeof id !== "string" || !id || id.length > 128)) return { type: "malformed" };
    const priorName = typeof id === "string" ? toolNames.get(id) : undefined;
    const names = [event.name, event.toolName, event.tool_name, typeof event.tool === "string" ? event.tool : undefined, info.name, fn.name, priorName]
      .filter(value => value !== undefined);
    if (readOnly && (!names.length || names.some(name => typeof name !== "string" || !READ_TOOLS.has(toolKey(name))))) return VIOLATION;
    const name = names[0];
    if (typeof name !== "string" || !name.trim() || names.some(other => typeof other !== "string" || toolKey(other) !== toolKey(name))) {
      return { type: "malformed" };
    }
    const toolType = toolKey(name);
    const isFailure = failed(event) || failed(info) || failed(object(event.result));
    const completed = isFailure || type === "tool_result" || type === "tool_end"
      || event.status === "completed" || info.status === "completed"
      || (type === "tool_use" && (event.result !== undefined || event.output !== undefined || info.output !== undefined));
    if (typeof id === "string") {
      if (!completed && priorName !== undefined) return { type: "malformed" };
      if (completed) toolNames.delete(id);
      else toolNames.set(id, name);
    }
    const tool: CliToolEvent = {
      kind: "tool", toolType, ...(typeof id === "string" ? { id } : {}),
      call: { name, arguments: event.input ?? event.arguments ?? info.input ?? info.arguments ?? fn.arguments ?? {} },
      result: event.error ?? event.result ?? event.output ?? event.content ?? info.output,
      activity: FILE_TOOLS.has(toolType) ? { state: "coding", tool: "edit_file" }
        : COMMAND_TOOLS.has(toolType) ? { state: "running_cmd", tool: "run_command" } : { state: "reading", tool: redact(name) },
    };
    return { type: "item", completed, failed: isFailure, item: tool };
  }

  return (event: JsonObject): CliTurnEvent | CliTurnEvent[] | undefined => {
    const type = event.type;
    if (typeof type !== "string") return { type: "malformed" };
    if (type === "error") return failure(event);
    if (type === "session") return { type: "session", id: event.sessionId ?? event.session_id };
    if (readOnly && (FILE_TOOLS.has(toolKey(type)) || /^(?:mcp(?:_|$)|web_?(?:search|fetch)(?:_|$))/u.test(toolKey(type)))) return VIOLATION;
    if (terminal && (TOOL_EVENTS.has(type) || type === "text" || type === "thinking" || type === "reasoning" || type === "final")) {
      return { type: "malformed" };
    }
    if (TOOL_EVENTS.has(type)) return normalizeTool(event, type);
    switch (type) {
      case "status":
        if (isJsonObject(event.usage)) latestUsage = event.usage;
        return;
      case "text": {
        const value = event.text ?? event.delta ?? event.content;
        if (typeof value !== "string" && !Array.isArray(value)) return { type: "malformed" };
        const chunk = messageText(value);
        if (replyLength + chunk.length > MAX_LINE) return { type: "malformed" };
        if (chunk.length > 0) {
          replyLength += chunk.length;
          reply.push(chunk);
        }
        return;
      }
      case "thinking": case "reasoning": {
        const text = messageText(event.text ?? event.delta ?? event.content ?? event.thinking ?? event.reasoning);
        if (text) return { type: "item", completed: true, failed: false, item: { kind: "thinking", text } };
        return;
      }
      case "final": {
        terminal = true;
        const result = object(event.result);
        if (failed(event)) return failure(event);
        if (failed(result)) return failure(result);
        const usage = event.usage ?? result.usage;
        const text = messageText(event.text ?? event.content ?? event.reply ?? result.text ?? result.content ?? event.result);
        return [
          { type: "item", completed: true, failed: false, item: { kind: "reply", text: text || reply.join("") } },
          { type: "completed", usage: dshUsage(isJsonObject(usage) ? usage : latestUsage ?? {}) },
        ];
      }
    }
  };
}

export function createDshCliStreamFn(model: Model<Api>, member: CliMember): StreamFn {
  return (_model, context, options) => {
    const signal = options?.signal;
    const env = buildDshChildEnv(member.env);
    const secret = readEnvValue(env, SENSITIVE_CHILD_ENV[0]);
    const turn = new CliTurnSession(model, { ...member,
      redact(text) {
        const clean = secret ? text.replaceAll(secret, REDACTED) : text;
        return conservativeRedact(redactCredentialShapes(member.redact?.(clean) ?? clean));
      },
      onSessionId(id) { member.sessionId = id; member.onSessionId?.(id); },
    }, { name: CLI_NAME, generatedIdPrefix: "dsh-", sessionIdLabel: "session" });
    async function run(): Promise<void> {
      signal?.throwIfAborted();
      assertDshModelId(model.id);
      const args = buildDshCliArgs({ sessionId: member.sessionId, readOnly: turn.readOnly });
      assertCliArguments(args, argumentPolicy);
      const prompt = buildCliPrompt({ ...member, readOnly: turn.readOnly, redact: turn.redact }, context, CLI_NAME);
      const file = resolveDshBinary(member.env);
      if (!file) throw new Error(INSTALL_HINT);
      const normalize = createDshNormalizer(turn.readOnly, turn.redact);
      const result = await runCliProcess({
        file, cwd: member.cwd, env, args, argumentPolicy, signal, prompt,
        onLine(line) {
          let parsed = false;
          turn.consumeLine(line, event => {
            parsed = true;
            const events = normalize(event);
            if (Array.isArray(events) ? events.some(item => item.type === "malformed") : events?.type === "malformed") throw new Error(INVALID_STREAM);
            return events;
          });
          if (!parsed) throw new Error(INVALID_STREAM);
        },
        onOversizedLine() { throw new Error(INVALID_STREAM); },
        redact: turn.redact, diagnosticName: CLI_NAME,
      });
      await turn.finish(result);
    }
    void run().catch((error: unknown) => turn.fail(error, signal));
    return turn.stream;
  };
}

export const dshAdapter = {
  protocol: PROTOCOL,
  name: CLI_NAME,
  displayName: dshDisplayName,
  defaultBaseUrl: dshDefaultBaseUrl,
  binaryEnvVars: BINARY_ENV_VARS,
  defaultBinNames: binarySpec.defaultBinNames,
  extraChildEnvKeys: EXTRA_CHILD_ENV,
  sensitiveChildEnvKeys: SENSITIVE_CHILD_ENV,
  credentialMode: "loopback_no_key",
  supportsEffort: false,
  supportsModelOverride: false,
  supportsDynamicDiscovery: false,
  requiresRunCommandForWrite: true,
  readOnlyPolicy: "unless_shell_enabled",
  fallbackModels: dshCliModels,
  probe: probeDshBinary,
  createStreamFn: createDshCliStreamFn,
  assertModelId: assertDshModelId,
  assertTarget: assertDshTarget,
} satisfies CliAdapterDescriptor;
