/**
 * Cross-process activity store (SPEC 7.2.2 / Appendix B.1 and B.3).
 *
 * One activity.json per board is the shared, atomically replaced view of who is
 * active, what each member is doing and which messages recently moved between
 * members. External teammates (MCP server process) and native Antigravity
 * subagents (hook processes) both contribute under one proper-lockfile lock, so a
 * reader never sees a partial document and two writers never lose an update.
 *
 * Metadata only: member ids, roles, activity states, bounded log labels, tool
 * names, model aliases, protocols and token totals. Prompts, tool arguments, file
 * contents, transcripts and raw error text are never written here.
 */
import { createHash, randomBytes } from "node:crypto";
import * as nodeFs from "node:fs";
import * as nodeFsp from "node:fs/promises";
import * as path from "node:path";

import type { TaskBoard } from "./task-board.js";
import { DEFAULT_STATE_DIR, TeamError, isTaskId, normalizeBoardId } from "./types.js";
import type { TeamErrorCode } from "./types.js";
import type { ExternalProtocol } from "./external/protocols.js";
import { MAX_MODEL_ALIAS_LENGTH, redactCredentialShapes, type Redactor } from "./external/redaction-shapes.js";
import type { ActivityState, UiUsage } from "./ui/contract.js";

export type { ActivityState } from "./ui/contract.js";

/** File name of the shared activity document inside one board directory. */
export const ACTIVITY_FILE_NAME = "activity.json";
/** File name of the conversation-to-native-member index inside the state dir. */
export const NATIVE_BINDINGS_FILE_NAME = "native-bindings.json";
/** Maximum number of members kept in one activity document. */
export const MAX_ACTIVITY_MEMBERS = 128;
/** Maximum number of recent action logs kept per member. */
export const MAX_ACTIVITY_LOGS = 10;
/** Maximum number of recent message edges kept per board. */
export const MAX_ACTIVITY_MESSAGES = 10;
/** Maximum serialized size of one activity document. */
export const MAX_ACTIVITY_BYTES = 512 * 1024;
/** Maximum number of conversation bindings kept in the native index. */
export const MAX_NATIVE_BINDINGS = 256;
/** Maximum serialized size of the native binding index. */
export const MAX_NATIVE_BINDINGS_BYTES = 256 * 1024;
/** How long the completed state stays highlighted after a member finishes. */
export const ACTIVITY_COMPLETED_MS = 4_000;
/** How long a native action state survives without a hook event. */
export const ACTIVITY_STALE_MS = 5 * 60_000;
/** States that describe a member doing something right now. */
export const ACTIVE_ACTIVITY_STATES: readonly ActivityState[] = [
  "thinking",
  "reading",
  "coding",
  "running_cmd",
  "messaging",
];

const MAX_MEMBER_ID_LENGTH = 128;
const MAX_NATIVE_MEMBER_ID_LENGTH = 64;
const MAX_LABEL_LENGTH = 128;
const MAX_TOOL_NAME_LENGTH = 128;
const MAX_MODEL_NAME_LENGTH = 128;
const MAX_TIMESTAMP_LENGTH = 64;
const MAX_CONVERSATION_ID_LENGTH = 64;

const UUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/u;
const MEMBER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const NATIVE_MEMBER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const PROTOCOLS: readonly ExternalProtocol[] = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
  "codex-cli",
];
const ACTIVITY_STATE_SET: ReadonlySet<string> = new Set<ActivityState>([
  "idle",
  "thinking",
  "reading",
  "coding",
  "running_cmd",
  "messaging",
  "blocked",
  "completed",
  "error",
]);
const MEMBER_READ_TOOLS: readonly string[] = [
  "read_file",
  "list_files",
  "search_files",
  "grep",
  "glob",
  "codebase_search",
  "web_search",
  "read_url",
];
const MEMBER_EDIT_TOOLS: readonly string[] = [
  "edit_file",
  "write_file",
  "apply_patch",
  "create_file",
  "delete_file",
  "rename_file",
];
const MEMBER_COMMAND_TOOLS: readonly string[] = [
  "run_command",
  "run_tests",
  "terminal",
  "run_shell_command",
  "execute_command",
];
const MEMBER_MESSAGE_TOOLS: readonly string[] = [
  "send_message",
  "team_external_message",
  "team_native_message",
];
const MEMBER_APPROVAL_TOOLS: readonly string[] = ["request_approval", "ask_user_question"];

const LOCK_OPTIONS = {
  realpath: false,
  stale: 10_000,
  retries: { retries: 8, factor: 1.2, minTimeout: 20, maxTimeout: 200 },
} as const;

/** A board-relative scope of the shared activity store. */
export interface ActivityScope {
  workspaceRoot: string;
  stateDir: string;
  boardId: string;
}

/** Who a member belongs to in the rendered topology. */
export type ActivityKind = "lead" | "native" | "external";
/** Task-board role carried by a native member binding. */
export type ActivityRole = "lead" | "worker" | "reviewer";

/** One bounded recent action of a member. */
export interface ActivityLog {
  at: string;
  state: ActivityState;
  label: string;
  tool?: string;
  scope_conflict_task_ids?: string[];
}

/** Token totals kept for the mini usage bar. */
export type ActivityUsage = UiUsage;

/** How many per-model usage buckets the activity document keeps. */
export const MAX_ACTIVITY_USAGE_MODELS = 16;
const MAX_ACTIVITY_PROTOCOL_LENGTH = 32;

/** Real per-request usage attributed to the model that answered it. */
export interface ActivityModelUsage {
  model_alias: string;
  protocol: string;
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  total_tokens: number;
  /** Sum of every cost the provider reported; omitted when no request reported one. */
  cost_usd?: number;
  /** False when at least one request of this bucket had no usable price. */
  priced: boolean;
}

/** One node of the shared activity document. */
export interface ActivityMember {
  member_id: string;
  label: string;
  kind: ActivityKind;
  role: ActivityRole;
  state: ActivityState;
  /** When the current state last changed. */
  state_at: string;
  /** First registration or spawn, where known. */
  created_at?: string;
  /** When this member was last updated. */
  updated_at: string;
  logs: ActivityLog[];
  /** The model reported by the native host, e.g. a DeepSeek or Claude id. */
  model_name?: string;
  model_alias?: string;
  protocol?: ExternalProtocol;
  usage?: ActivityUsage;
  cost_usd?: number;
  /** Usage split by the model that actually served each request (0.6.3). */
  usage_by_model?: ActivityModelUsage[];
}

/** One recent message edge between two members. */
export interface ActivityMessage {
  at: string;
  from: string;
  to: string;
}

/** The shared per-board activity document. */
export interface ActivityDocument {
  version: 1;
  board_id: string;
  /** Private host routing metadata; never projected into an MCP Apps snapshot. */
  lead_conversation_id?: string;
  updated_at: string;
  members: ActivityMember[];
  messages: ActivityMessage[];
}

/** One trusted conversation-to-native-member association. */
export interface NativeMemberBinding {
  conversation_id: string;
  member_id: string;
  board_id: string;
  role: ActivityRole;
  created_at: string;
  updated_at: string;
}

interface NativeBindingIndex {
  version: 1;
  bindings: NativeMemberBinding[];
}

/** Input of the trusted native member registration entry. */
export interface BindNativeMemberInput {
  conversationId: string;
  memberId: string;
  role: ActivityRole;
}

/** Optional redactor applied to persisted display labels by the MCP server. */
export interface ActivityWriteOptions {
  redact?: (text: string) => string;
}

/** Workspace and state directory resolved from one hook payload. */
export interface HookWorkspace {
  workspaceRoot: string;
  stateDir: string;
}

