import * as path from "node:path";
import type { Api, AssistantMessage, Model, Usage } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { ActivityState } from "../../activity.js";
import { isJsonObject, type JsonObject } from "../../state-files.js";
import { redactCredentialShapes, type Redactor } from "../redaction-shapes.js";
import { EMPTY_USAGE, nonNegativeFiniteNumber } from "../runtime-usage.js";
import { sliceSurrogateSafe } from "../utf16-slice.js";
import type { CliProcessResult } from "./process.js";

export const MAX_LINE = 1024 * 1024;
const MAX_OPEN_CALLS = 512;

export function readBoundedLines(source: NodeJS.ReadableStream, onLine: (line: string) => void, oversizedLine: () => void): void {
  let line = "";
  let bytes = 0;
  let skipping = false;
  source.setEncoding("utf8").on("data", (chunk: string) => {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf("\n", start);
      const part = chunk.slice(start, end < 0 ? undefined : end);
      if (!skipping) {
        bytes += Buffer.byteLength(part);
        if (bytes > MAX_LINE) {
          skipping = true;
          line = "";
          oversizedLine();
        } else line += part;
      }
      if (end < 0) break;
      if (!skipping && line.trim()) onLine(line);
      skipping = false;
      line = "";
      bytes = 0;
      start = end + 1;
    }
  }).on("end", () => {
    if (!skipping && line.trim()) onLine(line);
  });
}

export function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap(block => isJsonObject(block) && typeof block.text === "string" ? [block.text] : []).join("");
}

export function changedWorkspaceFile(cwd: string, change: unknown): string | undefined {
  const file = isJsonObject(change) ? change.path ?? change.file_path : change;
  if (typeof file !== "string" || !file || file.includes("\0")) return;
  const relative = path.relative(cwd, path.resolve(cwd, file.replaceAll("\\", "/")));
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return;
  return relative.split(path.sep).join("/");
}

export function redactPayload(value: unknown, redact: Redactor): unknown {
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
    for (const key in input as JsonObject) {
      if (!remaining) break;
      if (Object.hasOwn(input, key)) result[redact(key)] = visit((input as JsonObject)[key], depth + 1);
    }
    return result;
  }
  return visit(value, 0);
}

export function outputText(value: unknown, redact: Redactor): string {
  if (value == null) return "";
  if (typeof value === "string") return redact(value);
  return redact(JSON.stringify(redactPayload(value, redact)) ?? "");
}

/** input includes the cache hit; the returned input and cacheRead are disjoint. */
export function normalizeCliUsage(usage: { input?: unknown; cacheRead?: unknown; output?: unknown }): Usage {
  const input = nonNegativeFiniteNumber(usage.input) ?? 0;
  const cacheRead = Math.min(input, nonNegativeFiniteNumber(usage.cacheRead) ?? 0);
  const output = nonNegativeFiniteNumber(usage.output) ?? 0;
  return { ...EMPTY_USAGE, input: input - cacheRead, cacheRead, output, totalTokens: input + output };
}

export interface CliTurnMember {
  sessionId?: string | undefined;
  readOnly?: boolean;
  reviewer?: boolean;
  redact?: Redactor;
  onSessionId?: (id: string) => void;
  onActivity?: (state: ActivityState, tool?: string) => void;
  onModifiedFile?: (file: string) => void;
  onTranscriptMessage?: (message: unknown, progress?: boolean) => void;
  onPublishedReply?: (reply: AssistantMessage) => void | Promise<void>;
}

export interface CliToolEvent {
  kind: "tool";
  toolType: string;
  id?: string;
  /** Some CLIs announce the call before they provide displayable arguments. */
  call?: { name: string; arguments: unknown };
  activity?: { state: ActivityState; tool: string; always?: boolean };
  modifiedFiles?: readonly string[];
  result?: unknown;
  resultPrefix?: string;
}

type CliItem = CliToolEvent | { kind: "thinking" | "reply"; text: string };
export type CliTurnEvent =
  | { type: "session"; id: unknown }
  | { type: "completed"; usage: Usage }
  | { type: "failure"; failedTurn: boolean; message: unknown; retrying: boolean }
  | { type: "item"; completed: boolean; failed: boolean; malformed?: boolean; item?: CliItem }
  | { type: "violation"; message: string }
  | { type: "malformed" };

