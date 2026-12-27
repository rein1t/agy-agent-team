import {
  ACTIVITY_STATES,
  SNAPSHOT_IDLE_MAX_MS,
  type UiSnapshotUnchanged,
  isTeamWakeSidecarId,
  type ActivityState,
  type TeamWakeSidecarId,
  type UiEdge,
  type UiEvent,
  type UiLog,
  type UiNode,
  type UiOpenResult,
  type UiSnapshot,
  type UiTask,
} from "../src/ui/contract.js";
import { memberContinuationEvidenceOf, promptUsageBudgetOf, reasoningEffortOf } from "../src/external/member-capabilities.js";
import { readAvatarAccent } from "./avatar-view.js";
import { registerSnapshotCompleteness, type NodeCompleteness } from "./attention.js";
import { planDecisionSourceOf, resolveBackendText, reviewHistorySourceOf } from "./review-sections.js";

export { resolveBackendText } from "./review-sections.js";

const MAX_NODES = 160;
const MAX_EDGES = 320;
const MAX_TASKS = 400;
const MAX_LOGS = 10;
const MAX_EVENTS = 80;
const MAX_TASK_CHIPS = 32;

export type ApprovalMode = "follow-host" | "strict" | "auto";
type ApprovalScope = "workspace" | "global";

export interface WorkspaceOption {
  workspace_root: string;
  label: string;
}

export interface BoardSummary {
  workspace_root: string;
  board_id: string;
  task_count: number;
  updated_at?: string;
  active_task_count?: number;
  running_member_count?: number;
  archived?: boolean;
  archived_at?: string;
}

interface NativeActivityEntry {
  kind: string;
  text: string;
  tool?: string;
  at?: string;
}

interface NativeActivityGroup {
  member_id: string;
  conversation_id: string;
  role: string;
  available: boolean;
  updated_at: string;
  entries: NativeActivityEntry[];
}

export interface UiSnapshotView extends UiSnapshot {
  native_activity?: NativeActivityGroup[];
  archived?: boolean;
  workspace_changed?: boolean;
}

interface ApprovalSettings {
  mode: ApprovalMode;
  workspaceMode: ApprovalMode | null;
  globalMode: ApprovalMode | null;
  source: string;
  sidecarEnabled: boolean;
  sidecarId?: TeamWakeSidecarId;
}

export interface ApprovalState {
  status: "unknown" | "loading" | "ready" | "error";
  settings: ApprovalSettings | null;
  scope: ApprovalScope;
  saving: boolean;
  message: string;
}

function readBoardSummary(value: unknown): BoardSummary | null {
  const record = readRecord(value);
  if (!record) return null;
  const workspaceRoot = readString(record.workspace_root);
  const boardId = readString(record.board_id);
  if (workspaceRoot === "" || boardId === "") return null;
  const activeCount = Math.max(0, Math.round(readNumber(record.active_task_count, 0)));
  const runningCount = Math.max(0, Math.round(readNumber(record.running_member_count, 0)));
  const archivedAt = readTime(record.archived_at);
  return {
    workspace_root: workspaceRoot,
    board_id: boardId,
    task_count: Math.max(0, Math.round(readNumber(record.task_count, 0))),
    updated_at: readTime(record.updated_at) || undefined,
    ...(activeCount > 0 ? { active_task_count: activeCount } : {}),
    ...(runningCount > 0 ? { running_member_count: runningCount } : {}),
    ...(record.archived === true ? { archived: true } : {}),
    ...(archivedAt ? { archived_at: archivedAt } : {}),
  };
}

export function readBoards(value: unknown): BoardSummary[] {
  if (!Array.isArray(value)) return [];
  const boards: BoardSummary[] = [];
  for (const item of value) {
    if (boards.length >= 256) break;
    const board = readBoardSummary(item);
    if (board) boards.push(board);
  }
  return boards;
}