/** State update reported by a native hook (or by a native message hook). */
export interface NativeActivityUpdate {
  state: ActivityState;
  tool?: string;
  label?: string;
  /** Model id from the hook stdin; persisted so the board can pick an avatar. */
  modelName?: string;
  taskId?: string;
  scopeConflictTaskIds?: readonly string[];
  at?: string;
}

/** Message edge reported by a native hook. */
export interface NativeMessageUpdate {
  fromMemberId?: string;
  toMemberId?: string;
  toConversationId?: string;
  at?: string;
}

interface ResolvedWriteScope {
  workspaceRoot: string;
  stateDir: string;
  boardId: string;
  boardDir: string;
  activityPath: string;
  redact?: (text: string) => string;
}

/** Maps one tool name to the activity state it represents. */
export function activityStateForTool(tool: string | undefined): ActivityState {
  if (typeof tool !== "string" || tool.length === 0) return "thinking";
  const name = tool.toLowerCase();
  if (MEMBER_APPROVAL_TOOLS.includes(name) || name.includes("approval") || name.includes("permission")) {
    return "blocked";
  }
  if (MEMBER_MESSAGE_TOOLS.includes(name) || name.includes("message") || name.startsWith("send")) {
    return "messaging";
  }
  if (
    MEMBER_COMMAND_TOOLS.includes(name) ||
    name.includes("command") ||
    name.includes("terminal") ||
    name.includes("shell") ||
    name.includes("exec")
  ) {
    return "running_cmd";
  }
  if (
    MEMBER_EDIT_TOOLS.includes(name) ||
    name.includes("edit") ||
    name.includes("write") ||
    name.includes("patch")
  ) {
    return "coding";
  }
  if (MEMBER_READ_TOOLS.includes(name) || name.startsWith("read") || name.includes("search") || name.includes("list")) {
    return "reading";
  }
  return "thinking";
}

/** Returns true for a valid activity state. */
export function isActivityState(value: unknown): value is ActivityState {
  return typeof value === "string" && ACTIVITY_STATE_SET.has(value);
}

/**
 * Reads the shared activity document of one board. Never throws: a missing,
 * corrupt, oversized or unsafe file simply contributes no activity.
 *
 * Every existing ancestor (workspace root, state dir, board dir) is verified to be
 * a real directory that is not a link or junction before the leaf is opened, so a
 * swapped-in directory cannot redirect the read outside the workspace.
 */
export async function readBoardActivity(
  workspaceRoot: string,
  stateDir: string,
  boardId: string,
  redact?: Redactor,
  observe?: ActivityReadObservation,
): Promise<ActivityDocument | null> {
  try {
    if (typeof workspaceRoot !== "string" || workspaceRoot.length === 0) return null;
    if (typeof stateDir !== "string" || stateDir.length === 0) return null;
    const board = normalizeBoardId(boardId);
    const root = await resolveWorkspaceDirectory(workspaceRoot);
    const state = resolveStateDirSafe(root, stateDir);
    if (state === null) return null;
    if (!(await verifyStateDirectory(root, state))) return null;
    const boardDir = path.join(state, board);
    if (!(await verifyStateDirectory(state, boardDir))) return null;
    return await readActivityFile(path.join(boardDir, ACTIVITY_FILE_NAME), board, redact, observe);
  } catch {
    return null;
  }
}

/**
 * Atomically updates the shared activity document of one board. The mutator runs
 * under the cross-process lock on a fresh copy; a thrown error aborts the write
 * and leaves the previous document intact. The MCP server passes its redactor so
 * display labels never persist a credential; hooks write metadata only.
 */
export async function updateBoardActivity(
  scope: ActivityScope,
  mutator: (document: ActivityDocument) => void | Promise<void>,
  options: ActivityWriteOptions = {},
): Promise<void> {
  if (!isRecord(scope)) throw invalidArgument("the activity scope is invalid");
  const resolved = await resolveWriteScope(scope, options.redact);
  await withLock(resolved.activityPath, async () => {
    const previous =
      (await readActivityFile(resolved.activityPath, resolved.boardId, options.redact)) ??
      emptyDocument(resolved.boardId);
    const priorUpdatedAt = previous.updated_at;
    await mutator(previous);
    if (previous.updated_at === priorUpdatedAt) {
      previous.updated_at = nowIso();
    }
    previous.board_id = resolved.boardId;
    await writeActivityDocument(resolved.activityPath, previous, options.redact);
  });
}

async function writeActivityDocument(activityPath: string, document: ActivityDocument, redact?: (text: string) => string): Promise<void> {
  const next = fitDocument(finalizeDocument(document, redact), activityPath);
  await atomicWriteFile(activityPath, JSON.stringify(next) + "\n");
}

/** Clears routing on an existing source board without creating missing state. */
async function clearMovedLeadConversation(stateDir: string, boardId: string, conversationId: string): Promise<void> {
  const boardDir = path.join(stateDir, boardId);
  if (!(await verifyStateDirectory(stateDir, boardDir, false))) return;
  const activityPath = path.join(boardDir, ACTIVITY_FILE_NAME);
  const stats = await nodeFsp.lstat(activityPath).catch(() => null);
  if (stats === null || !stats.isFile() || stats.isSymbolicLink() || stats.nlink > 1) return;
  // Check the Lead field under the lock: a hook that validated just before the
  // binding index changed may still be about to publish it.
  await withLock(activityPath, async () => {
    const document = await readActivityFile(activityPath, boardId);
    if (document?.lead_conversation_id !== conversationId) return;
    delete document.lead_conversation_id;
    document.updated_at = nowIso();
    await writeActivityDocument(activityPath, document);
  });
}

/**
 * Trusted registration entry used by team_native_bind (Lead only). A Lead may
 * move between boards with the same conversation and member id. Otherwise a
 * bound conversation keeps its board, member id and role.
 * Rebinding a member to a new conversation replaces the stale binding, as when
 * Antigravity restarts.
 */
export async function bindNativeMember(board: TaskBoard, input: BindNativeMemberInput): Promise<void> {
  if (!isRecord(board)) throw invalidArgument("the task board is invalid");
  const workspaceRoot = await resolveWorkspaceDirectory(board.workspaceRoot as unknown);
  const stateDir = await resolveStateDirectory(workspaceRoot, board.stateDir as unknown);
  const boardId = normalizeBoardId(board.boardId);
  const conversationId = normalizeConversationId(input.conversationId);
  const memberId = normalizeNativeMemberId(input.memberId);
  const role = normalizeRole(input.role);
  if (role === null) throw invalidArgument("the native member role is invalid");
  const bindingPath = path.join(stateDir, NATIVE_BINDINGS_FILE_NAME);
  await ensureRegularFile(bindingPath);
  const at = nowIso();
  await withLock(bindingPath, async () => {
    const previous = await readBindingIndex(bindingPath);
    const previousBoardId = previous.bindings.find((binding) => binding.conversation_id === conversationId)?.board_id;
    const next = upsertNativeBinding(previous, {
      conversation_id: conversationId,
      member_id: memberId,
      board_id: boardId,
      role,
      created_at: at,
      updated_at: at,
    });
    const createdAt = next.bindings.find((binding) => binding.conversation_id === conversationId)?.created_at ?? at;
    // Leave the index and source activity intact if the destination rejects the binding.
    await updateBoardActivity({ workspaceRoot, stateDir, boardId }, (document) => {
      if (role === "lead") document.lead_conversation_id = conversationId;
      else if (document.lead_conversation_id === conversationId) delete document.lead_conversation_id;
      const existing = document.members.find((member) => member.member_id === memberId);
      const kind: ActivityKind = role === "lead" ? "lead" : "native";
      if (existing === undefined) {
        document.members.push({
          member_id: memberId,
          label: memberId,
          kind,
          role,
          state: "idle",
          state_at: at,
          created_at: createdAt,
          updated_at: at,
          logs: [{ at, state: "idle", label: "joined" }],
        });
        return;
      }
      if (existing.kind === "external") {
        throw invalidArgument("an external member already owns the native member id", {
          member_id: memberId,
        });
      }
      existing.label = memberId;
      existing.kind = kind;
      existing.role = role;
      existing.created_at ??= createdAt;
      existing.updated_at = at;
      existing.logs = boundLogs(existing.logs.concat([{ at, state: existing.state, label: "joined" }]));
    });
    await atomicWriteFile(bindingPath, JSON.stringify(next) + "\n");
    if (previousBoardId !== undefined && previousBoardId !== boardId) {
      await clearMovedLeadConversation(stateDir, previousBoardId, conversationId);
    }
  });
}