interface CliTurnOptions {
  name: string;
  generatedIdPrefix: string;
  /** When present, items require a confirmed or pre-existing session ID. */
  sessionIdLabel?: string;
}

export class CliTurnSession {
  readonly stream = createAssistantMessageEventStream();
  readonly readOnly: boolean;
  readonly redact: Redactor;
  private readonly partial: AssistantMessage;
  private readonly openCalls = new Map<string, { type: string; name?: string }>();
  private readonly anonymous = new Map<string, string>();
  private sequence = 0;
  private completed = false;
  private observedSessionId?: string;
  private malformedEvent = false;
  private terminalReply = false;
  private failedTool = false;
  private failedTurn = false;
  private failure = "";
  private reply = "";
  private pendingReply = "";

  constructor(model: Model<Api>, private readonly member: CliTurnMember, private readonly options: CliTurnOptions) {
    this.readOnly = Boolean(member.readOnly || member.reviewer);
    this.redact = member.redact ?? redactCredentialShapes;
    this.partial = {
      role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
      usage: EMPTY_USAGE, timestamp: Date.now(), stopReason: "stop",
    };
  }

  /** Each adapter translates a bounded JSON object into zero or more protocol-neutral events. */
  consumeLine(line: string, normalize: (value: JsonObject) => CliTurnEvent | readonly CliTurnEvent[] | undefined): void {
    let value: unknown;
    try { value = JSON.parse(line); } catch { this.malformedEvent = true; return; }
    if (!isJsonObject(value)) { this.malformedEvent = true; return; }
    const events = normalize(value);
    if (!events) return;
    if ("type" in events) this.consumeEvent(events);
    else for (const event of events) this.consumeEvent(event);
  }

  private consumeEvent(event: CliTurnEvent): void {
    switch (event.type) {
      case "malformed": this.malformedEvent = true; break;
      case "violation": if (this.readOnly) throw new Error(event.message); break;
      case "session": this.observeSession(event.id); break;
      case "completed": this.completed = true; this.partial.usage = event.usage; break;
      case "failure":
        this.terminalReply = false;
        if (event.failedTurn) this.failedTurn = true;
        if (!event.retrying) this.failure = typeof event.message === "string" && event.message.trim()
          ? sliceSurrogateSafe(this.redact(event.message), 0, 2048) : `${this.options.name} error.`;
        break;
      case "item":
        if (this.completed || (this.options.sessionIdLabel && !this.member.sessionId && !this.observedSessionId)) {
          this.malformedEvent = true;
          return;
        }
        if (event.malformed) this.malformedEvent = true;
        if (event.failed) this.failedTool = true;
        if (!event.item) break;
        switch (event.item.kind) {
          case "tool":
            this.terminalReply = false;
            this.flushProgress();
            this.toolStep(event.item, event.completed, event.failed);
            break;
          case "thinking":
            this.terminalReply = false;
            this.flushProgress();
            if (event.completed && event.item.text) this.assistant({ type: "thinking", thinking: this.redact(event.item.text) });
            this.member.onActivity?.("thinking");
            break;
          case "reply":
            if (event.completed && event.item.text) {
              this.flushProgress();
              this.reply = this.pendingReply = event.item.text;
              this.terminalReply = true;
            }
        }
    }
  }

  private observeSession(id: unknown): void {
    const label = this.options.sessionIdLabel ?? "session";
    if (typeof id !== "string" || !/^[a-z0-9][a-z0-9_.:-]{0,255}$/iu.test(id)) {
      throw new Error(`Missing or invalid ${this.options.name} ${label} ID.`);
    }
    if ((this.member.sessionId && id !== this.member.sessionId) || (this.observedSessionId && id !== this.observedSessionId)) {
      throw new Error(`${this.options.name} resumed a different ${label}.`);
    }
    this.observedSessionId = id;
  }

  private assistant(block: JsonObject): void {
    this.member.onTranscriptMessage?.({ role: "assistant", content: [block], timestamp: Date.now() }, block.type === "text");
  }