export function readWorkspaces(value: unknown): WorkspaceOption[] {
  if (!Array.isArray(value)) return [];
  const workspaces: WorkspaceOption[] = [];
  for (const item of value) {
    if (workspaces.length >= 20) break;
    const record = readRecord(item);
    if (!record) continue;
    const root = readString(record.workspace_root);
    if (!root) continue;
    const label = readString(record.label) || root.replace(/[\\/]+$/u, "").split(/[\\/]/u).pop() || root;
    workspaces.push({ workspace_root: root, label });
  }
  return workspaces;
}

function readApprovalMode(value: unknown): ApprovalMode | null {
  if (value === "follow-host" || value === "strict" || value === "auto") return value;
  return null;
}

export function readApprovalSettings(value: unknown): ApprovalSettings | null {
  const record = readRecord(value);
  if (!record) return null;
  const sidecarId = isTeamWakeSidecarId(record.sidecar_id) ? record.sidecar_id : undefined;
  return {
    mode: readApprovalMode(record.mode) ?? "follow-host",
    workspaceMode: readApprovalMode(record.workspace_mode),
    globalMode: readApprovalMode(record.global_mode),
    source: readString(record.source) || "unknown",
    sidecarEnabled: sidecarId !== undefined && record.sidecar_enabled === true,
    ...(sidecarId === undefined ? {} : { sidecarId }),
  };
}

// ───────────────────────────────────────────────────────────────
// Snapshot readers: server structured content is untrusted input.
// ───────────────────────────────────────────────────────────────
export function readRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function readString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function readNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function readOptionalCost(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function readBool(value: unknown): boolean {
  return value === true;
}

function readStringList(value: unknown, max: number): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  for (const item of value) {
    if (result.length >= max) break;
    if (typeof item === "string") result.push(item);
  }
  return result;
}

/** Same visible items as readStringList, plus whether the raw list was complete and all-string. */
function readStringListWithEvidence(value: unknown, max: number): { items: string[]; complete: boolean } {
  if (!Array.isArray(value)) return { items: [], complete: false };
  const items: string[] = [];
  let complete = true;
  for (const item of value) {
    if (typeof item !== "string") {
      complete = false;
      continue;
    }
    if (items.length >= max) {
      complete = false;
      break;
    }
    items.push(item);
  }
  return { items, complete };
}

function readTime(value: unknown): string {
  if (typeof value !== "string") return "";
  return Number.isFinite(Date.parse(value)) ? value : "";
}

function readActivityState(value: unknown): ActivityState {
  if (typeof value === "string") {
    for (const candidate of ACTIVITY_STATES) {
      if (candidate === value) return candidate;
    }
  }
  return "idle";
}

function readNodeKind(value: unknown): UiNode["kind"] {
  if (value === "lead" || value === "native" || value === "external") return value;
  return "external";
}

function readTaskStatus(value: unknown): UiTask["status"] {
  if (
    value === "pending" ||
    value === "in_progress" ||
    value === "completed" ||
    value === "blocked" ||
    value === "interrupted"
  ) {
    return value;
  }
  return "pending";
}

function readCacheUsage(usage: Record<string, unknown>) {
  const read = Math.max(0, Math.round(readNumber(usage.cache_read_tokens, 0)));
  const write = Math.max(0, Math.round(readNumber(usage.cache_write_tokens, 0)));
  return {
    ...(read ? { cache_read_tokens: read } : {}),
    ...(write ? { cache_write_tokens: write } : {}),
  };
}

function readUsage(value: unknown): UiNode["usage"] | null {
  const usage = readRecord(value);
  if (!usage) return null;
  return {
    ...readCacheUsage(usage),
    input_tokens: Math.max(0, Math.round(readNumber(usage.input_tokens, 0))),
    output_tokens: Math.max(0, Math.round(readNumber(usage.output_tokens, 0))),
  };
}