/** Resolves the workspace root from one hook payload without requiring `.agent-team` to exist. */
export async function resolveHookWorkspaceRoot(
  input: { cwd?: unknown; workspacePaths?: unknown },
): Promise<string | null> {
  try {
    if (!isRecord(input)) return null;
    const cwd = await realDirectory(
      typeof input.cwd === "string" ? input.cwd : null,
      process.cwd(),
    );
    if (cwd === null) return null;
    const candidates: string[] = [];
    const rawPaths = normalizeStringList(input.workspacePaths);
    for (const raw of rawPaths) {
      const root = await realDirectory(raw, cwd);
      if (root !== null && !candidates.includes(root)) candidates.push(root);
    }
    let workspaceRoot: string | null = null;
    for (const candidate of candidates) {
      if (isInside(candidate, cwd) && (workspaceRoot === null || candidate.length > workspaceRoot.length)) {
        workspaceRoot = candidate;
      }
    }
    return workspaceRoot;
  } catch {
    return null;
  }
}

/** Resolves the shared workspace and state directory from one hook payload. */
export async function resolveHookWorkspace(
  input: { cwd?: unknown; workspacePaths?: unknown },
  env: NodeJS.ProcessEnv = process.env,
  { requireExistingStateDir = false }: { requireExistingStateDir?: boolean } = {},
): Promise<HookWorkspace | null> {
  try {
    const workspaceRoot = await resolveHookWorkspaceRoot(input);
    if (workspaceRoot === null) return null;
    const rawStateDir =
      typeof env.AGENT_TEAM_STATE_DIR === "string" && env.AGENT_TEAM_STATE_DIR.length > 0
        ? env.AGENT_TEAM_STATE_DIR
        : DEFAULT_STATE_DIR;
    const stateDir = resolveStateDirSafe(workspaceRoot, rawStateDir);
    if (stateDir === null) return null;
    if (!(await verifyStateDirectory(workspaceRoot, stateDir, !requireExistingStateDir))) return null;
    return { workspaceRoot, stateDir };
  } catch {
    return null;
  }
}

/** Finds the native member bound to one Antigravity conversation; null when unbound. */
export async function findNativeBinding(
  workspaceRoot: string,
  stateDir: string,
  conversationId: string,
): Promise<NativeMemberBinding | null> {
  try {
    const conversation = normalizeConversationId(conversationId);
    const root = await resolveWorkspaceDirectory(workspaceRoot);
    const directory = resolveStateDirSafe(root, stateDir);
    if (directory === null || !(await verifyStateDirectory(root, directory))) return null;
    const index = await readBindingIndex(path.join(directory, NATIVE_BINDINGS_FILE_NAME));
    if (index === null) return null;
    return index.bindings.find((binding) => binding.conversation_id === conversation) ?? null;
  } catch {
    return null;
  }
}

/** Records one native hook activity event; never throws and no-ops when unbound. */
export async function recordNativeActivity(
  workspaceRoot: string,
  stateDir: string,
  conversationId: string,
  update: NativeActivityUpdate,
): Promise<boolean> {
  try {
    if (!isRecord(update) || !isActivityState(update.state)) return false;
    const binding = await findNativeBinding(workspaceRoot, stateDir, conversationId);
    if (binding === null) return false;
    const at = normalizeTimestamp(update.at, nowIso());
    const state = update.state;
    const tool =
      typeof update.tool === "string" ? boundedText(update.tool, MAX_TOOL_NAME_LENGTH) : undefined;
    const label =
      sanitizeText(update.label, MAX_LABEL_LENGTH, undefined) ?? tool ?? state;
    const log: ActivityLog = { at, state, label, ...(tool !== undefined ? { tool } : {}) };
    const conflictIds = normalizeConflictTaskIds(update.scopeConflictTaskIds);
    if (conflictIds.length > 0) log.scope_conflict_task_ids = conflictIds;
    const modelName = sanitizeModelText(update.modelName, MAX_MODEL_NAME_LENGTH);
    await updateBoardActivity(
      { workspaceRoot: String(workspaceRoot), stateDir: String(stateDir), boardId: binding.board_id },
      async (document) => {
        if (binding.role === "lead") {
          // Recheck while holding the activity lock, without taking the binding
          // lock: a move holds that lock while clearing the source document.
          const current = await findNativeBinding(workspaceRoot, stateDir, conversationId);
          if (current?.role !== "lead" || current.board_id !== binding.board_id || current.member_id !== binding.member_id) {
            throw invalidArgument("the Lead conversation binding changed while recording activity");
          }
          document.lead_conversation_id ??= binding.conversation_id;
        }
        const existing = document.members.find((member) => member.member_id === binding.member_id);
        if (existing === undefined) {
          document.members.push({
            member_id: binding.member_id,
            label: binding.member_id,
            kind: binding.role === "lead" ? "lead" : "native",
            role: binding.role,
            state,
            state_at: at,
            created_at: binding.created_at,
            updated_at: at,
            logs: [log],
            ...(modelName !== null ? { model_name: modelName } : {}),
          });
          return;
        }
        if (existing.kind === "external") {
          throw invalidArgument("an external member owns the native member id", {
            member_id: binding.member_id,
          });
        }
        const stateChanged = existing.state !== state;
        existing.kind = binding.role === "lead" ? "lead" : "native";
        existing.role = binding.role;
        existing.created_at ??= binding.created_at;
        existing.state = state;
        existing.state_at = stateChanged ? at : existing.state_at;
        existing.updated_at = at;
        // A hook that omits the model keeps the last known id, because switching
        // models is rarer than any single event.
        if (modelName !== null) existing.model_name = modelName;
        existing.logs = boundLogs(
          existing.logs.concat([log]),
        );
      },
    );
    return true;
  } catch {
    return false;
  }
}

/** Resolve the current private wake target and revalidate the native binding. */
export async function boardLeadConversation(scope: ActivityScope): Promise<NativeMemberBinding | null> {
  const activity = await readBoardActivity(scope.workspaceRoot, scope.stateDir, scope.boardId);
  const conversation = activity?.lead_conversation_id;
  if (conversation === undefined) return null;
  const binding = await findNativeBinding(scope.workspaceRoot, scope.stateDir, conversation);
  return binding?.role === "lead" && binding.board_id === scope.boardId ? binding : null;
}

