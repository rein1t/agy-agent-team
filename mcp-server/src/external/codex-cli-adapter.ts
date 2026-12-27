import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model, TranscriptContext, Usage } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { ActivityState } from "../activity.js";
import { isJsonObject, type JsonObject } from "../state-files.js";
import { TeamError } from "../types.js";
import { assertCodexModelId, readEnvValue, redactCredentialShapes, type ReasoningEffort, type Redactor } from "./config.js";
import { ConfiguredJsonError } from "./provider-diagnostic.js";
import { EMPTY_USAGE, nonNegativeFiniteNumber } from "./runtime-usage.js";
import { sliceSurrogateSafe } from "./utf16-slice.js";

const WINDOWS = process.platform === "win32";
const INSTALL_HINT = "Install Codex CLI or set AGENT_TEAM_CODEX_BIN or COMMANDCODEX_CODEX_BIN to its executable.";
const MAX_LINE = 1024 * 1024;
const READ_ONLY_VIOLATIONS = new Set(["file_change", "patch", "apply_patch", "mcp_tool_call", "web_search"]);

const CHILD_ENV = new Set([
  "PATH", "PATHEXT", "SYSTEMROOT", "COMSPEC", "WINDIR", "TEMP", "TMP", "TMPDIR", "USERPROFILE", "HOME",
  "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)",
  "COMMONPROGRAMFILES", "OS", "COMPUTERNAME", "USERNAME", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE",
  "PSMODULEPATH", "LANG", "TERM", "TZ", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS", "CODEX_HOME", "AGENT_TEAM_CODEX_BIN", "COMMANDCODEX_CODEX_BIN",
]);

export function buildCodexChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = {};
  for (const key of Object.keys(env)) {
    const name = key.toUpperCase();
    if (CHILD_ENV.has(name) || name.startsWith("LC_")) child[key] = env[key];
  }
  const home = (() => { try { return homedir(); } catch { return ""; } })();
  if (home) {
    if (WINDOWS && !readEnvValue(child, "USERPROFILE")) {
      child.USERPROFILE = home;
      if (!readEnvValue(child, "LOCALAPPDATA")) child.LOCALAPPDATA = path.join(home, "AppData", "Local");
    } else if (!WINDOWS && !readEnvValue(child, "HOME")) {
      child.HOME = home;
    }
  }
  return child;
}

function candidateStat(file: string) {
  try { return statSync(file, { throwIfNoEntry: false }); } catch { return undefined; }
}

function system32Executable(name: "cmd.exe" | "taskkill.exe"): string | undefined {
  // Use the host environment, never PATH, COMSPEC, or a member's cwd.
  for (const variable of ["SYSTEMROOT", "WINDIR"]) {
    const root = readEnvValue(process.env, variable);
    if (!root || !path.isAbsolute(root) || !/^[a-z]:[\\/]/iu.test(root)) continue;
    const file = path.join(root, "System32", name);
    if (candidateStat(file)?.isFile()) return file;
  }
  return undefined;
}

function executable(file: string): boolean {
  const stat = candidateStat(file);
  return !!stat?.isFile() && (WINDOWS || (stat.mode & 0o111) !== 0 || /\.[cm]?js$/iu.test(file));
}

function versionDirectories(bin: string): string[] {
  try {
    return readdirSync(bin, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => path.join(bin, entry.name))
      .map(dir => ({ dir, time: candidateStat(dir)?.mtimeMs ?? 0 }))
      .sort((a, b) => b.time - a.time)
      .map(entry => entry.dir);
  } catch {
    return [];
  }
}