export function backendMessage(value: unknown, fallback = ""): string {
  const payload = readRecord(value);
  const legacy = typeof payload?.message === "string" && payload.message.length ? payload.message : fallback;
  return resolveBackendText(readRecord(payload?.details)?.message_i18n ?? payload?.message_i18n, legacy);
}

// Keep descriptors separate from legacy text: routing, inference and scope checks
// still use the exact legacy fields. Validate keys at the presentation boundary.
function descriptorField<K extends string>(record: Record<string, unknown>, key: K): Partial<Record<K, unknown>> {
  const descriptor = readRecord(record[key]);
  return descriptor && typeof descriptor.key === "string" ? { [key]: descriptor } as Record<K, unknown> : {};
}

function readLogs(value: unknown, max: number): UiLog[] {
  if (!Array.isArray(value)) return [];
  const logs: UiLog[] = [];
  for (const item of value) {
    if (logs.length >= max) break;
    const entry = readRecord(item);
    if (!entry) continue;
    const at = readTime(entry.at);
    if (at === "") continue;
    logs.push({
      at,
      state: readActivityState(entry.state),
      label: readString(entry.label),
      ...descriptorField(entry, "label_i18n"),
      tool: readString(entry.tool) || undefined,
      scope_conflict_task_ids: readStringList(entry.scope_conflict_task_ids, MAX_TASK_CHIPS),
    });
  }
  return logs;
}

function readNode(value: unknown): { node: UiNode; completeness: NodeCompleteness } | null {
  const node = readRecord(value);
  if (!node) return null;
  const id = readString(node.id);
  const label = readString(node.label);
  if (id === "" || label === "") return null;
  const cost = readOptionalCost(node.cost_usd);
  const exhausted = Array.isArray(node.budget_exhausted)
    ? node.budget_exhausted.filter((d): d is "turns" | "tokens" | "cost" => d === "turns" || d === "tokens" || d === "cost").slice(0, 3)
    : undefined;
  const costReason = node.budget_cost_reason;
  const effort = node.kind === "external" ? reasoningEffortOf(node.reasoning_effort) : undefined;
  const taskIds = readStringListWithEvidence(node.task_ids, MAX_TASKS);
  const parsed: UiNode = {
    id,
    label,
    kind: readNodeKind(node.kind),
    native_role: node.native_role === "worker" || node.native_role === "reviewer" ? node.native_role : undefined,
    state: readActivityState(node.state),
    avatar_key: readString(node.avatar_key),
    task_ids: taskIds.items,
    logs: readLogs(node.logs, MAX_LOGS),
    created_at: readTime(node.created_at) || undefined,
    updated_at: readTime(node.updated_at) || undefined,
    model_name: readString(node.model_name) || undefined,
    accent: readAvatarAccent(node.accent),
    model_alias: readString(node.model_alias) || undefined,
    protocol: readString(node.protocol) || undefined,
    usage: readUsage(node.usage) ?? undefined,
    ...(cost === undefined ? {} : { cost_usd: cost }),
    ...(node.cost_partial === true ? { cost_partial: true } : {}),
    block_reason: readString(node.block_reason) || undefined,
    ...descriptorField(node, "block_reason_i18n"),
    ...descriptorField(node, "reason_i18n"),
    ...(typeof node.subtitle === "string" ? { subtitle: readString(node.subtitle) } : {}),
    ...descriptorField(node, "subtitle_i18n"),
    read_only: readBool(node.read_only) || undefined,
    can_message: readBool(node.can_message),
    can_kill: readBool(node.can_kill),
    can_continue: readBool(node.can_continue) || undefined,
    ...(typeof node.turns_used === "number" && Number.isSafeInteger(node.turns_used) && node.turns_used >= 0
      ? { turns_used: node.turns_used } : {}),
    ...(typeof node.max_turns === "number" && Number.isSafeInteger(node.max_turns) && node.max_turns > 0
      ? { max_turns: node.max_turns } : {}),
    ...(node.kind === "external" ? {
      ...memberContinuationEvidenceOf(node),
      ...promptUsageBudgetOf({
        prompt_tokens_used: node.prompt_tokens_used, prompt_tokens_limit: node.prompt_tokens_limit,
        prompt_cost_used: node.prompt_cost_used, prompt_cost_limit: node.prompt_cost_limit,
      }),
      ...(node.can_continue_budget === true && node.runtime_live !== false ? { can_continue_budget: true } : {}),
      ...(effort === undefined ? {} : { reasoning_effort: effort }),
    } : {}),
    ...(node.kind === "external" && typeof node.runtime_live === "boolean" ? { runtime_live: node.runtime_live } : {}),
    ...(node.kind === "external" && node.runtime_live !== false && exhausted?.includes("cost")
      && (costReason === "unmeasurable" || costReason === "exhausted") ? { budget_cost_reason: costReason } : {}),
    continue_turn_increment: typeof node.continue_turn_increment === "number" && Number.isSafeInteger(node.continue_turn_increment)
      && node.continue_turn_increment > 0 && node.continue_turn_increment <= 1000 ? node.continue_turn_increment : undefined,
    budget_exhausted: exhausted,
    can_switch_model: readBool(node.can_switch_model) || undefined,
    can_resume: readBool(node.can_resume) || undefined,
    conversation_id: readString(node.conversation_id) || undefined,
  };
  return {
    node: parsed,
    completeness: {
      kind: node.kind === "lead" || node.kind === "native" || node.kind === "external",
      canMessage: typeof node.can_message === "boolean",
      taskIds: taskIds.complete,
    },
  };
}