/** Records one native message edge; never throws and no-ops when unresolved. */
export async function recordNativeMessage(
  workspaceRoot: string,
  stateDir: string,
  conversationId: string,
  update: NativeMessageUpdate,
): Promise<boolean> {
  try {
    if (!isRecord(update)) return false;
    const from = await findNativeBinding(workspaceRoot, stateDir, conversationId);
    if (from === null) return false;
    let to: string | null =
      typeof update.toMemberId === "string" ? normalizeMemberId(update.toMemberId) : null;
    if (to === null && typeof update.toConversationId === "string") {
      const target = await findNativeBinding(workspaceRoot, stateDir, update.toConversationId);
      if (target === null || target.board_id !== from.board_id) return false;
      to = target.member_id;
    }
    if (to === null) return false;
    const at = normalizeTimestamp(update.at, nowIso());
    await updateBoardActivity(
      { workspaceRoot: String(workspaceRoot), stateDir: String(stateDir), boardId: from.board_id },
      (document) => {
        appendActivityMessage(document, { at, from: from.member_id, to });
      },
    );
    return true;
  } catch {
    return false;
  }
}

/** Records one message edge from the Lead to an external member (MCP runtime side). */
export async function recordActivityMessage(
  scope: ActivityScope,
  input: { from: string; to: string; at?: string },
  options: ActivityWriteOptions = {},
): Promise<void> {
  if (!isRecord(input)) throw invalidArgument("the activity message is invalid");
  const from = normalizeMemberId(input.from);
  const to = normalizeMemberId(input.to);
  const at = normalizeTimestamp(input.at, nowIso());
  await updateBoardActivity(scope, (document) => appendActivityMessage(document, { at, from, to }), options);
}

function emptyDocument(boardId: string): ActivityDocument {
  return { version: 1, board_id: boardId, updated_at: nowIso(), members: [], messages: [] };
}

function appendActivityMessage(document: ActivityDocument, message: ActivityMessage): void {
  document.messages.push(message);
  const ordered = document.messages
    .filter((item) => isRecord(item) && typeof item.at === "string" && typeof item.from === "string" && typeof item.to === "string")
    .sort((left, right) => (left.at < right.at ? -1 : left.at > right.at ? 1 : 0));
  document.messages = ordered.slice(-MAX_ACTIVITY_MESSAGES);
}

function finalizeDocument(document: ActivityDocument, redact?: (text: string) => string): ActivityDocument {
  const updatedAt = normalizeTimestamp(document.updated_at, nowIso());
  const members: ActivityMember[] = [];
  const seen = new Set<string>();
  for (const candidate of Array.isArray(document.members) ? document.members : []) {
    const member = normalizeActivityMember(candidate, updatedAt, redact, false);
    if (member === null || seen.has(member.member_id)) continue;
    seen.add(member.member_id);
    members.push(member);
  }
  const messages: ActivityMessage[] = [];
  for (const candidate of Array.isArray(document.messages) ? document.messages : []) {
    const message = normalizeActivityMessage(candidate);
    if (message !== null) messages.push(message);
  }
  messages.sort((left, right) => (left.at < right.at ? -1 : left.at > right.at ? 1 : 0));
  return {
    version: 1,
    board_id: document.board_id,
    ...leadConversationField(document.lead_conversation_id),
    updated_at: updatedAt,
    members: boundMembers(members),
    messages: messages.slice(-MAX_ACTIVITY_MESSAGES),
  };
}

/** Discards oldest messages, then trims the last member's logs before dropping that member. */
function fitDocument(document: ActivityDocument, filePath: string): ActivityDocument {
  let bytes = jsonByteLength(document) + 1; // trailing newline
  if (bytes <= MAX_ACTIVITY_BYTES) return document;

  const { messages } = document;
  let firstMessage = 0;
  while (firstMessage < messages.length && bytes > MAX_ACTIVITY_BYTES) {
    bytes -= jsonByteLength(messages[firstMessage++]!) + (firstMessage < messages.length ? 1 : 0);
  }
  if (bytes <= MAX_ACTIVITY_BYTES) return { ...document, messages: messages.slice(firstMessage) };

  const { members } = document;
  for (let index = members.length - 1; index >= 0; index -= 1) {
    const last = members[index]!;
    let firstLog = 0;
    while (firstLog < last.logs.length && bytes > MAX_ACTIVITY_BYTES) {
      bytes -= jsonByteLength(last.logs[firstLog++]!) + (firstLog < last.logs.length ? 1 : 0);
    }
    const trimmed = firstLog === 0 ? last : { ...last, logs: last.logs.slice(firstLog) };
    if (bytes <= MAX_ACTIVITY_BYTES) {
      return { ...document, messages: [], members: [...members.slice(0, index), trimmed] };
    }
    if (index === 0) break;
    bytes -= jsonByteLength(trimmed) + 1; // separator before the last member
    if (bytes <= MAX_ACTIVITY_BYTES) return { ...document, messages: [], members: members.slice(0, index) };
  }
  throw new TeamError("TEAM_STATE_CORRUPT", "the activity document is too large to store", {
    path: filePath,
  });
}

function jsonByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function boundMembers(members: readonly ActivityMember[]): ActivityMember[] {
  const live: ActivityMember[] = [];
  const finished: ActivityMember[] = [];
  for (const member of members) {
    if (member.state === "error" || member.state === "completed") finished.push(member);
    else live.push(member);
  }
  live.sort((left, right) => kindRank(left.kind) - kindRank(right.kind) || left.member_id.localeCompare(right.member_id));
  finished.sort((left, right) => (left.updated_at < right.updated_at ? 1 : left.updated_at > right.updated_at ? -1 : 0));
  return live.concat(finished).slice(0, MAX_ACTIVITY_MEMBERS);
}

function boundLogs(logs: readonly ActivityLog[]): ActivityLog[] {
  return logs.slice(-MAX_ACTIVITY_LOGS);
}

function kindRank(kind: ActivityKind): number {
  if (kind === "lead") return 0;
  if (kind === "native") return 1;
  return 2;
}

/**
 * Reads a private regular file without following a link and without letting it
 * grow past the cap between the size check and the read: lstat rejects a link at
 * the leaf, the opened handle is stat'ed again so a swapped file is still
 * rejected, and the read is bounded to the cap plus one byte.
 */
interface PrivateActivityFile {
  bytes: Buffer;
  stats: nodeFs.BigIntStats;
}