export function resolveCodexBinary(env: NodeJS.ProcessEnv): string | undefined {
  const explicit = readEnvValue(env, "AGENT_TEAM_CODEX_BIN")?.trim();
  if (explicit) return executable(explicit) ? path.resolve(explicit) : undefined;
  const commandCodex = readEnvValue(env, "COMMANDCODEX_CODEX_BIN")?.trim();
  if (commandCodex && executable(commandCodex)) return path.resolve(commandCodex);
  const userHome = readEnvValue(env, "USERPROFILE") || (() => { try { return homedir(); } catch { return ""; } })();
  const local = readEnvValue(env, "LOCALAPPDATA") ?? (userHome ? path.join(userHome, "AppData", "Local") : undefined);
  if (WINDOWS && local) {
    const bin = path.join(local, "OpenAI", "Codex", "bin");
    for (const dir of versionDirectories(bin)) {
      const file = path.join(dir, "codex.exe");
      if (executable(file)) return file;
    }
  }
  for (const entry of readEnvValue(env, "PATH")?.split(path.delimiter) ?? []) {
    const dir = entry.replace(/^"|"$/gu, "");
    if (!path.isAbsolute(dir)) continue;
    for (const name of WINDOWS ? ["codex.exe", "codex.cmd", "codex"] : ["codex", "codex.exe", "codex.cmd"]) {
      const file = path.join(dir, name);
      if (executable(file)) return file;
    }
  }
  return undefined;
}

interface CodexArgs {
  cwd: string;
  threadId?: string;
  modelId?: string;
  reasoningEffort?: ReasoningEffort;
  readOnly?: boolean;
}