function readArtifactPaths(value: unknown): string[] | undefined {
  const unique = new Set<string>();
  for (const path of readStringList(value, 8)) {
    if (!path || path !== path.trim() || path.length > 240 || /[\p{Cc}\u2028\u2029:]/u.test(path)) continue;
    if (path.split(/[\\/]/u).some(segment => !segment || segment === "." || segment === "..")) continue;
    unique.add(path);
  }
  return unique.size > 0 ? [...unique] : undefined;
}

type UiTaskRead = UiTask & { review_hint?: string };

function readReviewEligibility(value: unknown): "not_required" | "active" | "unknown" | "manual_required" | undefined {
  return value === "not_required" || value === "active" || value === "unknown" || value === "manual_required"
    ? value : undefined;
}

function readReviewSource(value: unknown): "ui" | "model" | "independent_reviewer" | "legacy_unknown" | undefined {
  return value === "ui" || value === "model" || value === "independent_reviewer" || value === "legacy_unknown"
    ? value : undefined;
}

function readTask(value: unknown): UiTaskRead | null {
  const task = readRecord(value);
  if (!task) return null;
  const id = readString(task.id);
  const subject = readString(task.subject);
  if (id === "" || subject === "") return null;
  return {
    id,
    subject,
    status: readTaskStatus(task.status),
    revision: Math.max(0, Math.round(readNumber(task.revision, 0))),
    owner: typeof task.owner === "string" && task.owner !== "" ? task.owner : null,
    ready: readBool(task.ready),
    blocked_by: readStringList(task.blocked_by, MAX_TASKS),
    write_scopes: readStringList(task.write_scopes, MAX_TASKS),
    blocked_by_total: Math.max(0, Math.round(readNumber(task.blocked_by_total, 0))) || undefined,
    write_scopes_total: Math.max(0, Math.round(readNumber(task.write_scopes_total, 0))) || undefined,
    has_overlap: readBool(task.has_overlap),
    has_scope_conflict: readBool(task.has_scope_conflict),
    artifact_paths: readArtifactPaths(task.artifact_paths),
    output: readString(task.output) || undefined,
    status_reason: readString(task.status_reason) || undefined,
    ...descriptorField(task, "status_reason_i18n"),
    verify_cmd: readString(task.verify_cmd) || undefined,
    verify_failures: Math.max(0, Math.round(readNumber(task.verify_failures, 0))) || undefined,
    review_model: readString(task.review_model) || undefined,
    ...(typeof task.accepted === "boolean" ? { accepted: task.accepted } : {}),
    review_output: readString(task.review_output) || undefined,
    verify_summary: readString(task.verify_summary) || undefined,
    review_history: Array.isArray(task.review_history) ? task.review_history.slice(-8).flatMap(value => {
      const entry = readRecord(value);
      if (!entry || !readString(entry.verdict)) return [];
      return [{ round: Math.max(0, Math.round(readNumber(entry.round, 0))), status: readString(entry.status),
        ...(typeof entry.text === "string" ? { text: entry.text } : {}),
        verdict: readString(entry.verdict), source: reviewHistorySourceOf(entry.source),
        model: readString(entry.model) || undefined, at: readTime(entry.at) }];
    }) : undefined,
    review_verdict: task.review_verdict === "approved" || task.review_verdict === "changes_requested" || task.review_verdict === "invalid"
      ? task.review_verdict : undefined,
    review_attempts: Math.max(0, Math.round(readNumber(task.review_attempts, 0))) || undefined,
    review_rework_count: Math.max(0, Math.round(readNumber(task.review_rework_count, 0))) || undefined,
    verify_attempts: Math.max(0, Math.round(readNumber(task.verify_attempts, 0))) || undefined,
    verify_total_failures: Math.max(0, Math.round(readNumber(task.verify_total_failures, 0))) || undefined,
    review_status: task.review_status === "pending" || task.review_status === "in_review" || task.review_status === "changes_requested" || task.review_status === "passed" || task.review_status === "caught_and_fixed"
      ? task.review_status
      : undefined,
    review_rounds: Math.max(0, Math.round(readNumber(task.review_rounds, 0))) || undefined,
    max_review_rounds: typeof task.max_review_rounds === "number" && Number.isFinite(task.max_review_rounds)
      ? Math.max(0, Math.round(task.max_review_rounds))
      : undefined,
    review_eligibility: readReviewEligibility(task.review_eligibility),
    review_source: readReviewSource(task.review_source),
    review_hint: readString(task.review_hint) || undefined,
  };
}