async function readPrivateFile(filePath: string, maxBytes: number, swapsLeft = 3, onMissing?: () => void): Promise<PrivateActivityFile | null> {
  let stats: nodeFs.BigIntStats;
  try {
    stats = await nodeFsp.lstat(filePath, { bigint: true });
  } catch (error) {
    const code = errorCodeOf(error);
    if (code === "ENOENT") onMissing?.();
    if (code === "ENOENT" || code === "ELOOP" || code === "ENOTDIR") return null;
    throw persistenceFailure("read", filePath, error);
  }
  if (stats.isSymbolicLink() || !stats.isFile() || stats.nlink !== 1n) return null;
  if (stats.size < 0n || stats.size > BigInt(maxBytes)) return null;
  let handle: nodeFsp.FileHandle | null = null;
  try {
    const flags = nodeFs.constants.O_RDONLY | (process.platform === "win32" ? 0 :
      nodeFs.constants.O_NOFOLLOW | nodeFs.constants.O_NONBLOCK);
    handle = await nodeFsp.open(filePath, flags);
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.nlink > 1n) return null;
    if (opened.nlink !== 1n || opened.dev !== stats.dev || opened.ino !== stats.ino) {
      // Another writer atomically replaced the snapshot after lstat. Never read
      // the swapped handle; retry the full private-file validation on its successor.
      await handle.close();
      handle = null;
      return swapsLeft > 0 ? readPrivateFile(filePath, maxBytes, swapsLeft - 1) : null;
    }
    if (opened.size < 0n || opened.size > BigInt(maxBytes)) return null;
    const size = Number(opened.size);
    const capacity = size + 1;
    const buffer = Buffer.allocUnsafe(capacity);
    let offset = 0;
    while (offset < capacity) {
      const { bytesRead } = await handle.read(buffer, offset, capacity - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const final = await handle.stat({ bigint: true });
    if (offset !== size || final.nlink !== 1n || !sameActivityFileVersion(opened, final)) return null;
    const named = await nodeFsp.lstat(filePath, { bigint: true });
    if (!named.isFile() || named.nlink !== 1n) return null;
    if (!sameActivityFileVersion(opened, named)) {
      await handle.close();
      handle = null;
      return swapsLeft > 0 ? readPrivateFile(filePath, maxBytes, swapsLeft - 1) : null;
    }
    return { bytes: buffer.subarray(0, size), stats: opened };
  } catch (error) {
    if (error instanceof TeamError) throw error;
    return null;
  } finally {
    if (handle !== null) {
      try {
        await handle.close();
      } catch {
        // A failed close only delays descriptor release until process exit.
      }
    }
  }
}

function sameActivityFileVersion(a: nodeFs.BigIntStats, b: nodeFs.BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

const MAX_ACTIVITY_CACHE_ENTRIES = 64;
const activityParseCache = new Map<string, { stats: nodeFs.BigIntStats; digest: string; value: unknown }>();

export interface ActivityReadObservation {
  readonly now: number;
  onVerified(): void;
  onExpiry(at: number): void;
}

async function readActivityFile(
  filePath: string,
  boardId: string,
  redact?: Redactor,
  observe?: ActivityReadObservation,
): Promise<ActivityDocument | null> {
  const raw = await readPrivateFile(filePath, MAX_ACTIVITY_BYTES, 3, observe && (() => observe.onVerified()));
  if (raw === null) return null;
  // Callers have already checked the real directory chain. Fold Windows casing
  // just as the path checks do; compare both metadata and the actual bytes.
  const canonical = path.resolve(filePath);
  const key = process.platform === "win32" ? canonical.toLowerCase() : canonical;
  const digest = createHash("sha256").update(raw.bytes).digest("hex");
  let entry = activityParseCache.get(key);
  if (entry === undefined || !sameActivityFileVersion(entry.stats, raw.stats) || entry.digest !== digest) {
    let value: unknown;
    try {
      value = JSON.parse(raw.bytes.toString("utf8"));
    } catch {
      value = null;
    }
    entry = { stats: raw.stats, digest, value };
  }
  activityParseCache.delete(key);
  activityParseCache.set(key, entry);
  if (activityParseCache.size > MAX_ACTIVITY_CACHE_ENTRIES) activityParseCache.delete(activityParseCache.keys().next().value!);

  // Never cache caller-specific redaction or time-dependent states. The
  // normalizer builds fresh members, logs, messages and model usage buckets.
  const result = normalizeActivityDocument(entry.value, boardId, redact, observe);
  if (result && normalizeTimestamp(isRecord(entry.value) ? entry.value.updated_at : undefined, "")) observe?.onVerified();
  return result;
}

function normalizeActivityDocument(value: unknown, boardId: string, redact?: Redactor, observe?: ActivityReadObservation): ActivityDocument | null {
  if (!isRecord(value) || !Array.isArray(value.members)) return null;
  const storedBoard = typeof value.board_id === "string" ? value.board_id : null;
  if (storedBoard !== null && storedBoard !== boardId) return null;
  const updatedAt = normalizeTimestamp(value.updated_at, nowIso());
  const now = observe?.now ?? Date.now();
  const members: ActivityMember[] = [];
  for (const candidate of value.members) {
    // Keep routing identities intact for the UI's opaque-id projection; only
    // model metadata needs the reader's redactor before its storage limits.
    const member = normalizeActivityMember(candidate, updatedAt, undefined, true, now, redact, observe);
    if (member !== null) members.push(member);
  }
  const messages: ActivityMessage[] = [];
  for (const candidate of Array.isArray(value.messages) ? value.messages : []) {
    const message = normalizeActivityMessage(candidate);
    if (message !== null) messages.push(message);
  }
  messages.sort((left, right) => (left.at < right.at ? -1 : left.at > right.at ? 1 : 0));
  return {
    version: 1,
    board_id: boardId,
    ...leadConversationField(value.lead_conversation_id),
    updated_at: updatedAt,
    members: boundMembers(members),
    messages: messages.slice(-MAX_ACTIVITY_MESSAGES),
  };
}

function normalizeActivityMember(
  value: unknown,
  defaultAt: string,
  redact?: (text: string) => string,
  refresh = false,
  now = Date.now(),
  modelRedact = redact,
  observe?: ActivityReadObservation,
): ActivityMember | null {
  if (!isRecord(value)) return null;
  const memberId =
    typeof value.member_id === "string" ? sanitizeText(value.member_id, MAX_MEMBER_ID_LENGTH, redact) : null;
  if (memberId === null || !MEMBER_ID_PATTERN.test(memberId)) return null;
  const role = normalizeRole(value.role, true);
  if (role === null) return null;
  const state = isActivityState(value.state) ? value.state : "idle";
  const updatedAt = normalizeTimestamp(value.updated_at, defaultAt);
  const stateAt = normalizeTimestamp(value.state_at, updatedAt);
  const createdAt = normalizeTimestamp(value.created_at, "");
  const rawKind = value.kind;
  const kind: ActivityKind =
    role === "lead" ? "lead" : rawKind === "external" ? "external" : "native";
  const label = sanitizeText(value.label, MAX_LABEL_LENGTH, redact) ?? memberId;
  const member: ActivityMember = {
    member_id: memberId,
    label,
    kind,
    role,
    state,
    state_at: stateAt,
    ...(createdAt ? { created_at: createdAt } : {}),
    updated_at: updatedAt,
    logs: normalizeLogs(value.logs, updatedAt, redact),
  };
  if (kind === "external") {
    const protocol = typeof value.protocol === "string" ? value.protocol : null;
    if (protocol !== null && (PROTOCOLS as readonly string[]).includes(protocol)) {
      member.protocol = protocol as ExternalProtocol;
    }
    const alias = sanitizeModelText(value.model_alias, MAX_MODEL_ALIAS_LENGTH, modelRedact);
    if (alias !== null) member.model_alias = alias;
    const usage = normalizeUsage(value.usage);
    if (usage !== null) member.usage = usage;
    if (typeof value.cost_usd === "number" && Number.isFinite(value.cost_usd) && value.cost_usd >= 0) {
      member.cost_usd = Math.min(value.cost_usd, 1_000_000);
    }
    const usageByModel = normalizeModelUsage(value.usage_by_model, modelRedact);
    if (usageByModel !== undefined && usageByModel.length > 0) member.usage_by_model = usageByModel;
  } else {
    // Native members report the bare model id of their own runtime; the shared
    // hook stdin shape is not trusted further than a bounded display string.
    const modelName = sanitizeModelText(value.model_name, MAX_MODEL_NAME_LENGTH, modelRedact);
    if (modelName !== null) member.model_name = modelName;
  }
  return refresh ? refreshMember(member, now, observe) : member;
}

function refreshMember(member: ActivityMember, now: number, observe?: ActivityReadObservation): ActivityMember {
  const stateAt = Date.parse(member.state_at);
  if (member.state === "completed" && Number.isFinite(stateAt)) {
    if (now - stateAt >= ACTIVITY_COMPLETED_MS) return { ...member, state: "idle", state_at: member.updated_at };
    observe?.onExpiry(stateAt + ACTIVITY_COMPLETED_MS);
  }
  if ((member.kind === "native" || member.kind === "lead") && ACTIVE_ACTIVITY_STATES.includes(member.state)) {
    const updatedAt = Date.parse(member.updated_at);
    if (Number.isFinite(updatedAt)) {
      if (now - updatedAt > ACTIVITY_STALE_MS) return { ...member, state: "idle", state_at: member.updated_at };
      observe?.onExpiry(updatedAt + ACTIVITY_STALE_MS + 1);
    }
  }
  return member;
}

function normalizeConflictTaskIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.slice(0, 32).filter((id): id is string => typeof id === "string" && isTaskId(id)))];
}