  private flushProgress(): void {
    // Read-only turns publish reply text only after validating the whole stream.
    if (this.readOnly || !this.pendingReply) return;
    this.assistant({ type: "text", text: this.redact(this.pendingReply) });
    this.pendingReply = "";
  }

  private toolStep(item: CliToolEvent, completed: boolean, isError: boolean): void {
    const { toolType, id: itemId, activity } = item;
    if (itemId && itemId.length > 128) this.malformedEvent = true;
    const id = itemId ? sliceSurrogateSafe(this.redact(itemId), 0, 128)
      : this.anonymous.get(toolType) ?? `${this.options.generatedIdPrefix}${++this.sequence}`;
    const call = this.openCalls.get(id) ?? { type: toolType };
    if (call.type !== toolType) this.malformedEvent = true;
    if (completed) {
      if (!itemId) this.anonymous.delete(toolType);
      this.openCalls.delete(id);
    } else {
      if (this.openCalls.has(id)) this.malformedEvent = true;
      else if (this.openCalls.size >= MAX_OPEN_CALLS) throw new Error(`Too many open ${this.options.name} tool calls.`);
      this.openCalls.set(id, call);
      if (!itemId) this.anonymous.set(toolType, id);
    }
    if (activity && (activity.always || !completed || !call.name)) this.member.onActivity?.(activity.state, activity.tool);
    if (!item.call) return;
    if (completed) for (const file of item.modifiedFiles ?? []) this.member.onModifiedFile?.(file);
    if (!call.name) {
      call.name = sliceSurrogateSafe(this.redact(item.call.name), 0, 128);
      this.assistant({ type: "toolCall", name: call.name, id, arguments: redactPayload(item.call.arguments, this.redact) });
    }
    if (completed) {
      this.member.onTranscriptMessage?.({
        role: "toolResult", toolCallId: id, toolName: call.name, isError, timestamp: Date.now(),
        content: [{ type: "text", text: sliceSurrogateSafe(this.redact(item.resultPrefix ?? "") + outputText(item.result, this.redact), 0, 8192) }],
      });
      this.member.onActivity?.("thinking");
    }
  }

  async finish(result: CliProcessResult): Promise<void> {
    const name = this.options.name;
    if (result.code !== 0 || !this.completed || this.failedTurn) {
      throw new Error([`${name} turn failed (exit ${result.code})`, this.failure, result.stderr.trim()].filter(Boolean).join("\n"));
    }
    if (this.options.sessionIdLabel && !this.member.sessionId && !this.observedSessionId) {
      throw new Error(`Missing or invalid ${name} ${this.options.sessionIdLabel} ID.`);
    }
    if (this.readOnly && (result.oversizedLine || this.malformedEvent)) {
      throw new Error(`${name} ${this.member.reviewer ? "review failed" : "read-only turn failed"}: invalid event stream.`);
    }
    if (this.member.reviewer && (this.failedTool || this.openCalls.size || this.failure || !this.terminalReply || !this.reply.trim())) {
      throw new Error(`${name} review failed: incomplete tools or missing final reply.`);
    }
    if (this.observedSessionId) this.member.onSessionId?.(this.observedSessionId);
    const { partial, stream } = this;
    const reply = this.redact(this.reply);
    partial.timestamp = Date.now();
    stream.push({ type: "start", partial });
    partial.content.push({ type: "text", text: "" });
    stream.push({ type: "text_start", contentIndex: 0, partial });
    partial.content[0] = { type: "text", text: reply };
    stream.push({ type: "text_delta", contentIndex: 0, delta: reply, partial });
    stream.push({ type: "text_end", contentIndex: 0, content: reply, partial });
    if (reply && !this.pendingReply) await this.member.onPublishedReply?.(partial);
    stream.push({ type: "done", reason: "stop", message: partial });
    stream.end(partial);
  }

  fail(error: unknown, signal?: AbortSignal): void {
    const reason = signal?.aborted ? "aborted" : "error";
    this.partial.timestamp = Date.now();
    this.partial.stopReason = reason;
    this.partial.errorMessage = reason === "aborted" ? "Request was aborted"
      : this.redact(error instanceof Error ? error.message : `${this.options.name} failed.`);
    this.stream.push({ type: "error", reason, error: this.partial });
    this.stream.end(this.partial);
  }
}