function readEdge(value: unknown): UiEdge | null {
  const edge = readRecord(value);
  if (!edge) return null;
  const id = readString(edge.id);
  const from = readString(edge.from);
  const to = readString(edge.to);
  if (id === "" || from === "" || to === "") return null;
  const kind = edge.kind === "message" ? "message" : edge.kind === "conflict" ? "conflict" : "team";
  return { id, from, to, kind, at: readTime(edge.at) || undefined };
}

function readPlan(value: unknown): UiSnapshot["plan"] | undefined {
  const plan = readRecord(value);
  if (!plan) return undefined;
  const status = plan.status === "approved" ? "approved" : plan.status === "rejected" ? "rejected" : "draft";
  const draftTasks = status === "draft" && Array.isArray(plan.draft_tasks)
    ? plan.draft_tasks.slice(0, MAX_TASKS).flatMap((value: unknown) => {
        const task = readRecord(value);
        const subject = readString(task?.subject);
        if (!subject) return [];
        const key = readString(task?.key);
        const reviewRounds = task?.max_review_rounds;
        return [{
          subject,
          ...(typeof task?.description === "string" ? { description: task.description } : {}),
          ...(key ? { key } : {}),
          ...(Array.isArray(task?.blocked_by) ? { blocked_by: readStringList(task.blocked_by, MAX_TASKS) } : {}),
          ...(Array.isArray(task?.write_scopes) ? { write_scopes: readStringList(task.write_scopes, MAX_TASKS) } : {}),
          ...(readString(task?.verify_cmd) ? { verify_cmd: readString(task?.verify_cmd) } : {}),
          ...(readString(task?.review_model) ? { review_model: readString(task?.review_model) } : {}),
          ...(typeof reviewRounds === "number" && Number.isFinite(reviewRounds)
            ? { max_review_rounds: Math.max(0, Math.round(reviewRounds)) }
            : {}),
        }];
      })
    : undefined;
  // A decided plan records its stamped channel; old rows without it are
  // historical, and independent-reviewer/unknown values are never echoed.
  const decisionSource = status === "draft" ? undefined : planDecisionSourceOf(plan.decision_source);
  return {
    status,
    revision: Math.max(0, Math.round(readNumber(plan.revision, 0))),
    task_count: Math.max(0, Math.round(readNumber(plan.task_count, 0))),
    ...(decisionSource === undefined ? {} : { decision_source: decisionSource }),
    ...(status === "draft" && typeof plan.description === "string" ? { description: plan.description } : {}),
    ...(readBool(plan.draft_truncated) ? { draft_truncated: true } : {}),
    ...(draftTasks !== undefined ? { draft_tasks: draftTasks } : {}),
  };
}