function normalizeLogs(
  value: unknown,
  fallbackAt: string,
  redact?: (text: string) => string,
): ActivityLog[] {
  if (!Array.isArray(value)) return [];
  const logs: ActivityLog[] = [];
  for (const candidate of value) {
    if (!isRecord(candidate) || !isActivityState(candidate.state)) continue;
    const at = normalizeTimestamp(candidate.at, fallbackAt);
    const label = sanitizeText(candidate.label, MAX_LABEL_LENGTH, redact) ?? candidate.state;
    const log: ActivityLog = { at, state: candidate.state, label };
    const tool = sanitizeText(candidate.tool, MAX_TOOL_NAME_LENGTH, redact);
    if (tool !== null) log.tool = tool;
    const ids = normalizeConflictTaskIds(candidate.scope_conflict_task_ids);
    if (ids.length > 0) log.scope_conflict_task_ids = ids;
    logs.push(log);
  }
  return boundLogs(logs);
}

function normalizeActivityMessage(value: unknown): ActivityMessage | null {
  if (!isRecord(value)) return null;
  const from = typeof value.from === "string" ? sanitizeText(value.from, MAX_MEMBER_ID_LENGTH, undefined) : null;
  const to = typeof value.to === "string" ? sanitizeText(value.to, MAX_MEMBER_ID_LENGTH, undefined) : null;
  if (from === null || to === null) return null;
  if (!MEMBER_ID_PATTERN.test(from) || !MEMBER_ID_PATTERN.test(to)) return null;
  return { at: normalizeTimestamp(value.at, nowIso()), from, to };
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER)
    : undefined;
}

/** Adds already-validated token counts without ever exceeding the safe integer range. */
function tokenSum(...values: number[]): number {
  let sum = 0;
  for (const value of values) {
    sum = Math.min(Number.MAX_SAFE_INTEGER, sum + value);
  }
  return sum;
}

function normalizeUsage(value: unknown): ActivityUsage | null {
  if (!isRecord(value)) return null;
  const input = tokenCount(value.input_tokens);
  const output = tokenCount(value.output_tokens);
  if (input === undefined || output === undefined) return null;
  const usage: ActivityUsage = { input_tokens: input, output_tokens: output };
  const cached = tokenCount(value.cache_read_tokens);
  const written = tokenCount(value.cache_write_tokens);
  if (cached !== undefined) usage.cache_read_tokens = cached;
  if (written !== undefined) usage.cache_write_tokens = written;
  return usage;
}

/**
 * Rebuilds bounded per-model usage buckets. More than MAX_ACTIVITY_USAGE_MODELS
 * buckets are merged into one "other" bucket so the persisted document stays
 * small while the token and cost totals remain complete.
 */
function normalizeModelUsage(
  value: unknown,
  redact?: (text: string) => string,
): ActivityModelUsage[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const byKey = new Map<string, ActivityModelUsage>();
  for (const candidate of value.slice(0, 64)) {
    if (!isRecord(candidate)) continue;
    const alias = sanitizeModelText(candidate.model_alias, MAX_MODEL_ALIAS_LENGTH, redact);
    if (alias === null) continue;
    const rawProtocol = sanitizeText(candidate.protocol, MAX_ACTIVITY_PROTOCOL_LENGTH, redact);
    const protocol = rawProtocol ?? "unknown";
    const input = tokenCount(candidate.input_tokens) ?? 0;
    const output = tokenCount(candidate.output_tokens) ?? 0;
    const cacheRead = tokenCount(candidate.cache_read_tokens) ?? 0;
    const cacheWrite = tokenCount(candidate.cache_write_tokens) ?? 0;
    // Recompute the total from the validated components: never trust a reported
    // total that may omit cache tokens or overstate the sum of its parts.
    const total = tokenSum(input, output, cacheRead, cacheWrite);
    const requests = tokenCount(candidate.requests) ?? 0;
    const cost =
      typeof candidate.cost_usd === "number" && Number.isFinite(candidate.cost_usd) && candidate.cost_usd >= 0
        ? Math.min(candidate.cost_usd, 1_000_000)
        : undefined;
    const priced = candidate.priced === true;
    const key = protocol + "\u0000" + alias;
    const existing = byKey.get(key);
    if (existing === undefined) {
      byKey.set(key, {
        model_alias: alias,
        protocol,
        requests,
        input_tokens: input,
        output_tokens: output,
        cache_read_tokens: cacheRead,
        cache_write_tokens: cacheWrite,
        total_tokens: total,
        ...(cost === undefined ? {} : { cost_usd: cost }),
        priced,
      });
      continue;
    }
    existing.requests += requests;
    existing.input_tokens += input;
    existing.output_tokens += output;
    existing.cache_read_tokens += cacheRead;
    existing.cache_write_tokens += cacheWrite;
    existing.total_tokens += total;
    existing.priced = existing.priced && priced;
    if (cost !== undefined) existing.cost_usd = (existing.cost_usd ?? 0) + cost;
  }
  const buckets = [...byKey.values()].sort((left, right) => {
    if (left.total_tokens !== right.total_tokens) return right.total_tokens - left.total_tokens;
    if (left.model_alias !== right.model_alias) return left.model_alias < right.model_alias ? -1 : 1;
    if (left.protocol === right.protocol) return 0;
    return left.protocol < right.protocol ? -1 : 1;
  });
  if (buckets.length <= MAX_ACTIVITY_USAGE_MODELS) return buckets;
  const kept = buckets.slice(0, MAX_ACTIVITY_USAGE_MODELS - 1);
  const other: ActivityModelUsage = {
    model_alias: "other",
    protocol: "other",
    requests: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    total_tokens: 0,
    priced: true,
  };
  for (const bucket of buckets.slice(MAX_ACTIVITY_USAGE_MODELS - 1)) {
    other.requests += bucket.requests;
    other.input_tokens += bucket.input_tokens;
    other.output_tokens += bucket.output_tokens;
    other.cache_read_tokens += bucket.cache_read_tokens;
    other.cache_write_tokens += bucket.cache_write_tokens;
    other.total_tokens += bucket.total_tokens;
    other.priced = other.priced && bucket.priced;
    if (bucket.cost_usd !== undefined) other.cost_usd = (other.cost_usd ?? 0) + bucket.cost_usd;
  }
  return [...kept, other];
}

async function readBindingIndex(filePath: string): Promise<NativeBindingIndex> {
  const raw = await readPrivateFile(filePath, MAX_NATIVE_BINDINGS_BYTES);
  if (raw === null) return { version: 1, bindings: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.bytes.toString("utf8"));
  } catch {
    return { version: 1, bindings: [] };
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.bindings)) return { version: 1, bindings: [] };
  const bindings: NativeMemberBinding[] = [];
  const seen = new Set<string>();
  for (const candidate of parsed.bindings) {
    const binding = normalizeNativeBinding(candidate);
    if (binding === null || seen.has(binding.conversation_id)) continue;
    seen.add(binding.conversation_id);
    bindings.push(binding);
  }
  return { version: 1, bindings: fitBindings(bindings) };
}

