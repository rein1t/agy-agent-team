import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { isJsonObject, type JsonObject } from "../../../state-files.js";
import { TeamError } from "../../../types.js";
import type { ReasoningEffort } from "../../config.js";
import { isLoopbackHost } from "../../configured-json.js";
import { ConfiguredJsonError } from "../../provider-diagnostic.js";
import { conservativeRedact, redactCredentialShapes, REDACTED } from "../../redaction-shapes.js";
import { nonNegativeFiniteNumber } from "../../runtime-usage.js";
import { assertCliArguments, readEnvValue, resolveCliBinary, type CliArgumentPolicy, type CliBinarySpec } from "../binary.js";
import { changedWorkspaceFile, CliTurnSession, messageText, normalizeCliUsage, type CliToolEvent, type CliTurnEvent } from "../jsonl-stream.js";
import { buildCliChildEnv, runCliProcess } from "../process.js";
import { buildCliPrompt, type CliMember } from "../prompt.js";
import { CLI_DEFAULT_BASE_URLS, CLI_DISPLAY_NAMES, claudeCliModels } from "../protocol-metadata.js";
import type { CliAdapterDescriptor } from "../registry.js";

export { claudeCliModels } from "../protocol-metadata.js";

const PROTOCOL = "claude-cli";
const CLI_NAME = "Claude Code CLI";
export const CLAUDE_CLI_DISPLAY_NAME = CLI_DISPLAY_NAMES[PROTOCOL];
export const CLAUDE_CLI_DEFAULT_BASE_URL = CLI_DEFAULT_BASE_URLS[PROTOCOL];
const INSTALL_HINT = "Claude Code CLI could not start. Install it or set AGENT_TEAM_CLAUDE_BIN to its executable.";
const BINARY_ENV_VARS = ["AGENT_TEAM_CLAUDE_BIN"] as const;
const SENSITIVE_CHILD_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] as const;
const EXTRA_CHILD_ENV = [...SENSITIVE_CHILD_ENV, "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", ...BINARY_ENV_VARS] as const;
const READ_TOOL_NAMES = ["Read", "Glob", "Grep", "LS"];
const READ_ONLY_TOOLS = READ_TOOL_NAMES.join(",");
const READ_TOOLS = new Set(READ_TOOL_NAMES);
// Retain a denylist for older CLI builds as defense in depth.
const DISALLOWED_TOOLS = "Edit,Write,NotebookEdit,WebFetch,WebSearch,Bash,PowerShell,MultiEdit,Agent,ExitPlanMode";
const FILE_WRITE_TOOLS = new Set(["Edit", "Write", "NotebookEdit", "MultiEdit"]);
const binarySpec = {
  binaryEnvVars: BINARY_ENV_VARS, strictBinaryEnvVars: BINARY_ENV_VARS, defaultBinNames: ["claude"],
  pathExtensions: process.platform === "win32" ? [".exe", ".cmd", "", ".bat"] : [""],
} satisfies CliBinarySpec;

export function resolveClaudeBinary(env: NodeJS.ProcessEnv): string | undefined {
  return resolveCliBinary(env, binarySpec);
}

export function buildClaudeChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return buildCliChildEnv(env, EXTRA_CHILD_ENV);
}

function assertClaudeTarget(hostname: string, credentials: { apiKey?: unknown; apiKeyEnv?: unknown }): void {
  if (!isLoopbackHost(hostname) || credentials.apiKey !== undefined || credentials.apiKeyEnv !== undefined) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", `${PROTOCOL} requires a loopback baseUrl without apiKey or apiKeyEnv`, { field: "protocol" });
  }
}

function assertClaudeModelId(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/u.test(value)) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", `Invalid ${PROTOCOL} modelId: use 1–128 letters, digits, or . _ : / @ -, starting with a letter or digit.`, { field: "modelId" });
  }
}

const argumentPolicy: CliArgumentPolicy = {
  commandName: CLI_NAME,
  validate(arg, previous) {
    if (previous === "--model") assertClaudeModelId(arg);
    if (previous === "--resume" && !/^[a-z0-9][a-z0-9_.:-]{0,255}$/iu.test(arg)) throw new Error("Invalid Claude Code CLI session ID.");
    if (previous === "--effort" && !/^(?:low|medium|high|xhigh|max)$/u.test(arg)) throw new Error("Invalid Claude Code CLI effort.");
  },
  allowsSafeArg: (arg, previous) => (previous === "--tools" && arg === READ_ONLY_TOOLS)
    || (previous === "--disallowedTools" && arg === DISALLOWED_TOOLS),
};