function readEvent(value: unknown): UiEvent | null {
  const event = readRecord(value);
  if (!event) return null;
  const id = readString(event.id);
  const at = readTime(event.at);
  const label = readString(event.label);
  if (id === "" || at === "" || label === "") return null;
  const { kind } = event;
  return {
    id,
    at,
    label,
    ...descriptorField(event, "label_i18n"),
    kind: kind === "claim" || kind === "complete" || kind === "tool" || kind === "message"
      || kind === "conflict" || kind === "plan" ? kind : undefined,
    member_id: readString(event.member_id) || undefined,
    task_id: readString(event.task_id) || undefined,
  };
}

function readEvents(value: unknown, max: number): UiEvent[] {
  if (!Array.isArray(value)) return [];
  const events: UiEvent[] = [];
  for (const item of value) {
    if (events.length >= max) break;
    const event = readEvent(item);
    if (event) events.push(event);
  }
  return events;
}

export function readNativeActivity(value: unknown): NativeActivityGroup[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const groups: NativeActivityGroup[] = [];
  for (const item of value.slice(0, 32)) {
    const rec = readRecord(item);
    if (!rec) continue;
    const member_id = readString(rec.member_id);
    if (!member_id) continue;
    const entries: NativeActivityEntry[] = [];
    if (Array.isArray(rec.entries)) {
      for (const raw of rec.entries.slice(-40)) {
        const entry = readRecord(raw);
        if (!entry) continue;
        const text = readString(entry.text);
        if (!text) continue;
        entries.push({
          kind: readString(entry.kind) || "note",
          text,
          tool: readString(entry.tool) || undefined,
          at: readTime(entry.at) || undefined,
        });
      }
    }
    groups.push({
      member_id,
      conversation_id: readString(rec.conversation_id),
      role: readString(rec.role) || "worker",
      available: rec.available === true,
      updated_at: readTime(rec.updated_at) || "",
      entries,
    });
  }
  return groups;
}

// Lookup indexes may trust the order and IDs of these lists. Leave other
// fields mutable for live UI updates, and keep the existing snapshot types.
function lockSnapshotIds<T extends { id: string }>(items: T[]): void {
  for (const item of items) {
    Object.defineProperty(item, "id", { value: item.id, writable: false, enumerable: true, configurable: false });
  }
  Object.freeze(items);
}

function readSnapshotPollMetadata(payload: Record<string, unknown>): { version?: string; nextRefreshMs?: number } {
  const { version, nextRefreshMs } = payload;
  if (typeof nextRefreshMs !== "number" || !Number.isSafeInteger(nextRefreshMs) || nextRefreshMs < 0 || nextRefreshMs > SNAPSHOT_IDLE_MAX_MS) return {};
  return { nextRefreshMs, ...(typeof version === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(version) ? { version } : {}) };
}