export function buildCodexCliArgs({ cwd, threadId, modelId, reasoningEffort, readOnly }: CodexArgs): string[] {
  const args = threadId ? ["exec", "resume", "--json"] : ["exec", "--json"];
  if (modelId && modelId !== "default" && modelId !== "inherit") args.push("-m", modelId);
  if (reasoningEffort && reasoningEffort !== "off") args.push("-c", 'model_reasoning_effort="' + (reasoningEffort === "max" ? "xhigh" : reasoningEffort) + '"');
  args.push("-c", readOnly ? 'sandbox_mode="read-only"' : 'sandbox_mode="workspace-write"', "-c", 'approval_policy="never"');
  if (readOnly) args.push("-c", "mcp_servers={}", "-c", 'web_search="disabled"');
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

function startCodex(env: NodeJS.ProcessEnv, cwd: string, args: string[]) {
  // Only generated -c assignments may carry quotes; no user text is shell syntax.
  for (const [index, arg] of args.entries()) {
    if (args[index - 1] === "-m") assertCodexModelId(arg);
    const valid = args[index - 1] === "-c"
      ? arg === "mcp_servers={}" || /^[a-z_]+="[a-z-]+"$/u.test(arg)
      : /^[A-Za-z0-9._:/@-]+$/u.test(arg);
    if (!valid) throw new Error("Invalid Codex command argument.");
  }
  const file = resolveCodexBinary(env);
  if (!file) throw new Error(INSTALL_HINT);
  const options = { cwd, env: buildCodexChildEnv(env), windowsHide: true, detached: !WINDOWS };
  if (/\.[cm]?js$/iu.test(file)) return spawn(process.execPath, [file, ...args], options);
  if (WINDOWS && /\.(cmd|bat)$/iu.test(file)) {
    if (/["%!\r\n]/u.test(file)) throw new Error("Invalid Codex executable path.");
    const interpreter = system32Executable("cmd.exe");
    if (!interpreter) throw new Error("Unable to locate Windows System32 cmd.exe.");
    const command = ['"' + file + '"', ...args.map(arg => '"' + arg.replaceAll('"', '\\"') + '"')].join(" ");
    return spawn(interpreter, ["/d", "/v:off", "/s", "/c", '"' + command + '"'], { ...options, windowsVerbatimArguments: true });
  }
  return spawn(file, args, options);
}

async function stopTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (!pid) return;
  if (WINDOWS) {
    const taskkill = system32Executable("taskkill.exe");
    if (!taskkill) {
      child.kill();
      return;
    }
    await new Promise<void>(resolve => {
      execFile(taskkill, ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 2000 }, error => {
        if (error) child.kill();
        resolve();
      });
    });
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
    await new Promise(resolve => setTimeout(resolve, 250));
    process.kill(-pid, "SIGKILL");
  } catch {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

function readLines(source: NodeJS.ReadableStream, onLine: (line: string) => void, onOversize: () => void): void {
  let line = "";
  let skipping = false;
  source.setEncoding("utf8").on("data", (chunk: string) => {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf("\n", start);
      const part = chunk.slice(start, end < 0 ? undefined : end);
      if (!skipping && line.length + part.length > MAX_LINE) {
        skipping = true;
        onOversize();
      }
      if (!skipping) line += part;
      if (end < 0) break;
      if (!skipping && line.trim()) onLine(line);
      skipping = false;
      line = "";
      start = end + 1;
    }
  }).on("end", () => {
    if (!skipping && line.trim()) onLine(line);
  });
}

async function runCodex(
  env: NodeJS.ProcessEnv, cwd: string, args: string[], signal: AbortSignal | undefined,
  prompt: string, onLine: (line: string) => void, redact: Redactor = redactCredentialShapes,
) {
  signal?.throwIfAborted();
  const child = startCodex(env, cwd, args);
  let stderr = "";
  let oversizedLine = false;
  let stopping: Promise<void> | undefined;
  let rejectRun: (error: unknown) => void;
  const promise = new Promise<number | null>((resolve, reject) => {
    rejectRun = reject;
    child.once("close", resolve);
  });
  function fail(error: unknown): void {
    if (stopping) return;
    stopping = stopTree(child);
    rejectRun(error);
  }
  const abort = () => fail(signal?.reason);
  const guarded = (consume: (line: string) => void) => (line: string) => {
    if (stopping) return;
    try { consume(line); } catch (error) { fail(error); }
  };
  child.on("error", fail);
  child.stdin.on("error", (error: NodeJS.ErrnoException) => {
    // An early exit can close stdin before stderr and the exit code arrive.
    if (error.code === "EPIPE" || error.code === "ERR_STREAM_DESTROYED" || (WINDOWS && error.code === "EOF")) return;
    fail(error);
  });
  child.stdout.on("error", fail);
  child.stderr.on("error", fail);
  const appendError = guarded(text => { stderr = sliceSurrogateSafe(stderr + "\n" + redact(text), -4096); });
  readLines(child.stderr, appendError, () => appendError("Oversized Codex CLI diagnostic omitted."));
  readLines(child.stdout, guarded(onLine), () => { oversizedLine = true; });
  signal?.addEventListener("abort", abort, { once: true });
  try {
    child.stdin.end(prompt, "utf8");
    const code = await promise;
    signal?.throwIfAborted();
    return { code, stderr, oversizedLine };
  } finally {
    signal?.removeEventListener("abort", abort);
    if (stopping) {
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      await stopping;
    }
  }
}

export async function probeCodexBinary(env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<void> {
  const timeout = AbortSignal.timeout(5000);
  const probe = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let version = "";
  try {
    const { code } = await runCodex(env, process.cwd(), ["--version"], probe, "", line => { version = line.trim(); });
    if (code === 0 && version) return;
  } catch {
    // Don't expose process errors or stderr through provider settings.
  }
  if (signal?.aborted) throw new TeamError("TEAM_INVALID_ARGUMENT", "Model provider request was cancelled.");
  throw new ConfiguredJsonError(timeout.aborted ? "timeout" : "cli_unavailable");
}

interface CodexMember extends CodexArgs {
  env: NodeJS.ProcessEnv;
  name: string;
  rolePrompt?: string;
  allowedTools?: readonly string[];
  reviewer?: boolean;
  redact?: Redactor;
  onThreadId?: (id: string) => void;
  onActivity?: (state: ActivityState, tool?: string) => void;
  onModifiedFile?: (file: string) => void;
  onTranscriptMessage?: (message: unknown, progress?: boolean) => void;
  onPublishedReply?: (reply: AssistantMessage) => void | Promise<void>;
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap(block => isJsonObject(block) && typeof block.text === "string" ? [block.text] : []).join("");
}

function promptFor(member: CodexMember, context: TranscriptContext): string {
  const redact = member.redact ?? redactCredentialShapes;
  const pending: string[] = [];
  let i = context.messages.length - 1;
  for (; i >= 0; i--) {
    const message = context.messages[i]!;
    if (message.role === "assistant") break;
    if (message.role === "user") pending.push(messageText(message.content));
  }
  const last = context.messages.at(-1);
  if (!pending.length && last?.role === "toolResult") {
    pending.push("Continue from the latest tool result:\n" + sliceSurrogateSafe(redact(messageText(last.content)), -4000));
  }
  if (!pending.length) throw new Error("Codex CLI requires a new user message.");
  const text = pending.reverse().join("\n\n");
  if (member.threadId || member.reviewer) return text;
  let history = "";
  for (; i >= 0 && history.length < 12000; i--) {
    const message = context.messages[i]!;
    if (message.role !== "user" && message.role !== "assistant") continue;
    const content = messageText(message.content);
    if (content) history = sliceSurrogateSafe(message.role + ": " + redact(content) + "\n\n" + history, -12000);
  }
  const tools = member.allowedTools?.filter(tool => !member.readOnly || (tool !== "edit_file" && tool !== "write_file"));
  const header = [
    "Member: " + member.name, sliceSurrogateSafe(redact(member.rolePrompt?.trim() ?? ""), 0, 2048),
    "Workspace: " + member.cwd, "Stay inside this workspace and respect task write scopes.",
    "Allowed tools: " + (tools?.join(", ") || "none"),
    member.readOnly ? "Read-only. Do not modify files." : "",
  ].filter(Boolean).join("\n");
  return redact(header) + "\n\n" + (history ? "Prior conversation:\n" + history : "") + text;
}

function changedFile(cwd: string, change: unknown): string | undefined {
  const file = isJsonObject(change) ? change.path ?? change.file_path : change;
  if (typeof file !== "string" || !file || file.includes("\0")) return;
  const relative = path.relative(cwd, path.resolve(cwd, file.replaceAll("\\", "/")));
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return;
  return relative.split(path.sep).join("/");
}

function redactPayload(value: unknown, redact: Redactor): unknown {
  let remaining = 512;
  function visit(input: unknown, depth: number): unknown {
    remaining--;
    if (typeof input === "string") return redact(input);
    if (input === null || typeof input !== "object") return input;
    if (depth >= 16) return "[truncated]";
    if (Array.isArray(input)) {
      const result: unknown[] = [];
      for (const item of input) {
        if (!remaining) break;
        result.push(visit(item, depth + 1));
      }
      return result;
    }
    const result: JsonObject = Object.create(null);
    for (const key in input) {
      if (!remaining) break;
      result[redact(key)] = visit((input as JsonObject)[key], depth + 1);
    }
    return result;
  }
  return visit(value, 0);
}

function outputText(value: unknown, redact: Redactor): string {
  if (value == null) return "";
  if (typeof value === "string") return redact(value);
  return redact(JSON.stringify(redactPayload(value, redact)));
}

function codexUsage(value: unknown): Usage {
  const usage = isJsonObject(value) ? value : {};
  const raw = nonNegativeFiniteNumber(usage.input_tokens) ?? 0;
  const cacheRead = Math.min(raw, nonNegativeFiniteNumber(usage.cached_input_tokens) ?? 0);
  const output = nonNegativeFiniteNumber(usage.output_tokens) ?? 0;
  return { ...EMPTY_USAGE, input: raw - cacheRead, cacheRead, output, totalTokens: raw + output };
}

export function createCodexStreamFn(model: Model<Api>, member: CodexMember): StreamFn {
  return (_model, context, options) => {
    const stream = createAssistantMessageEventStream();
    const signal = options?.signal;
    const readOnly = Boolean(member.readOnly || member.reviewer);
    const partial: AssistantMessage = {
      role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
      usage: EMPTY_USAGE, timestamp: Date.now(), stopReason: "stop",
    };
    let completed = false;
    const redact = member.redact ?? redactCredentialShapes;
    let observedThreadId: string | undefined;
    let malformedEvent = false;
    let terminalReply = false;
    let failedTool = false;
    let failedTurn = false;
    let failure = "";
    let reply = "";
    let pendingReply = "";
    const openCalls = new Map<string, { type: string; name?: string }>();
    const anonymous = new Map<string, string>();
    let sequence = 0;

    function assistant(block: JsonObject): void {
      member.onTranscriptMessage?.({ role: "assistant", content: [block], timestamp: Date.now() }, block.type === "text");
    }

    function flushProgress(): void {
      // Read-only turns publish reply text only after validating the whole stream.
      if (readOnly || !pendingReply) return;
      assistant({ type: "text", text: redact(pendingReply) });
      pendingReply = "";
    }

    function toolStep(type: string, item: JsonObject, completed: boolean, isError: boolean): void {
      const itemId = typeof item.id === "string" ? item.id : "";
      if (itemId.length > 128) malformedEvent = true;
      const id = itemId ? sliceSurrogateSafe(redact(itemId), 0, 128) : anonymous.get(type) || "codex-" + (++sequence);
      if (!itemId) {
        if (completed) anonymous.delete(type);
        else anonymous.set(type, id);
      }
      const call = openCalls.get(id) ?? { type };
      if (call.type !== type) malformedEvent = true;
      if (completed) openCalls.delete(id);
      else {
        if (openCalls.has(id)) malformedEvent = true;
        else if (openCalls.size >= 512) throw new Error("Too many open Codex CLI tool calls.");
        openCalls.set(id, call);
      }
      const previous = call.name;
      let name: string;
      let args: unknown;
      let result: unknown;
      let prefix = "";
      switch (type) {
        case "command_execution": case "command": {
          if (!completed || !previous) member.onActivity?.("running_cmd", "run_command");
          if (!completed && (typeof item.command !== "string" || !item.command)) return;
          name = "run_command";
          args = { command: typeof item.command === "string" ? item.command : "" };
          prefix = "Exit code: " + (typeof item.exit_code === "number" ? item.exit_code : "unknown") + "\n";
          result = item.aggregated_output ?? item.output ?? item.error ?? item.stdout ?? item.stderr;
          break;
        }
        case "file_change": case "patch": case "apply_patch": {
          member.onActivity?.("coding", "edit_file");
          if (!completed) return;
          name = "edit_file";
          const files = new Set<string>();
          const changes = Array.isArray(item.changes) ? item.changes : [];
          for (const change of [item, ...changes]) {
            const file = changedFile(member.cwd, change);
            if (file) files.add(file);
          }
          for (const file of files) member.onModifiedFile?.(file);
          args = { files: [...files] };
          const status = typeof item.status === "string" ? item.status : isError ? "failed" : "completed";
          result = [status, ...files].join("\n");
          break;
        }
        case "web_search": case "mcp_tool_call": {
          if (!completed || !previous) member.onActivity?.("reading", type);
          if (type === "web_search") {
            name = type;
            args = { query: item.query ?? (isJsonObject(item.action) ? item.action.query : undefined) };
          } else {
            name = [item.server, item.tool].filter(value => typeof value === "string" && value).join("/") || type;
            args = item.arguments ?? item.args ?? {};
          }
          result = item.error ?? item.result ?? item.results ?? item.output ?? item.status ?? (isError ? "failed" : "completed");
          break;
        }
        default: return;
      }
      const toolName = previous ?? sliceSurrogateSafe(redact(name), 0, 128);
      if (!previous) {
        call.name = toolName;
        assistant({ type: "toolCall", name: toolName, id, arguments: redactPayload(args, redact) });
      }
      if (completed) {
        member.onTranscriptMessage?.({
          role: "toolResult", toolCallId: id, toolName, isError, timestamp: Date.now(),
          content: [{ type: "text", text: sliceSurrogateSafe(prefix + outputText(result, redact), 0, 8192) }],
        });
        member.onActivity?.("thinking");
      }
    }

    function onLine(line: string): void {
      let event: unknown;
      try { event = JSON.parse(line); } catch { malformedEvent = true; return; }
      if (!isJsonObject(event) || typeof event.type !== "string") { malformedEvent = true; return; }
      const itemType = event.type.startsWith("item.") && isJsonObject(event.item) ? event.item.type : undefined;
      if (readOnly && (READ_ONLY_VIOLATIONS.has(event.type)
        || (typeof itemType === "string" && READ_ONLY_VIOLATIONS.has(itemType)))) {
        throw new Error("Codex CLI read-only violation: file changes, MCP tool calls and web search are disabled.");
      }
      if (event.type === "thread.started" || event.type === "session.started") {
        const id = event.thread_id ?? event.session_id;
        if (typeof id !== "string" || !/^[a-z0-9][a-z0-9_.:-]{0,255}$/iu.test(id)) {
          throw new Error("Missing or invalid Codex CLI thread ID.");
        }
        if ((member.threadId && id !== member.threadId) || (observedThreadId && id !== observedThreadId)) {
          throw new Error("Codex CLI resumed a different thread.");
        }
        observedThreadId = id;
      } else if (event.type === "turn.completed") {
        completed = true;
        partial.usage = codexUsage(event.usage);
      } else if (event.type === "turn.failed" || event.type === "error") {
        terminalReply = false;
        const message = isJsonObject(event.error) ? event.error.message : event.message ?? event.error;
        if (event.type === "turn.failed") failedTurn = true;
        if (typeof message !== "string" || !/^reconnecting\b/iu.test(message.trim())) {
          failure = typeof message === "string" && message.trim() ? sliceSurrogateSafe(redact(message), 0, 2048) : "Codex CLI error.";
        }
      } else if (event.type === "item.started" || event.type === "item.completed") {
        const item = event.item;
        if ((!member.threadId && !observedThreadId) || !isJsonObject(item) || typeof item.type !== "string" || completed) {
          malformedEvent = true;
          return;
        }
        if ((item.status != null && typeof item.status !== "string") || (item.exit_code != null && typeof item.exit_code !== "number")) {
          malformedEvent = true;
        }
        const done = event.type === "item.completed";
        const isError = item.status === "failed" || (typeof item.exit_code === "number" && item.exit_code !== 0)
          || item.is_error === true || item.error != null || (isJsonObject(item.result) && item.result.isError === true);
        if (isError) failedTool = true;
        switch (item.type) {
          case "command_execution": case "command":
          case "file_change": case "patch": case "apply_patch":
          case "web_search": case "mcp_tool_call":
            terminalReply = false;
            flushProgress();
            toolStep(item.type, item, done, isError);
            break;
          case "reasoning": {
            terminalReply = false;
            flushProgress();
            const text = done ? messageText(item.text ?? item.summary ?? item.content) : "";
            if (text) assistant({ type: "thinking", thinking: redact(text) });
            member.onActivity?.("thinking");
            break;
          }
          case "agent_message": case "assistant_message": case "message": {
            if (!done) break;
            const text = messageText(item.text ?? item.content);
            if (text.length > 0) {
              flushProgress();
              reply = pendingReply = text;
              terminalReply = true;
            }
            break;
          }
        }
      }
    }

    async function run(): Promise<void> {
      const reasoningEffort = options && Object.hasOwn(options, "reasoning") ? options.reasoning : member.reasoningEffort;
      const args = buildCodexCliArgs({ ...member, readOnly, modelId: model.id, reasoningEffort });
      const result = await runCodex(member.env, member.cwd, args, signal, promptFor(member, context), onLine, redact);
      if (result.code !== 0 || !completed || failedTurn) {
        throw new Error(["Codex CLI turn failed (exit " + result.code + ")", failure, result.stderr.trim()].filter(Boolean).join("\n"));
      }
      if (!member.threadId && !observedThreadId) throw new Error("Missing or invalid Codex CLI thread ID.");
      if (readOnly && (result.oversizedLine || malformedEvent)) {
        throw new Error(member.reviewer ? "Codex CLI review failed: invalid event stream." : "Codex CLI read-only turn failed: invalid event stream.");
      }
      if (member.reviewer && (failedTool || openCalls.size > 0 || failure || !terminalReply || !reply.trim())) {
        throw new Error("Codex CLI review failed: incomplete tools or missing final reply.");
      }
      if (observedThreadId) {
        member.threadId = observedThreadId;
        member.onThreadId?.(observedThreadId);
      }
      partial.timestamp = Date.now();
      stream.push({ type: "start", partial });
      partial.content.push({ type: "text", text: "" });
      stream.push({ type: "text_start", contentIndex: 0, partial });
      partial.content[0] = { type: "text", text: reply };
      stream.push({ type: "text_delta", contentIndex: 0, delta: reply, partial });
      stream.push({ type: "text_end", contentIndex: 0, content: reply, partial });
      if (reply && !pendingReply) await member.onPublishedReply?.(partial);
      stream.push({ type: "done", reason: "stop", message: partial });
      stream.end(partial);
    }
    void run().catch((error: unknown) => {
      const reason = signal?.aborted ? "aborted" : "error";
      partial.timestamp = Date.now();
      partial.stopReason = reason;
      partial.errorMessage = reason === "aborted" ? "Request was aborted"
        : redact(error instanceof Error ? error.message : "Codex CLI failed.");
      stream.push({ type: "error", reason, error: partial });
      stream.end(partial);
    });
    return stream;
  };
}