export function buildClaudeCliArgs({ modelId, reasoningEffort, readOnly, sessionId }: {
  modelId?: string; reasoningEffort?: ReasoningEffort | undefined; readOnly?: boolean; sessionId?: string | undefined;
}): string[] {
  const args = ["-p", "--output-format", "stream-json", "--verbose"];
  if (modelId && modelId !== "default" && modelId !== "inherit") args.push("--model", modelId);
  if (reasoningEffort && reasoningEffort !== "off") args.push("--effort", reasoningEffort === "minimal" ? "low" : reasoningEffort);
  if (sessionId) args.push("--resume", sessionId);
  args.push("--permission-mode", readOnly ? "plan" : "acceptEdits", "--permission-prompts", "none");
  if (readOnly) args.push("--strict-mcp-config", "--disable-slash-commands", "--tools", READ_ONLY_TOOLS, "--disallowedTools", DISALLOWED_TOOLS);
  return args;
}

export async function probeClaudeBinary(env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<void> {
  const timeout = AbortSignal.timeout(5000);
  const file = resolveClaudeBinary(env);
  try {
    if (file) {
      let appeared = false;
      const result = await runCliProcess({ file, cwd: process.cwd(), args: ["--version"], env: buildClaudeChildEnv(env), argumentPolicy,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout, prompt: "", diagnosticName: CLI_NAME,
        onLine() { appeared = true; },
      });
      if (result.code === 0 && appeared && !result.oversizedLine && !signal?.aborted) return;
    }
  } catch { /* Probe diagnostics expose only fixed messages. */ }
  if (signal?.aborted) throw new TeamError("TEAM_INVALID_ARGUMENT", "Model provider request was cancelled.");
  throw new ConfiguredJsonError(timeout.aborted ? "timeout" : "cli_unavailable");
}

function item(value: CliToolEvent | { kind: "reply" | "thinking"; text: string }, completed = true, failed = false): CliTurnEvent {
  return { type: "item", completed, failed, item: value };
}

function failure(event: JsonObject): CliTurnEvent {
  return { type: "failure", failedTurn: true, retrying: false,
    message: isJsonObject(event.error) ? event.error.message : event.error ?? event.message ?? event.result };
}

function claudeEventParser(cwd: string, readOnly: boolean) {
  let reply = "";
  let terminal = false;
  const calls = new Map<string, { name: string; args: unknown }>();
  const malformed = { type: "malformed" } as const;
  const violation = { type: "violation", message: "Claude Code CLI read-only violation: only known workspace-reading tools are permitted." } as const;
  return (event: JsonObject): CliTurnEvent | readonly CliTurnEvent[] | undefined => {
    if (typeof event.type !== "string" || terminal) return malformed;
    switch (event.type) {
      case "system":
        if (event.subtype === "init") return { type: "session", id: event.session_id };
        return;
      case "assistant": case "user": {
        if (!isJsonObject(event.message) || !Array.isArray(event.message.content)) return malformed;
        const events: CliTurnEvent[] = [];
        const text: string[] = [];
        for (const block of event.message.content) {
          if (!isJsonObject(block) || typeof block.type !== "string") return malformed;
          if (event.type === "assistant") {
            if (block.type === "text" && typeof block.text === "string") text.push(block.text);
            else if (block.type === "thinking") events.push(item({ kind: "thinking", text: messageText(block.thinking) }));
            else if (block.type === "tool_use") {
              const { name, id, input: args } = block;
              if (typeof name !== "string" || !/^[\w.:-]{1,128}$/u.test(name)) return malformed;
              if (readOnly && !READ_TOOLS.has(name)) return violation;
              if (typeof id !== "string" || !id || id.length > 128 || calls.has(id) || calls.size >= 512) return malformed;
              calls.set(id, { name, args });
              const activity = name === "Bash" ? { state: "running_cmd", tool: "run_command" } as const
                : FILE_WRITE_TOOLS.has(name) ? { state: "coding", tool: "edit_file" } as const
                : { state: "reading", tool: "read_file" } as const;
              events.push(item({ kind: "tool", toolType: name, id, call: { name, arguments: args ?? {} }, activity }, false));
            }
          } else if (block.type === "tool_result") {
            const id = block.tool_use_id;
            if (typeof id !== "string") return malformed;
            const call = calls.get(id);
            if (!call) return malformed;
            calls.delete(id);
            const failed = block.is_error === true;
            const args = isJsonObject(call.args) ? call.args : {};
            const file = !failed && FILE_WRITE_TOOLS.has(call.name) ? changedWorkspaceFile(cwd, args.file_path ?? args.notebook_path) : undefined;
            events.push(item({ kind: "tool", toolType: call.name, id, call: { name: call.name, arguments: call.args ?? {} },
              result: messageText(block.content) || block.content, modifiedFiles: file ? [file] : [] }, true, failed));
          }
        }
        if (events.some(event => event.type === "item" && event.item?.kind === "tool" && !event.completed)) reply = "";
        else if (text.length) reply = text.join("");
        return events;
      }
      case "error": return failure(event);
      case "result": {
        terminal = true;
        if (event.subtype !== "success" || event.is_error === true || event.error != null) return failure(event);
        if (calls.size) return malformed;
        const usage = isJsonObject(event.usage) ? event.usage : {};
        const input = nonNegativeFiniteNumber(usage.input_tokens) ?? 0;
        const cacheRead = nonNegativeFiniteNumber(usage.cache_read_input_tokens) ?? 0;
        const cacheWrite = nonNegativeFiniteNumber(usage.cache_creation_input_tokens) ?? 0;
        const normalized = normalizeCliUsage({ input: input + cacheRead, cacheRead, output: usage.output_tokens });
        const text = messageText(event.result) || reply;
        const events: CliTurnEvent[] = [];
        if (event.session_id !== undefined) events.push({ type: "session", id: event.session_id });
        if (text) events.push(item({ kind: "reply", text }));
        events.push({ type: "completed", usage: { ...normalized, cacheWrite, totalTokens: normalized.totalTokens + cacheWrite } });
        return events;
      }
    }
  };
}

function createClaudeCliStreamFn(model: Model<Api>, member: CliMember): StreamFn {
  return (_model, context, options) => {
    const signal = options?.signal;
    const env = buildClaudeChildEnv(member.env);
    const credentials = SENSITIVE_CHILD_ENV.map(name => readEnvValue(env, name))
      .filter((value): value is string => Boolean(value))
      .sort((a, b) => b.length - a.length);
    const turn = new CliTurnSession(model, { ...member,
      redact(text) {
        let clean = text;
        for (const credential of credentials) clean = clean.replaceAll(credential, REDACTED);
        return conservativeRedact(redactCredentialShapes(member.redact?.(clean) ?? clean));
      },
      onSessionId(id) { member.sessionId = id; member.onSessionId?.(id); },
    }, { name: CLI_NAME, generatedIdPrefix: "claude-", sessionIdLabel: "session" });
    const normalize = claudeEventParser(member.cwd, turn.readOnly);
    const invalidStream = () => new Error(`${CLI_NAME} turn failed: invalid event stream.`);
    async function run(): Promise<void> {
      signal?.throwIfAborted();
      const args = buildClaudeCliArgs({ modelId: model.id, readOnly: turn.readOnly, sessionId: member.sessionId,
        reasoningEffort: options && Object.hasOwn(options, "reasoning") ? options.reasoning : member.reasoningEffort });
      assertCliArguments(args, argumentPolicy);
      const file = resolveClaudeBinary(member.env);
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

export const claudeAdapter = {
  protocol: PROTOCOL, name: CLI_NAME, displayName: CLAUDE_CLI_DISPLAY_NAME, defaultBaseUrl: CLAUDE_CLI_DEFAULT_BASE_URL,
  binaryEnvVars: BINARY_ENV_VARS, defaultBinNames: binarySpec.defaultBinNames,
  extraChildEnvKeys: EXTRA_CHILD_ENV, sensitiveChildEnvKeys: SENSITIVE_CHILD_ENV,
  credentialMode: "loopback_no_key", supportsEffort: true, supportsModelOverride: true, supportsDynamicDiscovery: false,
  requiresRunCommandForWrite: true, readOnlyPolicy: "unless_shell_enabled", fallbackModels: claudeCliModels,
  probe: probeClaudeBinary, createStreamFn: createClaudeCliStreamFn, assertModelId: assertClaudeModelId, assertTarget: assertClaudeTarget,
} satisfies CliAdapterDescriptor;
