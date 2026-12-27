import type { TranscriptContext } from "@earendil-works/pi-ai";
import type { ReasoningEffort } from "../config.js";
import { redactCredentialShapes } from "../redaction-shapes.js";
import { sliceSurrogateSafe } from "../utf16-slice.js";
import { messageText, type CliTurnMember } from "./jsonl-stream.js";

export interface CliMember extends CliTurnMember {
  cwd: string;
  env: NodeJS.ProcessEnv;
  name: string;
  rolePrompt?: string;
  allowedTools?: readonly string[];
  reasoningEffort?: ReasoningEffort | undefined;
}

const HISTORY_WINDOW = 12_000;

export function buildCliPrompt(member: Pick<CliMember, "name" | "cwd" | "rolePrompt" | "allowedTools" | "readOnly" | "reviewer" | "sessionId" | "redact">,
  context: TranscriptContext, cliName = "CLI"): string {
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
  if (!pending.length) throw new Error(`${cliName} requires a new user message.`);
  const text = pending.reverse().join("\n\n");
  if (member.sessionId || member.reviewer) return text;
  let history = "";
  for (; i >= 0 && history.length < HISTORY_WINDOW; i--) {
    const message = context.messages[i]!;
    if (message.role !== "user" && message.role !== "assistant") continue;
    const content = messageText(message.content);
    if (content) history = sliceSurrogateSafe(message.role + ": " + redact(content) + "\n\n" + history, -HISTORY_WINDOW);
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