function normalizeNativeBinding(value: unknown): NativeMemberBinding | null {
  if (!isRecord(value)) return null;
  const conversationId = typeof value.conversation_id === "string" ? value.conversation_id : null;
  if (conversationId === null || !UUID_PATTERN.test(conversationId)) return null;
  const memberId = typeof value.member_id === "string" ? sanitizeText(value.member_id, MAX_NATIVE_MEMBER_ID_LENGTH, undefined) : null;
  if (memberId === null || !NATIVE_MEMBER_ID_PATTERN.test(memberId)) return null;
  let boardId: string;
  try {
    boardId = normalizeBoardId(value.board_id);
  } catch {
    return null;
  }
  const role = normalizeRole(value.role, true);
  if (role === null) return null;
  const createdAt = normalizeTimestamp(value.created_at, nowIso());
  return {
    conversation_id: conversationId,
    member_id: memberId,
    board_id: boardId,
    role,
    created_at: createdAt,
    updated_at: normalizeTimestamp(value.updated_at, createdAt),
  };
}

function upsertNativeBinding(index: NativeBindingIndex, next: NativeMemberBinding): NativeBindingIndex {
  const bindings = index.bindings.slice();
  const byConversation = bindings.findIndex((binding) => binding.conversation_id === next.conversation_id);
  if (byConversation >= 0) {
    const existing = bindings[byConversation] as NativeMemberBinding;
    const movesBoard = existing.board_id !== next.board_id;
    const isSameLead = existing.role === "lead" && next.role === "lead" && existing.member_id === next.member_id;
    if (existing.member_id !== next.member_id || existing.role !== next.role || (movesBoard && !isSameLead)) {
      throw invalidArgument("the conversation is already bound to another native member", {
        reason: "conversation-already-bound",
        member_id: existing.member_id,
        board_id: existing.board_id,
      });
    }
    bindings[byConversation] = {
      ...existing,
      board_id: next.board_id,
      role: next.role,
      updated_at: next.updated_at,
    };
    const retained = movesBoard ? bindings.filter((binding) =>
      binding.conversation_id === next.conversation_id ||
      binding.board_id !== next.board_id || binding.member_id !== next.member_id,
    ) : bindings;
    return { version: 1, bindings: sortBindings(retained) };
  }
  const byMember = bindings.findIndex(
    (binding) => binding.board_id === next.board_id && binding.member_id === next.member_id,
  );
  if (byMember >= 0) {
    const existing = bindings[byMember] as NativeMemberBinding;
    bindings[byMember] = {
      ...existing,
      conversation_id: next.conversation_id,
      role: next.role,
      updated_at: next.updated_at,
    };
    return { version: 1, bindings: sortBindings(bindings) };
  }
  bindings.push(next);
  return { version: 1, bindings: fitBindings(bindings) };
}

function fitBindings(bindings: readonly NativeMemberBinding[]): NativeMemberBinding[] {
  const sorted = sortBindings(bindings);
  const bounded: NativeMemberBinding[] = [];
  let bytes = jsonByteLength({ version: 1, bindings: [] }) + 1;
  for (const binding of sorted) {
    if (bounded.length >= MAX_NATIVE_BINDINGS) break;
    bytes += jsonByteLength(binding) + (bounded.length > 0 ? 1 : 0);
    // Preserve one binding even when it alone exceeds the byte bound.
    if (bounded.length > 0 && bytes > MAX_NATIVE_BINDINGS_BYTES) break;
    bounded.push(binding);
  }
  return bounded;
}

function sortBindings(bindings: readonly NativeMemberBinding[]): NativeMemberBinding[] {
  return bindings
    .slice()
    .sort((left, right) => (left.updated_at < right.updated_at ? 1 : left.updated_at > right.updated_at ? -1 : 0));
}

async function resolveWriteScope(
  scope: ActivityScope,
  redact?: (text: string) => string,
): Promise<ResolvedWriteScope> {
  const workspaceRoot = await resolveWorkspaceDirectory(scope.workspaceRoot);
  const stateDir = await resolveStateDirectory(workspaceRoot, scope.stateDir);
  const boardId = normalizeBoardId(scope.boardId);
  const boardDir = path.join(stateDir, boardId);
  if (!(await verifyStateDirectory(stateDir, boardDir))) {
    throw invalidArgument("the board directory is unsafe");
  }
  await ensureDirectory(boardDir);
  if (!(await verifyStateDirectory(stateDir, boardDir))) {
    throw invalidArgument("the board directory is unsafe");
  }
  const activityPath = path.join(boardDir, ACTIVITY_FILE_NAME);
  await ensureRegularFile(activityPath);
  return { workspaceRoot, stateDir, boardId, boardDir, activityPath, ...(redact !== undefined ? { redact } : {}) };
}

async function resolveWorkspaceDirectory(value: unknown): Promise<string> {
  if (typeof value !== "string" || value.length === 0 || !path.isAbsolute(value)) {
    throw invalidArgument("the workspace root must be an absolute path");
  }
  let stats: nodeFs.Stats;
  try {
    stats = await nodeFsp.lstat(value);
  } catch (error) {
    throw persistenceFailure("inspect", value, error);
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw invalidArgument("the workspace root is not a directory");
  }
  try {
    return await nodeFsp.realpath(value);
  } catch {
    throw invalidArgument("the workspace root could not be resolved");
  }
}