export function readSnapshotUnchanged(payload: Record<string, unknown>, since?: string): UiSnapshotUnchanged | undefined {
  const { version, nextRefreshMs } = readSnapshotPollMetadata(payload);
  if (payload.unchanged !== true || version === undefined || version !== since || nextRefreshMs === undefined) return undefined;
  return { unchanged: true, version, nextRefreshMs };
}

export function readSnapshot(value: unknown): UiSnapshotView | null {
  const payload = readRecord(value);
  if (!payload) return null;
  const boardId = readString(payload.board_id);
  const nodes: UiNode[] = [];
  const nodeCompleteness: Array<[UiNode, NodeCompleteness]> = [];
  const rawNodes = Array.isArray(payload.nodes) ? payload.nodes : [];
  for (const rawNode of rawNodes) {
    if (nodes.length >= MAX_NODES) break;
    const parsed = readNode(rawNode);
    if (!parsed) continue;
    nodes.push(parsed.node);
    nodeCompleteness.push([parsed.node, parsed.completeness]);
  }
  const edges: UiEdge[] = [];
  const rawEdges = Array.isArray(payload.edges) ? payload.edges : [];
  for (const rawEdge of rawEdges) {
    if (edges.length >= MAX_EDGES) break;
    const edge = readEdge(rawEdge);
    if (!edge) continue;
    if (!nodes.some((node) => node.id === edge.from) || !nodes.some((node) => node.id === edge.to)) continue;
    edges.push(edge);
  }
  const tasks: UiTask[] = [];
  const rawTasksArray = Array.isArray(payload.tasks) ? payload.tasks : null;
  const rawTasks = rawTasksArray ?? [];
  let tasksComplete = rawTasksArray !== null;
  for (const rawTask of rawTasks) {
    if (tasks.length >= MAX_TASKS) {
      tasksComplete = false;
      break;
    }
    const task = readTask(rawTask);
    if (!task) {
      tasksComplete = false;
      continue;
    }
    tasks.push(task);
  }
  const rawTaskCount = payload.task_count;
  const taskCountComplete = rawTasksArray !== null
    && typeof rawTaskCount === "number"
    && Number.isFinite(rawTaskCount)
    && rawTaskCount === rawTasksArray.length;
  const events = readEvents(payload.events, MAX_EVENTS);
  const updatedAt = readTime(payload.updatedAt) || readTime(payload.updated_at) || new Date().toISOString();
  if (boardId === "" && nodes.length === 0 && edges.length === 0 && tasks.length === 0) return null;
  const rawTotals = readRecord(payload.totals);
  const rawByModel = rawTotals && Array.isArray(rawTotals.by_model) ? rawTotals.by_model : [];
  const by_model = rawByModel.flatMap((entry: unknown) => {
    const rec = readRecord(entry);
    const alias = readString(rec?.alias) || readString(rec?.model);
    if (!rec || !alias) return [];
    const cost = readOptionalCost(rec.cost_usd);
    return [{
      alias,
      total_tokens: Math.max(0, Math.round(readNumber(rec.total_tokens, 0))),
      ...(cost === undefined ? {} : { cost_usd: cost }),
      ...(rec.cost_partial === true ? { cost_partial: true } : {}),
      share_pct: Math.max(0, Math.min(100, readNumber(rec.share_pct, 0))),
    }];
  });
  const totalCost = rawTotals ? readOptionalCost(rawTotals.cost_usd) : undefined;
  const totals = rawTotals ? {
    ...readCacheUsage(rawTotals),
    ...(typeof rawTotals.cache_hit_rate === "number" && Number.isFinite(rawTotals.cache_hit_rate)
      ? { cache_hit_rate: Math.max(0, Math.min(1, rawTotals.cache_hit_rate)) }
      : {}),
    total_tokens: Math.max(0, Math.round(readNumber(rawTotals.total_tokens, 0))),
    ...(totalCost === undefined ? {} : { cost_usd: totalCost }),
    ...(rawTotals.share_basis === "cost" || rawTotals.share_basis === "tokens" ? { share_basis: rawTotals.share_basis as "cost" | "tokens" } : {}),
    ...(rawTotals.cost_partial === true ? { cost_partial: true } : {}),
    ...(by_model.length > 0 ? { by_model } : {}),
    ...(typeof rawTotals.duration_ms === "number" && Number.isFinite(rawTotals.duration_ms) && rawTotals.duration_ms > 0
      ? { duration_ms: Math.round(rawTotals.duration_ms) }
      : {}),
    ...(typeof rawTotals.rework_count === "number" && Number.isFinite(rawTotals.rework_count) && rawTotals.rework_count > 0
      ? { rework_count: Math.round(rawTotals.rework_count) }
      : {}),
  } : undefined;
  const native_activity = readNativeActivity(payload.native_activity);
  const view: UiSnapshotView = {
    board_id: boardId,
    nodes,
    edges,
    tasks,
    task_count: Math.max(tasks.length, Math.round(readNumber(payload.task_count, tasks.length))),
    plan: readPlan(payload.plan),
    events,
    updatedAt,
    ...(totals ? { totals } : {}),
    ...(typeof payload.all_completed === "boolean" ? { all_completed: payload.all_completed } : {}),
    ...(typeof payload.interrupted_count === "number" ? { interrupted_count: Math.max(0, Math.round(payload.interrupted_count)) } : {}),
    ...(typeof payload.blocked_verify_count === "number" ? { blocked_verify_count: Math.max(0, Math.round(payload.blocked_verify_count)) } : {}),
    ...(typeof payload.blocked_budget_count === "number" ? { blocked_budget_count: Math.max(0, Math.round(payload.blocked_budget_count)) } : {}),
    ...readSnapshotPollMetadata(payload),
    ...(native_activity ? { native_activity } : {}),
    ...(payload.archived === true ? { archived: true } : {}),
    ...(payload.workspace_changed === true ? { workspace_changed: true } : {}),
    ...(typeof payload.runtime_connected === "boolean" ? { runtime_connected: payload.runtime_connected } : {}),
    ...(typeof payload.continue_turn_increment === "number" && payload.continue_turn_increment > 0
      ? { continue_turn_increment: Math.round(payload.continue_turn_increment) }
      : {}),
  };
  lockSnapshotIds(nodes);
  lockSnapshotIds(tasks);
  registerSnapshotCompleteness(view, { tasks: tasksComplete, taskCount: taskCountComplete }, nodeCompleteness);
  return view;
}

export function parseJsonText(text: string): unknown {
  if (text === "") return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

export function readContentText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    const block = readRecord(item);
    if (!block || block.type !== "text") continue;
    const text = readString(block.text);
    if (text !== "") parts.push(text);
  }
  return parts.join("");
}

export function readToken(value: unknown): string | null {
  if (typeof value !== "string" || value.length !== 43) return null;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const ok =
      (code >= 48 && code <= 57) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      code === 95 ||
      code === 45;
    if (!ok) return null;
  }
  return value;
}

export function readOpenResult(value: unknown): UiOpenResult | null {
  const payload = readRecord(value);
  if (!payload) return null;
  const boardId = readString(payload.board_id);
  const needsSelection = readBool(payload.needs_selection);
  const message = readString(payload.message);
  if (boardId === "" && !needsSelection && message === "") return null;
  return {
    board_id: boardId || undefined,
    needs_selection: needsSelection || undefined,
    message: message || undefined,
  };
}

export function payloadOf(result: unknown): Record<string, unknown> | null {
  const record = readRecord(result);
  return readRecord(record?.structuredContent) ?? readRecord(parseJsonText(readContentText(record?.content)));
}