async function resolveStateDirectory(root: string, value: unknown): Promise<string> {
  if (typeof value !== "string" || value.length === 0) {
    throw invalidArgument("the state directory is invalid");
  }
  const resolved = path.isAbsolute(value) ? path.resolve(value) : path.resolve(root, value);
  if (!isInside(root, resolved)) {
    throw invalidArgument("the state directory must stay inside the workspace");
  }
  if (samePath(root, resolved)) {
    throw invalidArgument("the state directory must not be the workspace root");
  }
  // Check existing ancestors before mkdir can follow any links, then check
  // the resulting directory chain again before using it.
  if (!(await verifyStateDirectory(root, resolved))) {
    throw invalidArgument("the state directory is unsafe");
  }
  try {
    await nodeFsp.mkdir(resolved, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw persistenceFailure("create", resolved, error);
  }
  if (!(await verifyStateDirectory(root, resolved))) {
    throw invalidArgument("the state directory is unsafe");
  }
  let real: string;
  try {
    real = await nodeFsp.realpath(resolved);
  } catch {
    throw invalidArgument("the state directory could not be resolved");
  }
  if (!samePath(real, resolved)) throw invalidArgument("the state directory is unsafe");
  return real;
}

function resolveStateDirSafe(root: string, value: string): string | null {
  try {
    const resolved = path.isAbsolute(value) ? path.resolve(value) : path.resolve(root, value);
    if (!isInside(root, resolved)) return null;
    if (samePath(root, resolved)) return null;
    return resolved;
  } catch {
    return null;
  }
}

/** Verifies the directory chain, optionally requiring every component to exist. */
async function verifyStateDirectory(root: string, directory: string, allowMissing = true): Promise<boolean> {
  const relative = path.relative(root, directory);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return false;
  if (relative === "") return false;
  let current = root;
  for (const component of relative.split(path.sep)) {
    if (component.length === 0) continue;
    current = path.join(current, component);
    let stats: nodeFs.Stats;
    try {
      stats = await nodeFsp.lstat(current);
    } catch (error) {
      return allowMissing && errorCodeOf(error) === "ENOENT";
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) return false;
    try {
      if (!samePath(await nodeFsp.realpath(current), current)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/** The platform path comparator folds Windows drive/component case, not links. */
function samePath(left: string, right: string): boolean {
  return path.relative(left, right) === "";
}

async function realDirectory(value: string | null, base: string): Promise<string | null> {
  if (value === null || value.length === 0) return null;
  try {
    const resolved = path.isAbsolute(value) ? path.resolve(value) : path.resolve(base, value);
    const stats = await nodeFsp.lstat(resolved);
    if (stats.isSymbolicLink() || !stats.isDirectory()) return null;
    return await nodeFsp.realpath(resolved);
  } catch {
    return null;
  }
}

function normalizeStringList(value: unknown): string[] {
  if (typeof value === "string") return value.length > 0 ? [value] : [];
  if (!Array.isArray(value)) return [];
  const list: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.length > 0) list.push(item);
  }
  return list;
}

function isInside(root: string, child: string): boolean {
  const relative = path.relative(root, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

async function ensureDirectory(directory: string): Promise<void> {
  let stats: nodeFs.Stats | null = null;
  try {
    stats = await nodeFsp.lstat(directory);
  } catch (error) {
    if (errorCodeOf(error) !== "ENOENT") throw persistenceFailure("inspect", directory, error);
  }
  if (stats === null) {
    try {
      await nodeFsp.mkdir(directory, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw persistenceFailure("create", directory, error);
    }
    stats = await nodeFsp.lstat(directory);
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw invalidArgument("the team state directory is unsafe", { path: directory });
  }
}

async function ensureRegularFile(filePath: string): Promise<void> {
  let stats: nodeFs.Stats | null = null;
  try {
    stats = await nodeFsp.lstat(filePath);
  } catch (error) {
    if (errorCodeOf(error) !== "ENOENT") throw persistenceFailure("inspect", filePath, error);
  }
  if (stats === null) {
    try {
      const handle = await nodeFsp.open(filePath, "wx", 0o600);
      await handle.close();
    } catch (error) {
      if (errorCodeOf(error) !== "EEXIST") throw persistenceFailure("create", filePath, error);
    }
    stats = await nodeFsp.lstat(filePath);
  }
  if (stats.isSymbolicLink() || !stats.isFile() || stats.nlink > 1) {
    throw corruptFailure("the team activity file is not a private regular file", { path: filePath });
  }
}

async function atomicWriteFile(target: string, body: string): Promise<void> {
  const temporary = target + ".tmp-" + process.pid + "-" + randomBytes(6).toString("hex");
  let handle: nodeFsp.FileHandle | null = null;
  try {
    handle = await nodeFsp.open(temporary, "wx", 0o600);
    await handle.write(body);
    await handle.sync();
    await handle.close();
    handle = null;
    await nodeFsp.rename(temporary, target);
  } catch (error) {
    if (handle !== null) {
      try {
        await handle.close();
      } catch {
        // The temporary file is removed below regardless.
      }
    }
    try {
      await nodeFsp.unlink(temporary);
    } catch {
      // A missing temporary file already achieved the cleanup.
    }
    throw persistenceFailure("replace", target, error);
  }
}

async function withLock<T>(target: string, run: () => Promise<T>): Promise<T> {
  // The lock path is validated before and after acquisition: a symlink or a
  // foreign non-directory there could redirect proper-lockfile outside the board.
  await assertLockPath(target + ".lock");
  let release: (() => Promise<void>) | null = null;
  try {
    const { default: lockfile } = await import("proper-lockfile");
    release = await lockfile.lock(target, LOCK_OPTIONS);
  } catch (error) {
    throw persistenceFailure("lock", target, error);
  }
  try {
    await assertLockPath(target + ".lock");
    await assertPrivateRegularFile(target);
    return await run();
  } finally {
    if (release !== null) {
      try {
        await release();
      } catch {
        // A failed unlock only delays the next writer; the lock is stale-bounded.
      }
    }
  }
}

/** Rejects a lock path that is a link, a file or a redirected directory. */
async function assertLockPath(lockPath: string): Promise<void> {
  let stats: nodeFs.Stats;
  try {
    stats = await nodeFsp.lstat(lockPath);
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") return;
    throw persistenceFailure("inspect", lockPath, error);
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw corruptFailure("the team activity lock path is unsafe", { path: lockPath });
  }
  try {
    if (!samePath(await nodeFsp.realpath(lockPath), lockPath)) {
      throw corruptFailure("the team activity lock path is unsafe", { path: lockPath });
    }
  } catch (error) {
    if (error instanceof TeamError) throw error;
    throw corruptFailure("the team activity lock path is unsafe", { path: lockPath });
  }
}

/** Rejects a target file that is not a private regular file; missing is fine. */
async function assertPrivateRegularFile(filePath: string): Promise<void> {
  let stats: nodeFs.Stats;
  try {
    stats = await nodeFsp.lstat(filePath);
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") return;
    throw persistenceFailure("inspect", filePath, error);
  }
  if (stats.isSymbolicLink() || !stats.isFile() || stats.nlink > 1) {
    throw corruptFailure("the team activity file is not a private regular file", { path: filePath });
  }
}

function leadConversationField(value: unknown): { lead_conversation_id?: string } {
  return typeof value === "string" && value.length <= MAX_CONVERSATION_ID_LENGTH && UUID_PATTERN.test(value)
    ? { lead_conversation_id: value } : {};
}

function normalizeConversationId(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_CONVERSATION_ID_LENGTH) {
    throw invalidArgument("the conversation id must be an Antigravity UUID");
  }
  if (!UUID_PATTERN.test(value)) throw invalidArgument("the conversation id must be an Antigravity UUID");
  return value;
}

function normalizeNativeMemberId(value: unknown): string {
  if (typeof value !== "string" || value.length > MAX_NATIVE_MEMBER_ID_LENGTH) {
    throw invalidArgument("the native member id is invalid");
  }
  if (!NATIVE_MEMBER_ID_PATTERN.test(value)) throw invalidArgument("the native member id is invalid");
  return value;
}

function normalizeMemberId(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) throw invalidArgument("the member id is invalid");
  const bounded = boundedText(value, MAX_MEMBER_ID_LENGTH);
  if (!MEMBER_ID_PATTERN.test(bounded)) throw invalidArgument("the member id is invalid");
  return bounded;
}

function normalizeRole(value: unknown, lenient = false): ActivityRole | null {
  if (value === "lead" || value === "worker" || value === "reviewer") return value;
  if (lenient) return null;
  throw invalidArgument("the native member role is invalid");
}

function normalizeTimestamp(value: unknown, fallback: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_TIMESTAMP_LENGTH) return fallback;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return fallback;
  return value;
}

function sanitizeText(
  value: unknown,
  limit: number,
  redact?: (text: string) => string,
): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const text = redact === undefined ? value : redact(value);
  if (text.length === 0) return null;
  return boundedText(text, limit);
}

function sanitizeModelText(value: unknown, limit: number, redact?: Redactor): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const text = redactCredentialShapes(redact === undefined ? value : redact(value));
  // A hook without configured credentials cannot safely retain a fragment of
  // an overlong model value for later snapshot readers to redact.
  if (text.length === 0 || (redact === undefined && text.length > limit)) return null;
  return boundedText(text, limit);
}

function boundedText(value: string, limit: number): string {
  return value.length > limit ? value.slice(0, limit - 1) + "\u2026" : value;
}

function nowIso(): string {
  return new Date().toISOString();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function invalidArgument(message: string, details: Record<string, unknown> = {}): TeamError {
  return new TeamError("TEAM_INVALID_ARGUMENT", message, details);
}

function persistenceFailure(action: string, target: string, cause?: unknown): TeamError {
  const causeCode = errorCodeOf(cause) ?? "unknown";
  const code: TeamErrorCode =
    causeCode === "EACCES" || causeCode === "EPERM"
      ? "TEAM_UNAUTHORIZED"
      : "TEAM_TASK_PERSISTENCE_UNCONFIRMED";
  return new TeamError(code, "could not " + action + " the team activity file", {
    path: target,
    cause: causeCode,
  });
}

function corruptFailure(message: string, details: Record<string, unknown>): TeamError {
  return new TeamError("TEAM_STATE_CORRUPT", message, details);
}
