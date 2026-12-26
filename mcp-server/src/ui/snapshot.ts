/**
 * Bounded, redacted snapshot builder for the MCP Apps task board.
 *
 * The snapshot merges the authoritative task board (tasks and plan summary) with
 * the best-effort activity stream written by hooks/external runtime members.
 * It never reads avatars, never starts or controls a member, and never fails
 * because activity data is missing or malformed: the board is the fallback.
 */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import {
  NATIVE_BINDINGS_FILE_NAME,
  readBoardActivity,
  type ActivityMember as StoredActivityMember,
  type ActivityReadObservation,
} from "../activity.js";
import { MAX_MODEL_ALIAS_LENGTH, loadModelRegistry } from "../external/config.js";
import { conservativeRedact, type Redactor, type RedactionRuleObserver } from "../external/redaction-shapes.js";
import { activeReviewTaskIds } from "../review-execution.js";
import { createWebRedactor } from "../external/web-config.js";
import { accentForKey } from "./avatars.js";
import { uiI18n, type UiI18nDescriptor } from "./display-helpers.js";
import type { TaskBoard } from "../task-board.js";
import { normalizeArtifactPaths } from "../task-view.js";
import { isDecisionSource, isTaskId, TeamError } from "../types.js";
import type { PlanDecisionSource, TaskAction, TaskBoardSnapshot, TaskTransition } from "../types.js";
import {
  ACTIVITY_STATES,
  type ActivityState,
  type UiEdge,
  type UiEvent,
  type UiLog,
  type UiModelCostShare,
  type UiNode,
  type UiPlanDetailPage,
  type UiSnapshot,
  type UiTask,
  type UiUsage,
} from "./contract.js";

export { conservativeRedact };

type PlanStatus = "draft" | "approved" | "rejected";

const MAX_TASKS = 256;
const MAX_NODES = 128;
const MAX_LOGS_PER_NODE = 10;
const MAX_ACTIVITY_MEMBERS = 128;
const MAX_SNAPSHOT_BYTES = 600 * 1024;
const MAX_PLAN_DETAIL_BYTES = 256 * 1024;
const MAX_PLAN_DETAIL_ROWS = 32;

const MAX_TASK_ID_CHARS = 64;
const MAX_SUBJECT_CHARS = 200;
const MAX_SUBJECT_BYTES = 512;
const MAX_OWNER_CHARS = 128;
const MAX_OWNER_BYTES = 256;
const MAX_OUTPUT_CHARS = 480;
const MAX_OUTPUT_BYTES = 1536;
const MAX_LOG_CHARS = 160;
const MAX_LOG_BYTES = 384;
const MAX_SCOPE_CHARS = 128;
const MAX_SCOPE_BYTES = 256;
const MAX_VERIFY_CMD_CHARS = 240;
const MAX_VERIFY_CMD_BYTES = 512;
const MAX_STATUS_REASON_CHARS = 96;
const MAX_STATUS_REASON_BYTES = 192;
const MAX_SCOPES_PER_TASK = MAX_TASKS;
const MAX_BLOCKED_DEPS = MAX_TASKS;
/** Draft preview keys stay short so an approver can read a dependency by name. */
const MAX_DRAFT_KEY_CHARS = 96;
const MAX_DRAFT_KEY_BYTES = 192;
const MAX_NODE_ID_CHARS = 128;
const MAX_NODE_ID_BYTES = 256;
const MAX_LABEL_CHARS = 80;
const MAX_LABEL_BYTES = 192;
const MAX_MODEL_CHARS = 64;
const MAX_MODEL_BYTES = 192;
const MAX_PROTOCOL_CHARS = 64;
const MAX_PROTOCOL_BYTES = 128;
const MAX_MESSAGES = 256;
const MAX_EVENTS = 80;
const MAX_EVENT_LABEL_CHARS = 96;
const MAX_EVENT_LABEL_BYTES = 192;
const MAX_BINDINGS_BYTES = 256 * 1024;
const MAX_BINDING_ENTRIES = 256;

const MESSAGE_WINDOW_MS = 5000;
const RECENT_COMPLETION_MS = 4000;
const FUTURE_TOLERANCE_MS = 1000;
const EPOCH_ISO = "1970-01-01T00:00:00.000Z";

/** Antigravity conversation ids are UUIDs; nothing else may become a deep link. */
const CONVERSATION_ID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/u;
/** The runtime suspends a member over budget with this machine-readable reason. */
const BUDGET_REASON_PATTERN = /budget_limit_reached/iu;
const BINDINGS_FILE_FLAGS =
  constants.O_RDONLY
  | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);

const EXTERNAL_PROTOCOLS = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
  "codex-cli",
];

interface PlanSummary {
  status: PlanStatus;
  revision: number;
  task_count: number;
  updatedAt: string | null;
  /** Recorded Lead and moment of an approved, rejected or replaced plan decision. */
  decision: "approve" | "reject" | null;
  decisionSource: PlanDecisionSource | null;
  decidedBy: string | null;
  decidedAt: string | null;
}

interface NormalizedTask {
  id: string;
  sortNumber: number;
  revision: number;
  subject: string;
  status: "pending" | "in_progress" | "completed" | "blocked" | "interrupted";
  owner: string | null;
  ready: boolean;
  readyAvailable: boolean;
  blockedBy: string[];
  writeScopes: string[];
  blockedByTotal: number;
  writeScopesTotal: number;
  artifactPaths: string[];
  scopeKeys: string[];
  output: string | null;
  updatedAt: string | null;
  hasOverlap: boolean;
  overlapTaskIds: ReadonlySet<string> | null;
  statusReason: string | null;
  verifyCmd: string | null;
  verifyFailures: number | null;
  reviewModel: string | null;
  reviewStatus: UiTask["review_status"] | null;
  reviewOutput: string | null;
  verifySummary: string | null;
  reviewHistory: NonNullable<UiTask["review_history"]>;
  evidence: Pick<UiTask, "accepted" | "review_eligibility" | "review_source" | "review_verdict" | "review_attempts" | "review_rework_count" | "verify_attempts" | "verify_total_failures">;
  reviewRounds: number | null;
  maxReviewRounds: number | null;
}

interface BoardData {
  boardId: string;
  taskCount: number;
  tasks: NormalizedTask[];
  plan: PlanSummary | null;
  updatedAt: string | null;
  /** Raw board snapshot handed back by readSnapshot; the pages fallback has none. */
  raw: TaskBoardSnapshot | null;
}

interface ActivityMember {
  rawId: string;
  kind: "lead" | "native" | "external";
  nativeRole?: UiNode["native_role"];
  label: string;
  activityState: ActivityState | null;
  createdAt: string | null;
  updatedAt: string | null;
  /** Native model id reported by the hook; drives the avatar for lead/native. */
  modelName: string | null;
  modelAlias: string | null;
  protocol: string | null;
  usage: UiUsage | null;
  usageByModel?: StoredActivityMember["usage_by_model"];
  /** Provider-reported cost, when available. */
  costUsd: number | null;
  logs: UiLog[];
}

interface ActivityMessage {
  from: string;
  to: string;
  at: string;
}

interface ActivityData {
  members: ActivityMember[];
  messages: ActivityMessage[];
  updatedAt: string | null;
}

interface NodeSeed {
  id: string;
  kind: "lead" | "native" | "external";
  nativeRole?: UiNode["native_role"];
  label: string;
  hasActivity: boolean;
  activityState: ActivityState | null;
  createdAt: string | null;
  updatedAt: string | null;
  modelName: string | null;
  modelAlias: string | null;
  protocol: string | null;
  usage: UiUsage | null;
  usageByModel?: StoredActivityMember["usage_by_model"];
  costUsd: number | null;
  /** Trusted member id from the activity record; used to resolve a binding. */
  rawId: string | null;
  tasks: NormalizedTask[];
  logs: UiLog[];
}

interface TaskPair {
  left: NormalizedTask;
  right: NormalizedTask;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegativeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? Math.min(value, Number.MAX_SAFE_INTEGER)
    : null;
}

function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Collapses control characters and whitespace, then truncates by characters
 * and by UTF-8 bytes so a multi-byte preview cannot blow the snapshot budget.
 */
/** Returns the original text when it already fits, so unchanged values stay identical. */
function clipIfNeeded(value: string, maxChars: number, maxBytes: number): string {
  if (value.length <= maxChars && Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  return clipText(value, maxChars, maxBytes);
}

function collapseText(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f]+/gu, " ")
    .replace(/[ \t\u00a0]+/gu, " ")
    .trim();
}

function clipText(value: string, maxChars: number, maxBytes: number): string {
  return clipBySize(collapseText(value), maxChars, maxBytes);
}

/** Bound by Unicode code points and UTF-8 bytes; only slice at code point boundaries. */
export function clipBySize(value: string, maxChars: number, maxBytes: number): string {
  // A UTF-16 code unit costs at most three UTF-8 bytes (surrogate pairs cost four together).
  if (value.length <= maxChars && value.length * 3 <= maxBytes) return value;
  const marker = "...".slice(0, Math.max(0, maxBytes));
  const prefixBytes = maxBytes - marker.length;
  let offset = 0;
  let chars = 0;
  let bytes = 0;
  let prefixEnd = 0;
  while (offset < value.length) {
    const code = value.codePointAt(offset)!;
    const size = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
    if (chars >= maxChars || bytes + size > maxBytes) return value.slice(0, prefixEnd) + marker;
    offset += size === 4 ? 2 : 1;
    chars += 1;
    bytes += size;
    if (bytes <= prefixBytes) prefixEnd = offset;
  }
  return value;
}

function tryRedact(value: string, redact: Redactor): string | undefined {
  try {
    const safe: unknown = redact(value);
    if (typeof safe === "string") return safe;
  } catch { /* The configured redactor is best effort. */ }
  return undefined;
}

function safeRedact(value: string, redact: Redactor): string {
  return tryRedact(value, redact) ?? conservativeRedact(value);
}

/** Preserve Markdown line breaks, tabs and indentation. Redact before taking a prefix. */
function markdownText(value: string, redact: Redactor): string {
  return safeRedact(value, redact).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, " ");
}

function markdownPreview(value: string, redact: Redactor): string {
  return clipBySize(markdownText(value, redact), MAX_OUTPUT_CHARS, MAX_OUTPUT_BYTES);
}

/**
 * The model/Web shapes aren't supersets: e.g. word boundaries on sk-/Bearer,
 * no Google/GitHub patterns, and different assignment separators, thresholds
 * and value alphabets. Keep the ordered conservative rules for candidates.
 */
function resolveRedactor(workspaceRoot: string, env: NodeJS.ProcessEnv | undefined, observeRules?: RedactionRuleObserver): Redactor {
  let model: Redactor | undefined;
  try {
    const { redact } = loadModelRegistry(workspaceRoot, { env: env ?? process.env, observeRules });
    if (typeof redact === "function") model = redact;
  } catch { observeRules?.(""); /* Model configuration is optional. */ }
  // Web replaces its literals, calls this continuation, then checks for
  // remaining model settings secrets (including encoded copies). Preserve
  // that order so the registry can remove literal keys without losing context.
  const modelSafe: Redactor = model === undefined ? (value) => value : (value) => tryRedact(value, model) ?? value;
  let web: Redactor | undefined;
  try { web = createWebRedactor({ workspaceRoot, env }, modelSafe, observeRules); }
  catch { observeRules?.(""); /* Web configuration is optional. */ }
  if (web === undefined && model === undefined) return conservativeRedact;
  return (text) => conservativeRedact((web === undefined ? undefined : tryRedact(text, web)) ?? modelSafe(text));
}

function redactText(
  value: string,
  redact: Redactor,
  maxChars: number,
  maxBytes: number,
): string {
  const collapsed = collapseText(safeRedact(value, redact));
  return clipBySize(collapsed || collapseText(conservativeRedact(value)), maxChars, maxBytes);
}

/**
 * Redacts and bounds a single preview field while reporting whether the budget
 * cut anything, so the draft preview can admit that it is incomplete.
 */
function boundedPreviewText(
  value: unknown,
  redact: Redactor,
  maxChars: number,
  maxBytes: number,
): { text: string; omitted: boolean } {
  if (typeof value !== "string") return { text: "", omitted: true };
  const collapsed = collapseText(safeRedact(value, redact)) || collapseText(conservativeRedact(value));
  const text = clipBySize(collapsed, maxChars, maxBytes);
  return { text, omitted: text !== collapsed };
}

function isoOrNull(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 64) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

// Normalized four-digit UTC years sort lexically. Wider ISO years carry a
// leading sign, so compare those numerically to preserve the same ordering.
function compareIso(left: string, right: string): number {
  return left.length === 24 && right.length === 24
    ? compareText(left, right)
    : Date.parse(left) - Date.parse(right);
}

/** Picks the newest normalized ISO timestamp; ties keep the first value. */
function latestIso(left: string | null, right: string | null): string | null {
  if (left === null) return right;
  return right !== null && compareIso(left, right) < 0 ? right : left;
}

function isRecentTimestamp(timestamp: string | null, now: number, windowMs: number): boolean {
  if (timestamp === null) return false;
  const time = Date.parse(timestamp);
  if (!Number.isFinite(time)) return false;
  const difference = now - time;
  return difference >= -FUTURE_TOLERANCE_MS && difference <= windowMs;
}

function activityStateOf(value: unknown): ActivityState | null {
  return typeof value === "string" && (ACTIVITY_STATES as readonly string[]).includes(value)
    ? (value as ActivityState)
    : null;
}

function planStatusOf(value: unknown): PlanStatus | null {
  return value === "draft" || value === "approved" || value === "rejected" ? value : null;
}

function validTaskId(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_TASK_ID_CHARS) {
    return null;
  }
  return /^task-[0-9]+$/u.test(value) ? value : null;
}

function taskNumber(id: string): number {
  // normalizeTask already checked the full task ID syntax.
  const number = Number(id.slice(5));
  return Number.isSafeInteger(number) ? number : Number.MAX_SAFE_INTEGER;
}

function normalizeTaskIdArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const output: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (output.length >= MAX_BLOCKED_DEPS) break;
    const id = validTaskId(item);
    if (id === null || seen.has(id)) continue;
    seen.add(id);
    output.push(id);
  }
  return output;
}

function scopeKey(scope: string): string {
  return scope
    .replace(/\\/gu, "/")
    .replace(/^\.\//u, "")
    .replace(/\/+$/u, "")
    .trim()
    .toLowerCase();
}

function scopesOverlap(left: string, right: string): boolean {
  if (left.length === 0 || right.length === 0) return false;
  return left === right || left.startsWith(right + "/") || right.startsWith(left + "/");
}

function normalizeTask(value: unknown): NormalizedTask | null {
  if (!isRecord(value)) return null;
  const id = validTaskId(value.id);
  if (id === null) return null;
  const revision = positiveInteger(value.revision);
  if (revision === null) return null;
  const status = value.status;
  if (
    status !== "pending" &&
    status !== "in_progress" &&
    status !== "completed" &&
    status !== "blocked" &&
    status !== "interrupted"
  ) {
    return null;
  }
  if (typeof value.subject !== "string" || value.subject.trim().length === 0) return null;
  // Keep raw text inside the projection until the redactor has seen the entire
  // value. Truncating here could leave a recognizable prefix of a secret.
  const subject = value.subject;
  const owner =
    typeof value.owner === "string" && value.owner.trim().length > 0
      ? value.owner
      : null;
  const writeScopes: string[] = [];
  const scopeKeys: string[] = [];
  if (Array.isArray(value.write_scopes)) {
    const seen = new Set<string>();
    for (const item of value.write_scopes) {
      if (writeScopes.length >= MAX_SCOPES_PER_TASK) break;
      if (typeof item !== "string") continue;
      const key = scopeKey(item);
      if (key.length === 0 || seen.has(item)) continue;
      seen.add(item);
      writeScopes.push(item);
      scopeKeys.push(key);
    }
  }
  let artifactPaths: string[] = [];
  if (value.artifact_paths !== undefined) {
    // Legacy list adapters can return unvalidated data. Never surface an unsafe path.
    try { artifactPaths = normalizeArtifactPaths(value.artifact_paths); } catch { /* omit */ }
  }
  // The board's readSnapshot already computed these; only fall back to local
  // derivation when a legacy task view omits them.
  const overlapTaskIds = Array.isArray(value.write_scope_overlaps)
    ? new Set(value.write_scope_overlaps.map((warning: unknown) =>
      isRecord(warning) ? validTaskId(warning.taskId) : null,
    ).filter((id): id is string => id !== null))
    : null;
  // v0.6.2 may have persisted a completion before the independent verdict.
  const needsReview = Boolean(value.review_model) && value.max_review_rounds !== 0;
  const accepted = typeof value.accepted === "boolean" ? value.accepted
    : !needsReview || value.review_status === "passed" || value.review_status === "caught_and_fixed";
  const held = status === "completed" && !accepted;
  const evidence: NormalizedTask["evidence"] = {};
  if (needsReview || typeof value.accepted === "boolean") evidence.accepted = status === "completed" && accepted;
  evidence.review_eligibility = value.review_eligibility === "manual_required" || value.review_eligibility === "unknown"
    ? value.review_eligibility : held ? "unknown" : "not_required";
  if (value.review_verdict === "approved" || value.review_verdict === "invalid" || value.review_verdict === "changes_requested") {
    evidence.review_verdict = value.review_verdict;
    evidence.review_source = isDecisionSource(value.review_source) && value.review_source !== "automatic_policy"
      ? value.review_source : "legacy_unknown";
  }
  for (const key of ["review_attempts", "review_rework_count", "verify_attempts", "verify_total_failures"] as const) {
    const n = nonNegativeInteger(value[key]);
    if (n !== null) evidence[key] = n;
  }
  return {
    id,
    sortNumber: taskNumber(id),
    revision,
    subject,
    status: held ? "blocked" : status,
    evidence,
    reviewOutput: typeof value.review_output === "string" ? value.review_output : null,
    verifySummary: typeof value.verify_summary === "string" ? value.verify_summary : null,
    reviewHistory: Array.isArray(value.review_history) ? value.review_history.slice(-8).flatMap(item => {
      if (!isRecord(item) || typeof item.status !== "string" || typeof item.verdict !== "string") return [];
      const source = isDecisionSource(item.source) && item.source !== "automatic_policy" ? item.source : "legacy_unknown";
      return [{ round: nonNegativeInteger(item.round) ?? 0, status: item.status, verdict: item.verdict,
        source, ...(typeof item.model === "string" ? { model: item.model } : {}), at: isoOrNull(item.at) ?? "" }];
    }) : [],
    owner,
    ready: typeof value.ready === "boolean" ? value.ready : false,
    readyAvailable: typeof value.ready === "boolean",
    blockedBy: normalizeTaskIdArray(value.blocked_by),
    writeScopes,
    blockedByTotal: Array.isArray(value.blocked_by) ? value.blocked_by.length : 0,
    writeScopesTotal: Array.isArray(value.write_scopes) ? value.write_scopes.length : 0,
    artifactPaths,
    scopeKeys,
    // Keep MCP output backwards compatible; the drawer has a separate verification section.
    output: typeof value.author_output === "string" ? value.author_output
      : typeof value.output === "string" && value.output.trim() && value.output !== value.verify_summary ? value.output : null,
    updatedAt: isoOrNull(value.updated_at),
    hasOverlap: overlapTaskIds !== null && overlapTaskIds.size > 0,
    overlapTaskIds,
    statusReason: held ? "review_pending" :
      typeof value.status_reason === "string" && value.status_reason.trim().length > 0
        ? value.status_reason
        : null,
    verifyCmd:
      typeof value.verify_cmd === "string" && value.verify_cmd.trim().length > 0
        ? value.verify_cmd
        : null,
    verifyFailures: nonNegativeInteger(value.verify_failures),
    reviewModel:
      typeof value.review_model === "string" && value.review_model.trim().length > 0
        ? value.review_model
        : null,
    reviewStatus:
      value.review_status === "pending" ||
      value.review_status === "in_review" ||
      value.review_status === "changes_requested" ||
      value.review_status === "passed" ||
      value.review_status === "caught_and_fixed"
        ? value.review_status
        : null,
    reviewRounds: nonNegativeInteger(value.review_rounds),
    maxReviewRounds: nonNegativeInteger(value.max_review_rounds),
  };
}

function normalizePlan(value: unknown): PlanSummary | null {
  if (!isRecord(value)) return null;
  const status = planStatusOf(value.status);
  const revision = positiveInteger(value.revision);
  if (status === null || revision === null) return null;
  const tasks = Array.isArray(value.tasks) ? value.tasks : [];
  const decision = value.decision === "approve" || value.decision === "reject" ? value.decision : null;
  const decidedBy =
    typeof value.decided_by === "string" && value.decided_by.trim().length > 0
      ? value.decided_by
      : null;
  return {
    status,
    revision,
    task_count: Math.min(tasks.length, 10000),
    updatedAt: isoOrNull(value.updated_at),
    decision,
    decisionSource: decision === null ? null : (isDecisionSource(value.decision_source) && value.decision_source !== "independent_reviewer"
      ? value.decision_source : "legacy_unknown"),
    decidedBy,
    decidedAt: isoOrNull(value.decided_at),
  };
}

function normalizeBoardSnapshot(value: unknown, board: TaskBoard): BoardData | null {
  if (!isRecord(value) || !Array.isArray(value.tasks)) return null;
  const tasks = new Map<string, NormalizedTask>();
  for (const item of value.tasks) {
    if (tasks.size >= MAX_TASKS) break;
    const task = normalizeTask(item);
    if (task !== null) tasks.set(task.id, task);
  }
  const plan = normalizePlan(value.plan);
  const updatedAt = isoOrNull(value.updated_at) ?? plan?.updatedAt ?? null;
  return {
    boardId:
      typeof value.board_id === "string" && value.board_id.length > 0
        ? value.board_id.slice(0, 128)
        : board.boardId,
    tasks: [...tasks.values()].sort(compareNormalizedTasks),
    taskCount: value.tasks.length,
    plan,
    updatedAt,
    raw: value as unknown as TaskBoardSnapshot,
  };
}

function compareNormalizedTasks(left: NormalizedTask, right: NormalizedTask): number {
  return left.sortNumber - right.sortNumber || compareText(left.id, right.id);
}

async function readBoardPages(board: TaskBoard): Promise<BoardData> {
  const tasks = new Map<string, NormalizedTask>();
  let taskCount = 0;
  let cursor: number | undefined;
  for (let page = 0; page < 8; page += 1) {
    const input = cursor === undefined ? { limit: 100 } : { limit: 100, cursor };
    const result = await board.listTasks(input);
    taskCount = Math.max(taskCount, result.total ?? 0);
    for (const item of result.tasks) {
      if (tasks.size >= MAX_TASKS) break;
      const task = normalizeTask(item);
      if (task !== null) tasks.set(task.id, task);
    }
    if (tasks.size >= MAX_TASKS) break;
    const next = result.next_cursor;
    if (
      typeof next !== "number"
      || !Number.isInteger(next)
      || next < 0
      || next <= (cursor ?? 0)
    ) {
      break;
    }
    cursor = next;
  }
  return {
    boardId: board.boardId,
    tasks: [...tasks.values()].sort(compareNormalizedTasks),
    taskCount: Math.max(taskCount, tasks.size),
    plan: null,
    updatedAt: null,
    raw: null,
  };
}

async function readBoardData(board: TaskBoard): Promise<BoardData> {
  const readable = board as unknown as { readSnapshot?: () => Promise<unknown> };
  if (typeof readable.readSnapshot === "function") {
    try {
      const snapshot = await readable.readSnapshot();
      const normalized = normalizeBoardSnapshot(snapshot, board);
      if (normalized !== null) return normalized;
    } catch (error) {
      // Keep the fallback for unsupported snapshots, not for journal failures
      // that a read-only page could otherwise turn into a successful empty board.
      if (error instanceof TeamError && (
        error.code === "TEAM_TASK_PERSISTENCE_UNCONFIRMED"
        || error.code === "TEAM_STATE_CORRUPT"
        || (error.code === "TEAM_INVALID_ARGUMENT" && error.details.field === "state_dir")
      )) {
        throw error;
      }
    }
  }
  return readBoardPages(board);
}

function safeToolName(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 64) return null;
  return /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/u.test(value) ? value : null;
}

function compareLogs(left: UiLog, right: UiLog): number {
  return compareIso(left.at, right.at);
}

function normalizeLogs(
  value: unknown,
  fallbackState: ActivityState | null,
  fallbackAt: string | null,
  redact: Redactor,
): UiLog[] {
  const logs: UiLog[] = [];
  if (!Array.isArray(value)) return logs;
  for (const item of value.slice(0, 64)) {
    if (!isRecord(item)) continue;
    const rawLabel =
      typeof item.label === "string"
        ? item.label
        : typeof item.message === "string"
          ? item.message
          : typeof item.summary === "string"
            ? item.summary
            : typeof item.text === "string"
              ? item.text
              : null;
    if (rawLabel === null) continue;
    const label = redactText(rawLabel, redact, MAX_LOG_CHARS, MAX_LOG_BYTES);
    if (label.length === 0) continue;
    const state = activityStateOf(item.state) ?? fallbackState ?? "idle";
    const at =
      isoOrNull(item.at)
      ?? isoOrNull(item.time)
      ?? isoOrNull(item.updated_at)
      ?? fallbackAt
      ?? EPOCH_ISO;
    const log: UiLog = { at, state, label };
    const tool = safeToolName(item.tool);
    if (tool !== null) log.tool = tool;
    if (Array.isArray(item.scope_conflict_task_ids)) {
      const ids = item.scope_conflict_task_ids.slice(0, 32).filter((id): id is string => typeof id === "string" && isTaskId(id));
      if (ids.length > 0) log.scope_conflict_task_ids = ids;
    }
    logs.push(log);
  }
  logs.sort(compareLogs);
  return logs.length > MAX_LOGS_PER_NODE ? logs.slice(logs.length - MAX_LOGS_PER_NODE) : logs;
}

/**
 * Native members keep the human identity persisted by the trusted bind/activity
 * entries; a missing label falls back to the bound member id, never to a
 * constant that hides who is acting. Both candidates are already redacted and
 * bounded by the caller.
 */
function nativeMemberLabel(storedLabel: string, memberIdLabel: string): string {
  if (storedLabel.length > 0) return storedLabel;
  return memberIdLabel.length > 0 ? memberIdLabel : "Native agent";
}

function normalizeActivityMember(
  value: StoredActivityMember,
  documentUpdatedAt: string | null,
  redact: Redactor,
): ActivityMember | null {
  const rawIdValue =
    typeof value.member_id === "string" && value.member_id.trim().length > 0
      ? value.member_id
      : null;
  if (rawIdValue === null) return null;
  const rawId = clipText(rawIdValue, MAX_NODE_ID_CHARS, MAX_NODE_ID_BYTES);
  if (rawId.length === 0) return null;

  const kind: "lead" | "native" | "external" =
    value.kind === "lead" || value.kind === "native" || value.kind === "external"
      ? value.kind
      : "external";
  const activityState = activityStateOf(value.state);
  const updatedAt =
    isoOrNull(value.updated_at) ?? isoOrNull(value.state_at) ?? documentUpdatedAt;
  // Keep the full text until projection can redact before applying display limits.
  const modelAlias =
    typeof value.model_alias === "string" && value.model_alias.length > 0
      ? value.model_alias
      : null;
  const modelName =
    typeof value.model_name === "string" && value.model_name.length > 0
      ? value.model_name
      : null;
  const protocol =
    typeof value.protocol === "string"
    && (EXTERNAL_PROTOCOLS as readonly string[]).includes(value.protocol)
      ? value.protocol
      : null;

  const strippedId = rawId.replace(/^(ext|native):/iu, "");
  const storedLabel =
    typeof value.label === "string"
      ? redactText(value.label, redact, MAX_LABEL_CHARS, MAX_LABEL_BYTES)
      : "";
  const memberIdLabel = redactText(strippedId, redact, MAX_LABEL_CHARS, MAX_LABEL_BYTES);
  const label =
    kind === "lead"
      ? "Team Lead"
      : kind === "native"
        ? nativeMemberLabel(storedLabel, memberIdLabel)
        : modelAlias !== null
          ? modelAlias
          : memberIdLabel.length > 0
            ? memberIdLabel
            : "External member";

  const explicitCostUsd =
    typeof value.cost_usd === "number" && Number.isFinite(value.cost_usd) && value.cost_usd >= 0
      ? value.cost_usd
      : null;
  return {
    rawId,
    kind,
    nativeRole: kind === "native" && (value.role === "worker" || value.role === "reviewer") ? value.role : undefined,
    label,
    activityState,
    createdAt: isoOrNull(value.created_at),
    updatedAt,
    modelName: kind === "external" ? null : modelName,
    modelAlias,
    protocol,
    // readBoardActivity already normalizes every token counter.
    usage: value.usage ?? null,
    usageByModel: value.usage_by_model,
    costUsd: explicitCostUsd,
    logs: normalizeLogs(value.logs, activityState, updatedAt, redact),
  };
}

function messageEndpoint(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const clipped = clipText(value, MAX_OWNER_CHARS, MAX_OWNER_BYTES);
  return clipped.length > 0 ? clipped : null;
}

function normalizeMessages(value: unknown): ActivityMessage[] {
  const messages: ActivityMessage[] = [];
  if (!Array.isArray(value)) return messages;
  for (const item of value.slice(0, MAX_MESSAGES)) {
    if (!isRecord(item)) continue;
    const from = messageEndpoint(item.from ?? item.from_member_id);
    const to = messageEndpoint(item.to ?? item.to_member_id);
    const at = isoOrNull(item.at ?? item.time ?? item.timestamp);
    if (from === null || to === null || at === null) continue;
    messages.push({ from, to, at });
  }
  return messages;
}

function dedupeMessages(messages: readonly ActivityMessage[]): ActivityMessage[] {
  const unique = new Map<string, ActivityMessage>();
  for (const message of messages) {
    const key = message.from + "\u0000" + message.to + "\u0000" + message.at;
    if (unique.has(key) || unique.size >= MAX_MESSAGES) continue;
    unique.set(key, message);
  }
  return [...unique.values()];
}

async function readActivity(board: TaskBoard, redact: Redactor, observe?: ActivityReadObservation): Promise<ActivityData | null> {
  const document = await readBoardActivity(
    board.workspaceRoot,
    board.stateDir,
    board.boardId,
    redact,
    observe,
  );
  if (document === null) return null;
  const documentUpdatedAt = isoOrNull(document.updated_at);
  const members: ActivityMember[] = [];
  for (const item of document.members) {
    if (members.length >= MAX_ACTIVITY_MEMBERS) break;
    const member = normalizeActivityMember(item, documentUpdatedAt, redact);
    if (member !== null) members.push(member);
  }
  return {
    members,
    messages: dedupeMessages(normalizeMessages(document.messages)),
    updatedAt: documentUpdatedAt,
  };
}

/**
 * Maps each native member of this board to the Antigravity conversation it is
 * bound to, for a safe deep link. Only a UUID is accepted, the binding must name
 * this board, and a Lead binding is deliberately skipped: the Lead conversation
 * is private routing metadata that must never be projected into a snapshot.
 *
 * The file is optional state: a missing, unsafe or malformed index simply means
 * no deep link, never a failed snapshot.
 */
async function readNativeConversationIds(board: TaskBoard, onVerified?: () => void): Promise<ReadonlyMap<string, string>> {
  const ids = new Map<string, string>();
  let opened = false;
  try {
    const file = join(board.stateDir, NATIVE_BINDINGS_FILE_NAME);
    const before = await lstat(file, { bigint: true });
    opened = true;
    if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1n
      || before.size > BigInt(MAX_BINDINGS_BYTES)) return ids;
    const handle = await open(file, BINDINGS_FILE_FLAGS);
    try {
      const stats = await handle.stat({ bigint: true });
      if (!stats.isFile() || stats.nlink !== 1n || stats.dev !== before.dev || stats.ino !== before.ino
        || stats.size > BigInt(MAX_BINDINGS_BYTES)) return ids;
      const buffer = Buffer.alloc(Number(stats.size));
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      const parsed: unknown = JSON.parse(buffer.toString("utf8"));
      if (!isRecord(parsed) || !Array.isArray(parsed.bindings)) return ids;
      if (onVerified && offset === buffer.length) {
        // Verify that the actual name still denotes this bounded private file.
        const stable = (entry: typeof stats) => entry.isFile() && entry.nlink === 1n
          && entry.dev === stats.dev && entry.ino === stats.ino && entry.size === stats.size
          && entry.mtimeNs === stats.mtimeNs && entry.ctimeNs === stats.ctimeNs;
        try {
          const [end, named] = await Promise.all([handle.stat({ bigint: true }), lstat(file, { bigint: true })]);
          if (stable(end) && stable(named)) onVerified();
        } catch { /* The snapshot can still show the same best-effort links as before. */ }
      }
      for (const item of parsed.bindings.slice(0, MAX_BINDING_ENTRIES)) {
        if (!isRecord(item)) continue;
        const conversation = item.conversation_id;
        const memberId = item.member_id;
        const boardId = item.board_id;
        if (typeof conversation !== "string" || !CONVERSATION_ID_PATTERN.test(conversation)) continue;
        if (typeof memberId !== "string" || memberId.length === 0 || memberId.length > MAX_NODE_ID_CHARS) continue;
        if (typeof boardId !== "string" || boardId.toLowerCase() !== board.boardId.toLowerCase()) continue;
        if (item.role === "lead") continue;
        if (!ids.has(memberId)) ids.set(memberId, conversation);
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
  } catch (error) {
    if (!opened && (error as NodeJS.ErrnoException)?.code === "ENOENT") onVerified?.();
    // Deep links are optional; the board itself never depends on them.
  }
  return ids;
}

function createLeadSeed(): NodeSeed {
  return {
    id: "lead",
    kind: "lead",
    label: "Team Lead",
    hasActivity: false,
    activityState: null,
    createdAt: null,
    updatedAt: null,
    modelName: null,
    modelAlias: null,
    protocol: null,
    usage: null,
    costUsd: null,
    rawId: null,
    tasks: [],
    logs: [],
  };
}

function mergeActivity(seed: NodeSeed, member: ActivityMember): void {
  seed.hasActivity = true;
  seed.activityState = member.activityState;
  seed.createdAt = member.createdAt;
  seed.updatedAt = member.updatedAt;
  seed.modelName = member.modelName;
  seed.modelAlias = member.modelAlias;
  seed.protocol = member.protocol;
  seed.usage = member.usage;
  seed.usageByModel = member.usageByModel;
  seed.costUsd = member.costUsd;
  seed.logs = member.logs;
}

function aliasKey(value: string): string {
  return value.trim().toLowerCase();
}

function uniqueNodeId(base: string, used: Set<string>): string {
  const fallback = base.length > 0 ? base : "member";
  let candidate = fallback;
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = fallback + "#" + String(suffix);
    suffix += 1;
  }
  used.add(candidate);
  return candidate;
}

/** Preserve actionable IDs; a credential-shaped legacy owner gets a stable opaque ID. */
function nodeIdFor(rawId: string, used: Set<string>, redact: Redactor): string {
  const safe = redactText(rawId, redact, MAX_NODE_ID_CHARS, MAX_NODE_ID_BYTES);
  const id = safe === rawId ? safe : `member-${createHash("sha256").update(rawId).digest("hex").slice(0, 16)}`;
  return uniqueNodeId(id, used);
}

/**
 * Maps a model family to its built-in portrait. The model segment is checked
 * first so a vendor tag such as "deepseek via google" still resolves to the
 * family that is actually running; vendor names inside the model segment win.
 */
function avatarKeyFor(text: string): string {
  const segments = text.toLowerCase().split(/\s+/u);
  const model = segments[0] ?? "";
  const family = familyOf(model);
  if (family !== null) return family;
  for (const segment of segments) {
    const vendor = familyOf(segment);
    if (vendor !== null) return vendor;
  }
  return "default";
}

function familyOf(text: string): string | null {
  if (text.includes("deepseek")) return "deepseek";
  if (text.includes("claude") || text.includes("anthropic")) return "claude";
  if (text.includes("gemini") || text.includes("google")) return "gemini";
  if (text.includes("openai") || text.includes("gpt")) return "openai";
  if (text.includes("glm") || text.includes("zhipu")) return "glm";
  if (text.includes("qwen") || text.includes("alibaba")) return "qwen";
  return null;
}

/** Avatar keys the server derives from the model, as opposed to an explicit one. */
const DERIVED_KEY_PATTERN = /^(gemini|claude|openai|deepseek|glm|qwen)$/u;

/**
 * Native and lead nodes follow their own model; the lead falls back to the
 * literal "lead" so a custom avatar keyed "lead" still applies before the
 * default portrait. External nodes keep the alias/protocol heuristic.
 */
function nodeAvatarKey(seed: NodeSeed): string {
  if (seed.kind === "external") {
    return avatarKeyFor((seed.modelAlias ?? "") + " " + (seed.protocol ?? "") + " " + seed.label);
  }
  const model = seed.modelName ?? "";
  const label =
    seed.kind === "lead" ? "lead " + (seed.modelAlias ?? "") : seed.label;
  return avatarKeyFor((model + " " + label).trim());
}

function splitOwnerKind(owner: string): "native" | "external" {
  return owner.trim().toLowerCase().startsWith("ext:") ? "external" : "native";
}

function stripOwnerPrefix(owner: string): string {
  return owner.trim().replace(/^(ext|native):/iu, "");
}

function fallbackTaskState(
  tasks: readonly NormalizedTask[],
  completedRecently: boolean,
): ActivityState {
  if (tasks.some((task) => task.status === "in_progress")) return "coding";
  // A blocked or interrupted task is still the member's active work: it must not
  // look idle just because nothing is running.
  if (tasks.some((task) => task.status === "blocked" || task.status === "interrupted")) return "blocked";
  if (tasks.some((task) => task.status === "pending" && !task.ready)) return "blocked";
  if (tasks.some((task) => task.status === "pending" && task.ready)) return "idle";
  if (completedRecently && tasks.some((task) => task.status === "completed")) return "completed";
  return "idle";
}

/** Short, fixed task-action wording: no description or scope ever leaks here. */
function actionLabel(action: TaskAction | TaskTransition["type"]): string {
  switch (action) {
    case "claim":
      return "claimed task";
    case "release":
      return "released task";
    case "edit":
      return "edited task";
    case "set_dependencies":
      return "updated task dependencies";
    case "complete":
      return "completed task";
    case "review":
      return "reviewed task";
    case "reopen":
      return "reopened task";
    case "reassign":
      return "reassigned task";
    case "delete":
      return "deleted task";
    case "block":
      return "blocked task";
    case "interrupt":
      return "interrupted task";
    case "resume":
      return "resumed task";
  }
}

const TASK_ACTION_KEYS: Readonly<Record<TaskAction | TaskTransition["type"], string>> = {
  claim: "backend.snapshot.timeline.task.claim",
  release: "backend.snapshot.timeline.task.release",
  edit: "backend.snapshot.timeline.task.edit",
  set_dependencies: "backend.snapshot.timeline.task.set_dependencies",
  complete: "backend.snapshot.timeline.task.complete",
  review: "backend.snapshot.timeline.task.review",
  reopen: "backend.snapshot.timeline.task.reopen",
  reassign: "backend.snapshot.timeline.task.reassign",
  delete: "backend.snapshot.timeline.task.delete",
  block: "backend.snapshot.timeline.task.block",
  interrupt: "backend.snapshot.timeline.task.interrupt",
  resume: "backend.snapshot.timeline.task.resume",
};

function taskEventLabel(taskId: string, action: TaskAction | TaskTransition["type"], redact: Redactor): Pick<LocalizedEvent, "label" | "label_i18n"> {
  const base = "Task " + taskId;
  const detail = actionLabel(action);
  const label = fitEventLabel(base, detail, redact);
  return label === base + " · " + detail
    ? { label, label_i18n: uiI18n(TASK_ACTION_KEYS[action], { taskId }) }
    : { label };
}

/** Fills a label from the task subject or member label only when it is still empty. */
function fitEventLabel(
  base: string,
  detail: string,
  redact: Redactor,
): string {
  const suffix = " · " + detail;
  const attempt = (label: string): string =>
    redactText(label + suffix, redact, MAX_EVENT_LABEL_CHARS, MAX_EVENT_LABEL_BYTES);
  const fitted = attempt(base);
  if (fitted.length > 0) return fitted;
  // The base may itself be unredactable (e.g. every character is a secret). Try a
  // short fixed noun so the timeline still explains what happened.
  return attempt(base.length > 32 ? "Task" : base.length > 0 ? "Task activity" : "Activity");
}

type LocalizedEvent = UiEvent & { label_i18n?: UiI18nDescriptor };
type LocalizedLog = UiLog & { label_i18n?: UiI18nDescriptor };
type LocalizedNode = Omit<UiNode, "logs"> & { logs: LocalizedLog[] };
type LocalizedModelCostShare = UiModelCostShare & { alias_i18n?: UiI18nDescriptor };
type LocalizedSnapshot = Omit<UiSnapshot, "events" | "nodes" | "totals"> & {
  events: LocalizedEvent[];
  nodes: LocalizedNode[];
  totals?: Omit<NonNullable<UiSnapshot["totals"]>, "by_model"> & { by_model?: LocalizedModelCostShare[] };
};

function pushEvent(
  entries: LocalizedEvent[],
  timestamp: string | null,
  label: string,
  id: string,
  metadata: Pick<LocalizedEvent, "task_id" | "member_id" | "kind" | "label_i18n"> = {},
): void {
  const boundedLabel = clipIfNeeded(label, MAX_EVENT_LABEL_CHARS, MAX_EVENT_LABEL_BYTES);
  if (timestamp === null || boundedLabel.length === 0) return;
  entries.push({ id, at: timestamp, label: boundedLabel, ...metadata });
}

/** "Team Lead · approved plan revision 2"; the actor itself is never part of it. */
function leadEventLabel(seed: NodeSeed, detail: string, redact: Redactor): string {
  return fitEventLabel(seed.kind === "lead" ? "Team Lead" : seed.label, detail, redact);
}

/** Build a capped, chronological timeline from journal and activity metadata. */
function collectEvents(
  boardData: BoardData,
  activity: ActivityData | null,
  seeds: readonly NodeSeed[],
  taskOwnerNode: ReadonlyMap<string, string>,
  redact: Redactor,
): LocalizedEvent[] {
  const visibleSeeds = new Map(seeds.map((seed) => [seed.id, seed]));
  const byAliasSeed = new Map<string, NodeSeed>();
  for (const seed of seeds) {
    for (const alias of [seed.id, seed.label, stripOwnerPrefix(seed.id)]) {
      const key = aliasKey(alias);
      if (key.length > 0 && !byAliasSeed.has(key)) byAliasSeed.set(key, seed);
    }
  }
  const entries: LocalizedEvent[] = [];
  const tasks = new Map(boardData.tasks.map((task) => [task.id, task]));
  const lead = visibleSeeds.get("lead");
  const transitions = boardData.raw?.events;
  if (Array.isArray(transitions)) {
    for (const event of transitions.slice(-MAX_EVENTS)) {
      const { task_id, type, at, revision, owner } = event;
      if (!tasks.has(task_id)) continue;
      if (type === "complete" && tasks.get(task_id)?.evidence.accepted === false) continue;
      const author = typeof owner === "string" ? byAliasSeed.get(aliasKey(owner)) : undefined;
      const { label, ...i18n } = taskEventLabel(task_id, type, redact);
      pushEvent(entries, isoOrNull(at), label,
        "task-event:" + task_id + ":" + revision, { ...i18n, task_id, member_id: author?.id,
          kind: type === "complete" || type === "claim" ? type : undefined });
    }
  } else {
    for (const task of boardData.tasks) {
      const seed = visibleSeeds.get(taskOwnerNode.get(task.id) ?? "");
      if (seed === undefined || task.updatedAt === null) continue;
      const action = taskStatusAction(task.status);
      const { label, ...i18n } = taskEventLabel(task.id, action, redact);
      pushEvent(entries, task.updatedAt, label,
        "task-state:" + task.id + ":" + task.updatedAt, { ...i18n, task_id: task.id, member_id: seed.id,
          kind: action === "complete" || action === "claim" ? action : undefined });
    }
  }

  const plan = boardData.plan;
  const planAt = plan?.decidedAt ?? plan?.updatedAt ?? boardData.updatedAt;
  if (plan !== null && planAt !== null && lead !== undefined) {
    const label = plan.decision === null ? planLog(plan, boardData.updatedAt).label : planDecisionLabel(plan);
    const eventLabel = leadEventLabel(lead, label, redact);
    const i18n = eventLabel === "Team Lead · " + label ? { label_i18n: planEventI18n(plan) } : {};
    pushEvent(entries, planAt, eventLabel,
      "plan:" + plan.revision + ":" + planAt, { ...i18n, member_id: lead.id, kind: "plan" });
  }

  for (const seed of seeds) {
    for (const [index, log] of seed.logs.entries()) {
      pushEvent(entries, log.at, seed.kind === "lead" ? leadEventLabel(seed, log.label, redact) : log.label,
        "log:" + seed.id + ":" + log.at + ":" + index, {
          task_id: log.scope_conflict_task_ids?.find((id) => tasks.has(id)),
          member_id: seed.id,
          kind: log.scope_conflict_task_ids?.length ? "conflict" : log.tool ? "tool" : undefined,
        });
    }
  }

  if (activity !== null) {
    for (const [index, message] of activity.messages.slice(-16).entries()) {
      const fromSeed = byAliasSeed.get(aliasKey(message.from));
      if (fromSeed === undefined) continue;
      const label = leadEventLabel(fromSeed, "sent a message", redact);
      const name = fromSeed.kind === "lead" ? "Team Lead" : fromSeed.label;
      const i18n = label === name + " · sent a message"
        ? { label_i18n: fromSeed.kind === "lead"
          ? uiI18n("backend.snapshot.timeline.leadMessage")
          : uiI18n("backend.snapshot.timeline.memberMessage", { name }) }
        : {};
      pushEvent(entries, message.at, label,
        "message:" + fromSeed.id + ":" + message.at + ":" + index, { ...i18n, member_id: fromSeed.id, kind: "message" });
    }
  }

  // Stable sort preserves journal order for revisions at the same time.
  entries.sort((left, right) => compareIso(left.at, right.at));
  return entries.length > MAX_EVENTS ? entries.slice(-MAX_EVENTS) : entries;
}

function taskLogState(task: NormalizedTask): ActivityState {
  if (task.status === "in_progress") return "coding";
  if (task.status === "blocked" || task.status === "interrupted") return "blocked";
  if (task.status === "pending" && !task.ready) return "blocked";
  if (task.status === "completed") return "completed";
  return "idle";
}

function planDecisionLabel(plan: PlanSummary): string {
  if (plan.decision === "approve") return "approved plan revision " + String(plan.revision);
  if (plan.decision === "reject") return "rejected plan revision " + String(plan.revision);
  return plan.status === "draft" ? "is reviewing plan revision " + String(plan.revision) : "is working";
}

const PLAN_EVENT_KEYS = {
  draft: "backend.snapshot.timeline.plan.draft",
  rejected: "backend.snapshot.timeline.plan.rejected",
  approved: "backend.snapshot.timeline.plan.approved",
};

function planEventI18n(plan: PlanSummary): UiI18nDescriptor {
  const params = { revision: plan.revision };
  if (plan.decision === null) return uiI18n(PLAN_EVENT_KEYS[plan.status], params);
  if (plan.decision === "approve") return uiI18n("backend.snapshot.timeline.plan.approve", params);
  return uiI18n("backend.snapshot.timeline.plan.reject", params);
}

function taskStatusAction(status: NormalizedTask["status"]): TaskAction {
  if (status === "completed") return "complete";
  if (status === "blocked" || status === "interrupted") return "edit";
  return status === "in_progress" ? "claim" : "edit";
}

function taskStatusText(status: NormalizedTask["status"]): string {
  switch (status) {
    case "pending":
      return "pending";
    case "in_progress":
      return "in progress";
    case "completed":
      return "completed";
    case "blocked":
      return "blocked";
    case "interrupted":
      return "interrupted";
  }
}

const TASK_STATUS_LOG_KEYS: Readonly<Record<NormalizedTask["status"], string>> = {
  pending: "backend.snapshot.log.task.pending",
  in_progress: "backend.snapshot.log.task.in_progress",
  completed: "backend.snapshot.log.task.completed",
  blocked: "backend.snapshot.log.task.blocked",
  interrupted: "backend.snapshot.log.task.interrupted",
};

function taskFallbackLogs(
  tasks: readonly NormalizedTask[],
  timestamp: string,
  redact: Redactor,
): LocalizedLog[] {
  // Assignment visits the already sorted, unique board tasks.
  const selected = tasks.length > MAX_LOGS_PER_NODE ? tasks.slice(-MAX_LOGS_PER_NODE) : tasks;
  return selected.map((task) => {
    const label = "Task " + task.id + " · " + taskStatusText(task.status);
    return {
      at: task.updatedAt ?? timestamp,
      state: taskLogState(task),
      label,
      ...(redact(label) === label ? { label_i18n: uiI18n(TASK_STATUS_LOG_KEYS[task.status], { taskId: task.id }) } : {}),
    };
  });
}

const PLAN_LOG_KEYS = {
  draft: "backend.snapshot.log.plan.draft",
  rejected: "backend.snapshot.log.plan.rejected",
  approved: "backend.snapshot.log.plan.approved",
};

function planLog(plan: PlanSummary, boardUpdatedAt: string | null): LocalizedLog {
  const timestamp = plan.updatedAt ?? boardUpdatedAt ?? EPOCH_ISO;
  let label: string;
  let state: ActivityState;
  if (plan.status === "draft") {
    label = "Plan revision " + String(plan.revision) + " · waiting for approval";
    state = "blocked";
  } else if (plan.status === "rejected") {
    label = "Plan revision " + String(plan.revision) + " · rejected";
    state = "blocked";
  } else {
    label = "Plan revision " + String(plan.revision) + " · approved";
    state = "completed";
  }
  return { at: timestamp, state, label, label_i18n: uiI18n(PLAN_LOG_KEYS[plan.status], { revision: plan.revision }) };
}

function finalizeLogs(
  seed: NodeSeed,
  tasks: readonly NormalizedTask[],
  plan: PlanSummary | null,
  boardUpdatedAt: string | null,
  redact: Redactor,
): LocalizedLog[] {
  // Activity logs are already normalized, sorted and capped. fitSnapshot
  // reassigns node logs instead of mutating the activity-derived arrays.
  if (seed.logs.length > 0) return seed.logs;
  if (seed.kind === "lead" && plan !== null) return [planLog(plan, boardUpdatedAt)];
  return taskFallbackLogs(tasks, boardUpdatedAt ?? EPOCH_ISO, redact).sort(compareLogs);
}

function finalizeSeedState(
  seed: NodeSeed,
  tasks: readonly NormalizedTask[],
  plan: PlanSummary | null,
  boardUpdatedAt: string | null,
  now: number,
): ActivityState {
  const allCompleted =
    tasks.length > 0
    && tasks.every((task) => task.status === "completed")
    && tasks.some((task) => isRecentTimestamp(task.updatedAt, now, RECENT_COMPLETION_MS));
  const planApprovedRecently =
    plan !== null
    && plan.status === "approved"
    && isRecentTimestamp(plan.updatedAt ?? boardUpdatedAt, now, RECENT_COMPLETION_MS);

  if (seed.kind === "lead") {
    if (seed.activityState === "error") return "error";
    if (plan !== null && (plan.status === "draft" || plan.status === "rejected")) {
      return "blocked";
    }
    if (planApprovedRecently) return "completed";
    if (seed.activityState !== null) return seed.activityState;
    return fallbackTaskState(tasks, allCompleted);
  }

  if (seed.activityState === "error" || seed.activityState === "blocked") {
    return seed.activityState;
  }
  if (allCompleted) return "completed";
  if (seed.activityState !== null) return seed.activityState;
  return fallbackTaskState(tasks, allCompleted);
}

function computeOverlaps(tasks: readonly NormalizedTask[]): TaskPair[] {
  const pairs: TaskPair[] = [];
  for (let leftIndex = 0; leftIndex < tasks.length; leftIndex += 1) {
    const left = tasks[leftIndex];
    // An authoritative empty overlap list already rules out every pair with
    // this task on the left; the legacy scope fallback only applies to null.
    if (left === undefined || left.owner === null || left.status !== "in_progress"
      || left.overlapTaskIds?.size === 0) continue;
    const leftOwner = aliasKey(left.owner);
    for (let rightIndex = leftIndex + 1; rightIndex < tasks.length; rightIndex += 1) {
      const right = tasks[rightIndex];
      if (right === undefined || right.owner === null || right.status !== "in_progress"
        || leftOwner === aliasKey(right.owner)) continue;
      const overlap = left.overlapTaskIds?.has(right.id)
        ?? right.overlapTaskIds?.has(left.id)
        ?? left.scopeKeys.some((scope) => right.scopeKeys.some((other) => scopesOverlap(scope, other)));
      if (!overlap) continue;
      left.hasOverlap = true;
      right.hasOverlap = true;
      pairs.push({ left, right });
      if (pairs.length >= 128) return pairs;
    }
  }
  return pairs;
}

function roundCost(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

interface BoardTaskStats {
  allCompleted: boolean;
  interruptedCount: number;
  blockedVerifyCount: number;
  blockedBudgetCount: number;
}

/**
 * Board-wide markers the UI shows next to the task counters. Budget suspensions
 * are counted once per underlying unit: a blocked task first, and a blocked node
 * only when it does not already own one of those tasks.
 */
function summarizeTaskStates(
  tasks: readonly NormalizedTask[],
  nodes: readonly UiNode[],
): BoardTaskStats {
  let interruptedCount = 0;
  let blockedVerifyCount = 0;
  let blockedBudgetCount = 0;
  const budgetTaskIds = new Set<string>();
  for (const task of tasks) {
    if (task.status === "interrupted") interruptedCount += 1;
    if (task.status !== "blocked" || task.statusReason === null) continue;
    if (task.statusReason === "verify_cmd_failed") blockedVerifyCount += 1;
    if (BUDGET_REASON_PATTERN.test(task.statusReason)) {
      blockedBudgetCount += 1;
      budgetTaskIds.add(task.id);
    }
  }
  for (const node of nodes) {
    if (node.state !== "blocked" || node.block_reason === undefined) continue;
    if (!BUDGET_REASON_PATTERN.test(node.block_reason)) continue;
    if (node.task_ids.some((id) => budgetTaskIds.has(id))) continue;
    blockedBudgetCount += 1;
  }
  return {
    allCompleted: tasks.length > 0 && tasks.every((task) => task.status === "completed"),
    interruptedCount,
    blockedVerifyCount,
    blockedBudgetCount,
  };
}

// The projection is plain JSON data. Six bytes per UTF-16 code unit covers
// every UTF-8 character, JSON escape and well-formed lone-surrogate escape.
// 32 covers the longest decimal/exponent rendering of an IEEE-754 Number
// (including its sign), and also the "null" rendering of non-finite values.
function jsonByteUpperBound(value: unknown, remaining: number): number {
  if (value === null || value === undefined) return 4;
  if (typeof value === "string") return 2 + value.length * 6;
  if (typeof value === "number") return 32;
  if (typeof value === "boolean") return 5;
  if (typeof value !== "object" || "toJSON" in value) return Infinity;
  if (Array.isArray(value)) {
    let bytes = 2 + Math.max(0, value.length - 1);
    for (const item of value) {
      bytes += jsonByteUpperBound(item, remaining - bytes);
      if (bytes > remaining) break;
    }
    return bytes;
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) return Infinity;
  const record = value as Record<string, unknown>;
  let bytes = 2;
  for (const key in record) {
    if (!Object.hasOwn(record, key) || record[key] === undefined) continue;
    // Includes quotes, colon and a comma (also counted for the first key).
    bytes += 4 + key.length * 6 + jsonByteUpperBound(record[key], remaining - bytes);
    if (bytes > remaining) break;
  }
  return bytes;
}

function snapshotBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/** Exact wire size, reserializing only the top-level sections a stage changed. */
function snapshotByteCounter(snapshot: UiSnapshot) {
  const { tasks, nodes, edges, events, plan, totals, ...header } = snapshot;
  let bytes = snapshotBytes(header);
  const sizes = { tasks: 0, nodes: 0, edges: 0, events: 0, plan: 0, totals: 0 };
  return (...changed: (keyof typeof sizes)[]): boolean => {
    for (const key of changed) {
      const value = snapshot[key];
      // The header is nonempty. Add one comma, two quotes and one colon.
      const size = value === undefined ? 0 : key.length + 4 + snapshotBytes(value);
      bytes += size - sizes[key];
      sizes[key] = size;
    }
    return bytes <= MAX_SNAPSHOT_BYTES;
  };
}

function legacyReworks(task: NormalizedTask): number {
  const rounds = task.reviewRounds ?? 0;
  if (task.reviewStatus === "caught_and_fixed" || task.reviewStatus === "changes_requested") return rounds;
  return Math.max(0, rounds - 1);
}

function trimTaskLists(task: UiTask, scopes: number, dependencies: number): boolean {
  const trimScopes = task.write_scopes.length > scopes;
  const trimDependencies = task.blocked_by.length > dependencies;
  if (trimScopes) {
    task.write_scopes_total ??= task.write_scopes.length;
    task.write_scopes = task.write_scopes.slice(0, scopes);
  }
  if (trimDependencies) {
    task.blocked_by_total ??= task.blocked_by.length;
    task.blocked_by = task.blocked_by.slice(0, dependencies);
  }
  return trimScopes || trimDependencies;
}

/** Paging never uses truncated snapshot previews. Every returned row includes the full settings. */
export async function readPlanDetail(board: TaskBoard, request: unknown, env?: NodeJS.ProcessEnv): Promise<UiPlanDetailPage> {
  if (!isRecord(request) || Object.keys(request).length !== 2 || !Number.isSafeInteger(request.revision) || !positiveInteger(request.revision)
    || typeof request.offset !== "number" || !Number.isSafeInteger(request.offset) || request.offset < 0) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", "Invalid plan detail page.");
  }
  const plan = await board.getPlan();
  if (!plan) throw new TeamError("TEAM_PLAN_NOT_FOUND", "The board has no plan.");
  if (plan.revision !== request.revision) {
    throw new TeamError("TEAM_PLAN_STALE_REVISION", "Plan changed while loading details.");
  }
  if (plan.status !== "draft") throw new TeamError("TEAM_PLAN_ALREADY_DECIDED", "Plan is no longer pending.");
  const offset = request.offset;
  const total = plan.tasks.length;
  if (offset >= total) throw new TeamError("TEAM_INVALID_ARGUMENT", "Invalid plan detail offset.");
  const redact = resolveRedactor(board.workspaceRoot, env);
  // Current plans store only task descriptions. Do not invent a separate narrative.
  const description = offset === 0 && "description" in plan && typeof plan.description === "string"
    ? markdownText(plan.description, redact) : undefined;
  const page: UiPlanDetailPage = {
    revision: plan.revision, offset, total, next_offset: null,
    ...(description === undefined ? {} : { description }), draft_tasks: [],
  };
  let bytes = Buffer.byteLength(JSON.stringify(page));
  const text = (value: string) => markdownText(value, redact);
  for (const task of plan.tasks.slice(offset, offset + MAX_PLAN_DETAIL_ROWS)) {
    const row = {
      key: text(task.key), subject: text(task.subject), description: text(task.description),
      blocked_by: task.blocked_by.map(text), write_scopes: task.write_scopes.map(text),
      verify_cmd: task.verify_cmd === undefined ? null : text(task.verify_cmd),
      verify_timeout_seconds: task.verify_timeout_seconds ?? null,
      review_model: task.review_model === undefined ? null
        : redactText(task.review_model, redact, MAX_MODEL_ALIAS_LENGTH, MAX_MODEL_ALIAS_LENGTH),
      max_review_rounds: task.max_review_rounds ?? null, task_id: task.task_id ?? null,
    };
    bytes += Buffer.byteLength(JSON.stringify(row)) + (page.draft_tasks.length ? 1 : 0);
    if (bytes > MAX_PLAN_DETAIL_BYTES) break;
    page.draft_tasks.push(row);
  }
  if (!page.draft_tasks.length) throw new TeamError("TEAM_PLAN_LIMIT_EXCEEDED", "Plan detail exceeds the page limit.");
  const next = offset + page.draft_tasks.length;
  if (next < total) page.next_offset = next;
  return page;
}

/** Only a bound view can ask for the next page; never combine two revisions. */
export async function readTaskListPage(board: TaskBoard, request: unknown, env?: NodeJS.ProcessEnv) {
  if (!isRecord(request) || typeof request.id !== "string" || !isTaskId(request.id)
    || (request.field !== "write_scopes" && request.field !== "blocked_by")
    || typeof request.offset !== "number" || !Number.isSafeInteger(request.offset) || request.offset < 0
    || !positiveInteger(request.revision)) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", "Invalid task list page.");
  }
  const task = await board.getTask({ taskId: request.id });
  if (task.revision !== request.revision) {
    throw new TeamError("TEAM_TASK_STALE_REVISION", "Task changed while loading details.");
  }
  const all = task[request.field];
  const redact = resolveRedactor(board.workspaceRoot, env ?? process.env);
  const items = all.slice(request.offset, request.offset + 32).map(value =>
    request.field === "write_scopes" ? redactText(value, redact, 1024, 4096) : value);
  return { task_id: task.id, revision: task.revision, field: request.field, offset: request.offset, items, total: all.length };
}

/** Last-resort shaping that keeps the transport payload below the host cap. */
function fitSnapshot(snapshot: UiSnapshot): UiSnapshot {
  if (jsonByteUpperBound(snapshot, MAX_SNAPSHOT_BYTES) <= MAX_SNAPSHOT_BYTES) return snapshot;
  const fits = snapshotByteCounter(snapshot);
  if (fits("tasks", "nodes", "edges", "events", "plan", "totals")) return snapshot;

  // Keep all task IDs selectable. Spill long per-task lists to a revision-bound read
  // before sacrificing delivery evidence or topology. Never claim a prefix is the total.
  let tasksChanged = false;
  for (const task of snapshot.tasks) {
    tasksChanged = trimTaskLists(task, 8, 32) || tasksChanged;
    const history = task.review_history;
    if (history !== undefined && history.length > 1) {
      task.review_history = history.slice(-1);
      tasksChanged = true;
    }
  }
  if (tasksChanged && fits("tasks")) return snapshot;
  tasksChanged = false;
  for (const task of snapshot.tasks) {
    if (task.output === undefined && task.review_output === undefined && task.review_history === undefined
      && task.verify_summary === undefined && task.verify_cmd === undefined) continue;
    delete task.output;
    delete task.review_output;
    delete task.review_history;
    delete task.verify_summary;
    delete task.verify_cmd;
    tasksChanged = true;
  }
  let planChanged = false;
  if (snapshot.plan?.draft_tasks) {
    for (const task of snapshot.plan.draft_tasks) {
      for (const field of ["write_scopes", "blocked_by", "verify_cmd", "review_model", "max_review_rounds"] as const) {
        if (task[field] === undefined) continue;
        delete task[field];
        planChanged = true;
      }
    }
    if (planChanged) snapshot.plan.draft_truncated = true;
  }
  if (fits(...(tasksChanged ? ["tasks"] as const : []), ...(planChanged ? ["plan"] as const : []))) return snapshot;

  // Preserve at least one complete, copyable path per task before dropping lists.
  tasksChanged = false;
  for (const task of snapshot.tasks) {
    if (task.artifact_paths && task.artifact_paths.length > 1) {
      task.artifact_paths = task.artifact_paths.slice(0, 1);
      tasksChanged = true;
    }
  }
  if (tasksChanged && fits("tasks")) return snapshot;
  tasksChanged = false;
  for (const task of snapshot.tasks) {
    if (task.artifact_paths === undefined) continue;
    delete task.artifact_paths;
    tasksChanged = true;
  }

  const trimLogs = (limit: number): boolean => {
    let changed = false;
    for (const node of snapshot.nodes) {
      if (node.logs.length <= limit) continue;
      node.logs = limit === 0 ? [] : node.logs.slice(-limit);
      changed = true;
    }
    return changed;
  };
  if (fits(...(tasksChanged ? ["tasks"] as const : []), ...(trimLogs(3) ? ["nodes"] as const : []))) return snapshot;
  if (trimLogs(0) && fits("nodes")) return snapshot;

  const trimLists = (scopes: number, dependencies: number): boolean => {
    let changed = false;
    for (const task of snapshot.tasks) changed = trimTaskLists(task, scopes, dependencies) || changed;
    return changed;
  };
  if (trimLists(2, 8) && fits("tasks")) return snapshot;

  // The timeline is lost before any node or task disappears: it repeats labels
  // that still live on the nodes, and a partial board would point at nothing.
  if (snapshot.events.length > 0) {
    snapshot.events = [];
    if (fits("events")) return snapshot;
  }

  if (snapshot.nodes.length > 64) {
    snapshot.nodes = snapshot.nodes.slice(0, 64);
    const keptIds = new Set(snapshot.nodes.map((node) => node.id));
    snapshot.edges = snapshot.edges.filter((edge) => keptIds.has(edge.from) && keptIds.has(edge.to));
    if (fits("nodes", "edges")) return snapshot;
  }

  if (trimLists(1, 1) && fits("tasks")) return snapshot;
  if (snapshot.tasks.length > 128) {
    snapshot.tasks = snapshot.tasks.slice(-128);
    if (fits("tasks")) return snapshot;
  }

  snapshot.edges = [];
  if (fits("edges")) return snapshot;

  // Keep the legacy order above. Independently bounded sections can still
  // exceed the combined limit (e.g. many escaped aliases in the cost table).
  if (snapshot.totals?.by_model !== undefined) {
    delete snapshot.totals.by_model;
    if (fits("totals")) return snapshot;
  }
  if (snapshot.plan?.draft_tasks !== undefined) {
    delete snapshot.plan.draft_tasks;
    snapshot.plan.draft_truncated = true;
    if (fits("plan")) return snapshot;
  }
  while (snapshot.tasks.length > 0) {
    snapshot.tasks = snapshot.tasks.slice(Math.ceil(snapshot.tasks.length / 2));
    if (fits("tasks")) return snapshot;
  }
  // Retain the bounded board header and summaries even for extreme wire data.
  snapshot.nodes = [];
  return snapshot;
}

function compareNodeSeeds(left: NodeSeed, right: NodeSeed): number {
  const rank = (seed: NodeSeed): number => {
    if (seed.kind === "lead") return 0;
    if (!seed.hasActivity) return 3;
    return seed.kind === "native" ? 1 : 2;
  };
  const rankDifference = rank(left) - rank(right);
  return rankDifference !== 0 ? rankDifference : compareText(left.id, right.id);
}

function nodeLabel(seed: NodeSeed, redact: Redactor): string {
  if (seed.kind === "lead") return "Team Lead";
  const label = redactText(seed.label, redact, MAX_LABEL_CHARS, MAX_LABEL_BYTES);
  if (label.length > 0) return label;
  return seed.kind === "native" ? "Native agent" : "External member";
}

/**
 * The machine-readable reason a node looks blocked: the blocked task's own
 * `status_reason` wins, otherwise a budget suspension reported in the member's
 * activity log becomes the generic reason code.
 */
function nodeBlockReason(
  tasks: readonly NormalizedTask[],
  seed: NodeSeed,
  redact: Redactor,
): string | null {
  for (const task of tasks) {
    if (task.status !== "blocked" || task.statusReason === null) continue;
    const reason = redactText(task.statusReason, redact, MAX_STATUS_REASON_CHARS, MAX_STATUS_REASON_BYTES);
    if (reason.length > 0) return reason;
  }
  const looksBlocked = seed.activityState === "blocked"
    || tasks.some((task) => task.status === "blocked" || task.status === "interrupted");
  if (looksBlocked && seed.logs.some((log) => BUDGET_REASON_PATTERN.test(log.label))) {
    return "budget_limit_reached";
  }
  return null;
}

export async function prepareUiSnapshot(board: TaskBoard, env: NodeJS.ProcessEnv | undefined) {
  const now = Date.now();
  const rules: string[] = [];
  const redact = resolveRedactor(board.workspaceRoot, env, (rule) => rules.push(rule));
  let activityVerified = false;
  let bindingsVerified = false;
  let expiresAt = Infinity;
  const noteExpiry = (at: number) => { expiresAt = Math.min(expiresAt, at); };
  const [activity, nativeConversations] = await Promise.all([
    readActivity(board, redact, { now, onVerified: () => { activityVerified = true; }, onExpiry: noteExpiry })
      .catch(() => { activityVerified = false; return null; }),
    readNativeConversationIds(board, () => { bindingsVerified = true; }),
  ]);
  const version = rules.length === 3 && rules.every(Boolean) && activityVerified && bindingsVerified
    ? createHash("sha256").update(JSON.stringify([rules, activity, [...nativeConversations]])).digest("base64url")
    : undefined;
  return { now, redact, activity, nativeConversations, version, expiresAt };
}

type PreparedUiSnapshot = Awaited<ReturnType<typeof prepareUiSnapshot>>;

function noteWindow(timestamp: string | null, now: number, windowMs: number, observe: (at: number) => void): void {
  if (!timestamp) return;
  const at = Date.parse(timestamp);
  if (!Number.isFinite(at)) return;
  const begins = at - FUTURE_TOLERANCE_MS;
  const ends = at + windowMs + 1; // Existing display window includes its last millisecond.
  if (now < begins) observe(begins);
  else if (now < ends) observe(ends);
}

/**
 * Builds one board snapshot. Activity is best effort; the board itself is
 * authoritative and a missing activity file only weakens the visual detail.
 */
export async function buildUiSnapshot(
  board: TaskBoard,
  env?: NodeJS.ProcessEnv,
  prepared?: PreparedUiSnapshot,
  observation?: { expiresAt: number; mayHaveLiveReview: boolean },
): Promise<LocalizedSnapshot> {
  const redact = prepared?.redact ?? resolveRedactor(board.workspaceRoot, env ?? process.env);
  const now = prepared?.now ?? Date.now();
  const [boardData, activity, nativeConversations] = await Promise.all([
    readBoardData(board),
    prepared ? prepared.activity : readActivity(board, redact).catch(() => null),
    prepared?.nativeConversations ?? readNativeConversationIds(board),
  ]);
  if (observation) {
    const note = (at: number) => { observation.expiresAt = Math.min(observation.expiresAt, at); };
    observation.expiresAt = prepared?.expiresAt ?? Infinity;
    for (const task of boardData.tasks) {
      if (task.reviewStatus === "in_review") observation.mayHaveLiveReview = true;
      if (task.status === "completed") noteWindow(task.updatedAt, now, RECENT_COMPLETION_MS, note);
    }
    if (boardData.plan?.status === "approved") {
      noteWindow(boardData.plan.updatedAt ?? boardData.updatedAt, now, RECENT_COMPLETION_MS, note);
    }
    for (const message of activity?.messages ?? []) noteWindow(message.at, now, MESSAGE_WINDOW_MS, note);
  }

  const tasksById = new Map<string, NormalizedTask>();
  const liveCandidates = new Map<string, number>();
  const completedIds = new Set<string>();
  for (const task of boardData.tasks) {
    tasksById.set(task.id, task);
    if (task.evidence.review_eligibility === "unknown" && task.reviewStatus === "in_review") {
      liveCandidates.set(task.id, task.revision);
    }
    if (task.status === "completed") completedIds.add(task.id);
  }
  // Positive liveness can explain an otherwise unknown hold, never grant a
  // verdict. Absent, stale or damaged execution evidence leaves it unknown.
  for (const id of await activeReviewTaskIds(board, liveCandidates, env)) {
    const task = tasksById.get(id);
    if (task) task.evidence.review_eligibility = "active";
  }
  for (const task of boardData.tasks) {
    if (task.readyAvailable) continue;
    task.ready = task.status === "pending"
      && task.blockedBy.every((dependency) => completedIds.has(dependency));
  }
  const overlapPairs = computeOverlaps(boardData.tasks);

  const usedIds = new Set<string>();
  const seeds: NodeSeed[] = [];
  const byAlias = new Map<string, NodeSeed>();
  const register = (seed: NodeSeed, alias: string | null): void => {
    if (alias === null) return;
    const key = aliasKey(alias);
    if (key.length === 0 || byAlias.has(key)) return;
    byAlias.set(key, seed);
  };

  const lead = createLeadSeed();
  usedIds.add(lead.id);
  seeds.push(lead);
  register(lead, "lead");
  register(lead, "team lead");
  register(lead, "team-lead");

  if (activity !== null) {
    for (const member of activity.members) {
      if (member.kind === "lead") {
        if (!lead.hasActivity) mergeActivity(lead, member);
        continue;
      }
      const seed: NodeSeed = {
        id: nodeIdFor(member.rawId, usedIds, redact),
        kind: member.kind,
        nativeRole: member.nativeRole,
        label: member.label,
        hasActivity: true,
        activityState: member.activityState,
        createdAt: member.createdAt,
        updatedAt: member.updatedAt,
        modelName: member.modelName,
        modelAlias: member.modelAlias,
        protocol: member.protocol,
        usage: member.usage,
        usageByModel: member.usageByModel,
        costUsd: member.costUsd,
        rawId: member.rawId,
        tasks: [],
        logs: member.logs,
      };
      seeds.push(seed);
      register(seed, member.rawId);
      register(seed, stripOwnerPrefix(member.rawId));
      register(seed, member.label);
      register(seed, member.modelAlias);
      register(seed, seed.id);
    }
  }

  const taskOwnerNode = new Map<string, string>();
  for (const task of boardData.tasks) {
    if (task.owner === null) continue;
    const key = aliasKey(task.owner);
    let seed = byAlias.get(key);
    if (seed === undefined && key === "lead") seed = lead;
    if (seed === undefined) {
      const kind = splitOwnerKind(task.owner);
      const label = stripOwnerPrefix(task.owner);
      seed = {
        id: nodeIdFor(task.owner, usedIds, redact),
        kind,
        label: label.length > 0 ? label : task.owner,
        hasActivity: false,
        activityState: null,
        createdAt: null,
        updatedAt: null,
        modelName: null,
        modelAlias: null,
        protocol: null,
        usage: null,
        costUsd: null,
        rawId: null,
        tasks: [],
        logs: [],
      };
      seeds.push(seed);
      register(seed, task.owner);
      register(seed, stripOwnerPrefix(task.owner));
      register(seed, seed.id);
    }
    seed.tasks.push(task);
    taskOwnerNode.set(task.id, seed.id);
  }

  seeds.sort(compareNodeSeeds);
  const visibleSeeds = seeds.slice(0, MAX_NODES);
  const visibleIds = new Set(visibleSeeds.map((seed) => seed.id));

  const nodes: LocalizedNode[] = visibleSeeds.map((seed) => {
    const tasks = seed.tasks;
    const updatedAt = seed.updatedAt ?? (tasks.length > 0 ? boardData.updatedAt : null);
    const avatarKey = nodeAvatarKey(seed);
    const node: UiNode = {
      id: seed.id,
      label: nodeLabel(seed, redact),
      kind: seed.kind,
      state: finalizeSeedState(seed, tasks, boardData.plan, boardData.updatedAt, now),
      avatar_key: avatarKey,
      task_ids: tasks.map((task) => task.id),
      // The timeline reads activity logs directly. These fallbacks belong to the node detail.
      logs: finalizeLogs(seed, tasks, boardData.plan, boardData.updatedAt, redact),
      can_message: false,
      can_kill: false,
    };
    if (seed.nativeRole !== undefined) node.native_role = seed.nativeRole;
    if (seed.createdAt !== null) node.created_at = seed.createdAt;
    if (updatedAt !== null) node.updated_at = updatedAt;
    // A model-derived avatar (not the workspace/global explicit key) also sets the accent.
    if (DERIVED_KEY_PATTERN.test(avatarKey)) node.accent = accentForKey(avatarKey);
    if (seed.modelName !== null) {
      const modelName = redactText(seed.modelName, redact, MAX_MODEL_CHARS, MAX_MODEL_BYTES);
      if (modelName.length > 0) node.model_name = modelName;
    }
    if (seed.modelAlias !== null) {
      const alias = redactText(seed.modelAlias, redact, MAX_MODEL_ALIAS_LENGTH, MAX_MODEL_ALIAS_LENGTH);
      if (alias.length > 0) node.model_alias = alias;
    }
    if (seed.kind === "external" && seed.protocol !== null) {
      const protocol = redactText(seed.protocol, redact, MAX_PROTOCOL_CHARS, MAX_PROTOCOL_BYTES);
      if (
        protocol.length > 0
        && (EXTERNAL_PROTOCOLS as readonly string[]).includes(protocol)
      ) {
        node.protocol = protocol;
      }
    }
    if (seed.usage !== null) node.usage = seed.usage;
    if (seed.costUsd !== null && seed.costUsd >= 0) node.cost_usd = roundCost(seed.costUsd);
    if (seed.usageByModel?.some(row => !row.priced || row.cost_usd === undefined)) node.cost_partial = true;
    if (seed.kind !== "lead" && seed.rawId !== null) {
      // Only a bound worker conversation becomes a deep link; the Lead
      // conversation id stays private routing metadata.
      const conversation = nativeConversations.get(seed.rawId);
      if (conversation !== undefined) node.conversation_id = conversation;
    }
    const blockReason = nodeBlockReason(tasks, seed, redact);
    if (blockReason !== null) node.block_reason = blockReason;
    return node;
  });

  const edges: UiEdge[] = [];
  const edgeIds = new Set<string>();
  const addEdge = (edge: UiEdge): void => {
    if (edgeIds.has(edge.id) || edges.length >= 512) return;
    edgeIds.add(edge.id);
    edges.push(edge);
  };

  for (const node of nodes) {
    if (node.id === "lead") continue;
    addEdge({
      id: "team:lead:" + node.id,
      from: "lead",
      to: node.id,
      kind: "team",
    });
  }

  const resolveMessageNode = (value: string): NodeSeed | undefined => {
    const key = aliasKey(value);
    return byAlias.get(key) ?? byAlias.get(key.replace(/^(ext|native):/iu, ""));
  };
  if (activity !== null) {
    for (const message of activity.messages) {
      const timestamp = Date.parse(message.at);
      if (!Number.isFinite(timestamp)) continue;
      const difference = now - timestamp;
      if (difference < -FUTURE_TOLERANCE_MS || difference > MESSAGE_WINDOW_MS) continue;
      const fromSeed = resolveMessageNode(message.from);
      const toSeed = resolveMessageNode(message.to);
      if (
        fromSeed === undefined
        || toSeed === undefined
        || fromSeed.id === toSeed.id
        || !visibleIds.has(fromSeed.id)
        || !visibleIds.has(toSeed.id)
      ) {
        continue;
      }
      addEdge({
        id: "message:" + fromSeed.id + ":" + toSeed.id + ":" + message.at,
        from: fromSeed.id,
        to: toSeed.id,
        kind: "message",
        at: message.at,
      });
    }
  }

  // Conflict edges are added after recent message edges so the overall edge cap
  // can never squeeze out the activity-driven message envelopes.
  for (const pair of overlapPairs) {
    const leftId = taskOwnerNode.get(pair.left.id);
    const rightId = taskOwnerNode.get(pair.right.id);
    if (
      leftId === undefined
      || rightId === undefined
      || leftId === rightId
      || !visibleIds.has(leftId)
      || !visibleIds.has(rightId)
    ) {
      continue;
    }
    const from = leftId < rightId ? leftId : rightId;
    const to = leftId < rightId ? rightId : leftId;
    addEdge({
      id: "conflict:" + from + ":" + to,
      from,
      to,
      kind: "conflict",
    });
  }

  // An audited out-of-scope write marks the current assignment and the
  // member's topology edge to the Lead, without persisting the target path.
  const auditedTasks = new Set<string>();
  for (const node of nodes) {
    let conflictAt: string | undefined;
    for (const log of node.logs) {
      for (const taskId of log.scope_conflict_task_ids ?? []) {
        const task = tasksById.get(taskId);
        if (task?.status !== "in_progress" || taskOwnerNode.get(taskId) !== node.id) continue;
        auditedTasks.add(taskId);
        conflictAt = log.at;
      }
    }
    if (conflictAt !== undefined && node.id !== "lead") {
      addEdge({ id: "scope-conflict:lead:" + node.id, from: "lead", to: node.id, kind: "conflict", at: conflictAt });
    }
  }

  edges.sort((left, right) => compareText(left.id, right.id));

  const uiTasks: UiTask[] = boardData.tasks.map((task) => {
    const owner =
      task.owner === null
        ? null
        : redactText(task.owner, redact, MAX_OWNER_CHARS, MAX_OWNER_BYTES) || null;
    const subject =
      redactText(task.subject, redact, MAX_SUBJECT_CHARS, MAX_SUBJECT_BYTES)
      || "Task " + task.id;
    const writeScopes = task.writeScopes
      .map((scope) => redactText(scope, redact, MAX_SCOPE_CHARS, MAX_SCOPE_BYTES))
      .filter((scope) => scope.length > 0);
    const output =
      task.output === null
        ? null
        : markdownPreview(task.output, redact);
    const statusReason =
      task.statusReason === null
        ? null
        : redactText(task.statusReason, redact, MAX_STATUS_REASON_CHARS, MAX_STATUS_REASON_BYTES);
    const verifyCmd =
      task.verifyCmd === null
        ? null
        : redactText(task.verifyCmd, redact, MAX_VERIFY_CMD_CHARS, MAX_VERIFY_CMD_BYTES);
    const uiTask: UiTask = {
      id: task.id,
      subject,
      status: task.status,
      revision: task.revision,
      owner,
      ready: task.ready,
      blocked_by: task.blockedBy,
      write_scopes: writeScopes,
      ...(task.blockedByTotal > task.blockedBy.length ? { blocked_by_total: task.blockedByTotal } : {}),
      ...(task.writeScopesTotal > writeScopes.length ? { write_scopes_total: task.writeScopesTotal } : {}),
      ...task.evidence,
      has_overlap: task.hasOverlap,
      ...(auditedTasks.has(task.id) ? { has_scope_conflict: true } : {}),
    };
    // A truncated or masked path would copy the wrong filename.
    const artifacts = task.artifactPaths.filter((path) => redact(path) === path);
    if (artifacts.length > 0) uiTask.artifact_paths = artifacts;
    if (output !== null && output.length > 0) uiTask.output = output;
    if (statusReason !== null && statusReason.length > 0) uiTask.status_reason = statusReason;
    if (verifyCmd !== null && verifyCmd.length > 0) uiTask.verify_cmd = verifyCmd;
    if (task.verifyFailures !== null && task.verifyFailures > 0) uiTask.verify_failures = task.verifyFailures;
    if (task.reviewModel !== null) {
      uiTask.review_model = redactText(task.reviewModel, redact, MAX_MODEL_ALIAS_LENGTH, MAX_MODEL_ALIAS_LENGTH);
    }
    if (task.reviewOutput) uiTask.review_output = markdownPreview(task.reviewOutput, redact);
    if (task.verifySummary) uiTask.verify_summary = markdownPreview(task.verifySummary, redact);
    if (task.reviewHistory.length) uiTask.review_history = task.reviewHistory.map(entry => ({
      round: entry.round, at: entry.at, status: redactText(entry.status, redact, 64, 128),
      verdict: redactText(entry.verdict, redact, MAX_OUTPUT_CHARS, MAX_OUTPUT_BYTES),
      ...(entry.source === undefined ? {} : { source: entry.source }),
      ...(entry.model ? { model: redactText(entry.model, redact, MAX_MODEL_ALIAS_LENGTH, MAX_MODEL_ALIAS_LENGTH) } : {}),
    }));
    if (task.reviewStatus !== null) uiTask.review_status = task.reviewStatus;
    if (task.reviewRounds !== null && task.reviewRounds > 0) uiTask.review_rounds = task.reviewRounds;
    if (task.maxReviewRounds !== null) uiTask.max_review_rounds = task.maxReviewRounds;
    return uiTask;
  });

  const plan = boardData.plan;
  const planView: UiSnapshot["plan"] = plan === null ? undefined : {
    status: plan.status,
    revision: plan.revision,
    task_count: plan.task_count,
    ...(plan.decisionSource === null ? {} : { decision_source: plan.decisionSource }),
  };
  if (planView?.status === "draft" && boardData.raw?.plan) {
    const rawTasks = boardData.raw.plan.tasks;
    let omitted = rawTasks.length > MAX_TASKS;
    const previews: NonNullable<UiSnapshot["plan"]>["draft_tasks"] = [];
    for (const [index, task] of rawTasks.slice(0, MAX_TASKS).entries()) {
      const subject = boundedPreviewText(task.subject, redact, MAX_SUBJECT_CHARS, MAX_SUBJECT_BYTES);
      if (subject.omitted) omitted = true;
      const preview: NonNullable<NonNullable<UiSnapshot["plan"]>["draft_tasks"]>[number] = {
        subject: subject.text || "Task " + (index + 1),
      };
      if (typeof task.key === "string" && task.key.length > 0) {
        const key = boundedPreviewText(task.key, redact, MAX_DRAFT_KEY_CHARS, MAX_DRAFT_KEY_BYTES);
        if (key.omitted) omitted = true;
        if (key.text) preview.key = key.text;
      }
      const deps = Array.isArray(task.blocked_by) ? task.blocked_by : [];
      if (deps.length > MAX_BLOCKED_DEPS) omitted = true;
      const blockedBy: string[] = [];
      for (const dep of deps.slice(0, MAX_BLOCKED_DEPS)) {
        if (typeof dep !== "string") continue;
        const key = boundedPreviewText(dep, redact, MAX_DRAFT_KEY_CHARS, MAX_DRAFT_KEY_BYTES);
        if (key.omitted || !key.text) omitted = true;
        if (key.text) blockedBy.push(key.text);
      }
      if (blockedBy.length > 0) preview.blocked_by = blockedBy;
      const scopes = Array.isArray(task.write_scopes) ? task.write_scopes : [];
      if (scopes.length > MAX_SCOPES_PER_TASK) omitted = true;
      const writeScopes: string[] = [];
      for (const scope of scopes.slice(0, MAX_SCOPES_PER_TASK)) {
        if (typeof scope !== "string") continue;
        const bounded = boundedPreviewText(scope, redact, MAX_SCOPE_CHARS, MAX_SCOPE_BYTES);
        if (bounded.omitted || !bounded.text) omitted = true;
        if (bounded.text) writeScopes.push(bounded.text);
      }
      preview.write_scopes = writeScopes;
      if (task.verify_cmd !== undefined) {
        const verifyCmd = boundedPreviewText(task.verify_cmd, redact, MAX_VERIFY_CMD_CHARS, MAX_VERIFY_CMD_BYTES);
        if (verifyCmd.omitted) omitted = true;
        if (verifyCmd.text) preview.verify_cmd = verifyCmd.text;
      }
      if (task.review_model !== undefined) {
        const reviewModel = boundedPreviewText(task.review_model, redact, MAX_MODEL_CHARS, MAX_MODEL_BYTES);
        if (reviewModel.omitted) omitted = true;
        if (reviewModel.text) preview.review_model = reviewModel.text;
      }
      if (typeof task.max_review_rounds === "number" && Number.isFinite(task.max_review_rounds)) {
        preview.max_review_rounds = Math.max(0, Math.round(task.max_review_rounds));
      }
      previews.push(preview);
    }
    planView.draft_tasks = previews;
    if (omitted) planView.draft_truncated = true;
  }

  // The timeline is derived from already-validated sources and stays outside the
  // board's own clock: a new entry still moves updatedAt, but a quiet board never
  // gains one.
  const events = collectEvents(boardData, activity, visibleSeeds, taskOwnerNode, redact);

  // No wall-clock fallback: an unchanged board must produce an identical
  // snapshot so the UI's polling digest can stay stable.
  const updatedAt =
    latestIso(boardData.updatedAt, activity === null ? null : activity.updatedAt)
    ?? EPOCH_ISO;

  const modelMap = new Map<string, { unknown: boolean; total_tokens: number; cost_usd: number; hasCost: boolean; partial: boolean }>();
  function addModel(alias: string, tokens: number, cost: number | undefined, partial: boolean): void {
    const safeAlias = redactText(alias, redact, MAX_MODEL_ALIAS_LENGTH, MAX_MODEL_ALIAS_LENGTH);
    const key = safeAlias || "未知模型";
    const bucket = modelMap.get(key) ?? { unknown: true, total_tokens: 0, cost_usd: 0, hasCost: false, partial: false };
    bucket.total_tokens += tokens;
    bucket.unknown &&= !safeAlias;
    if (cost !== undefined) {
      bucket.cost_usd += cost;
      bucket.hasCost = true;
    }
    bucket.partial ||= partial;
    modelMap.set(key, bucket);
  }
  let totalTokens = 0;
  let inputTokens = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let totalCostUsd = 0;
  let hasCostEvidence = false;
  // Row costs are a breakdown of the member total. When a member never
  // reported its own cost, positive rows must not make the member-only total
  // look like a confirmed zero.
  let hasUnmemberedPositiveRowCost = false;
  let earliestMs = Number.POSITIVE_INFINITY;
  let latestMs = 0;
  // The synthetic lead can displace a real member from the bounded node list.
  // Account for all retained activity, not only the visible topology.
  for (const seed of seeds) {
    const input = seed.usage?.input_tokens ?? 0;
    const read = seed.usage?.cache_read_tokens ?? 0;
    const write = seed.usage?.cache_write_tokens ?? 0;
    const tokens = input + (seed.usage?.output_tokens ?? 0) + read + write;
    inputTokens += input;
    cacheRead += read;
    cacheWrite += write;
    const cost = seed.costUsd ?? 0;
    if (seed.costUsd !== null) hasCostEvidence = true;
    totalTokens += tokens;
    totalCostUsd += cost;
    if (seed.usageByModel?.length) {
      for (const row of seed.usageByModel) {
        if (row.cost_usd !== undefined) {
          hasCostEvidence = true;
          if (row.cost_usd > 0 && seed.costUsd === null) hasUnmemberedPositiveRowCost = true;
        }
        addModel(row.model_alias, row.total_tokens, row.cost_usd, !row.priced || row.cost_usd === undefined);
      }
    } else if (tokens > 0 || cost > 0) {
      // Before 0.6.3 only a member-level total was persisted.
      addModel(seed.modelAlias ?? seed.modelName ?? seed.kind, tokens, seed.costUsd ?? undefined, cost === 0 && tokens > 0 && seed.costUsd === null);
    }
    if (seed.createdAt !== null) {
      const ms = Date.parse(seed.createdAt);
      if (Number.isFinite(ms)) earliestMs = Math.min(earliestMs, ms);
    }
    if (seed.updatedAt !== null) {
      const ms = Date.parse(seed.updatedAt);
      if (Number.isFinite(ms)) latestMs = Math.max(latestMs, ms);
    }
  }
  totalTokens = Math.min(totalTokens, Number.MAX_SAFE_INTEGER);
  const exactCost = totalCostUsd;
  totalCostUsd = roundCost(totalCostUsd);
  // A positive row cost whose member never reported a total means the member-level
  // subtotal omits known spend. When another member did report a subtotal, mark the
  // total partial so shares fall back to tokens instead of dividing by an incomplete
  // cost sum. Row-only boards still omit their (zero) member subtotal entirely below.
  const costPartial = [...modelMap.values()].some(item => item.partial)
    || (totalCostUsd > 0 && hasUnmemberedPositiveRowCost);
  const byCost = totalCostUsd > 0 && !costPartial;
  const byModel = [...modelMap.entries()]
    .map(([alias, item]): LocalizedModelCostShare => {
      const cost = roundCost(item.cost_usd);
      return {
        alias,
        ...(item.unknown ? { alias_i18n: uiI18n("backend.snapshot.usage.unknownModel") } : {}),
        total_tokens: Math.min(item.total_tokens, Number.MAX_SAFE_INTEGER),
        // Partial and known-cost evidence are independent: a free row merged
        // with an unpriced row of the same alias still has a confirmed $0.
        ...(item.hasCost ? { cost_usd: cost } : {}),
        ...(item.partial ? { cost_partial: true } : {}),
        // Retain the real ratio for painting. Only the presentation rounds the label.
        share_pct: byCost
          ? (item.cost_usd / exactCost) * 100
          : (totalTokens > 0 ? (item.total_tokens / totalTokens) * 100 : 0),
      };
    })
    .sort((a, b) => (byCost ? (b.cost_usd ?? 0) - (a.cost_usd ?? 0) : 0) || b.total_tokens - a.total_tokens);
  const reworkCount = boardData.tasks.reduce(
    (sum, task) => sum + (task.evidence.review_rework_count ?? legacyReworks(task))
      + (task.evidence.verify_total_failures ?? task.verifyFailures ?? 0),
    0,
  );
  const durationMs = Number.isFinite(earliestMs) && latestMs > earliestMs ? latestMs - earliestMs : 0;
  const totals: NonNullable<UiSnapshot["totals"]> = {
    total_tokens: totalTokens,
    // Omit cost entirely when no row or member ever reported one, so an
    // unpriced or not-yet-answered board renders as unknown instead of $0.00.
    // Member-level totals stay authoritative: do not report a zero when only
    // positive row costs exist but their member never reported a cost.
    ...(hasCostEvidence && !(totalCostUsd === 0 && hasUnmemberedPositiveRowCost) ? { cost_usd: totalCostUsd } : {}),
    ...(cacheRead > 0 ? {
      cache_read_tokens: Math.min(cacheRead, Number.MAX_SAFE_INTEGER),
      cache_hit_rate: cacheRead / Math.max(inputTokens + cacheRead, 1),
    } : {}),
    ...(cacheWrite > 0 ? { cache_write_tokens: Math.min(cacheWrite, Number.MAX_SAFE_INTEGER) } : {}),
    ...(byModel.length > 0 ? { by_model: byModel } : {}),
    share_basis: byCost ? "cost" : "tokens",
    ...(costPartial ? { cost_partial: true } : {}),
    ...(durationMs > 0 ? { duration_ms: durationMs } : {}),
    ...(reworkCount > 0 ? { rework_count: reworkCount } : {}),
  };
  const taskStats = summarizeTaskStates(boardData.tasks, nodes);

  const snapshot: UiSnapshot = {
    board_id: boardData.boardId,
    nodes,
    edges,
    tasks: uiTasks,
    task_count: boardData.taskCount,
    events,
    totals,
    all_completed: taskStats.allCompleted && boardData.tasks.length === boardData.taskCount,
    interrupted_count: taskStats.interruptedCount,
    blocked_verify_count: taskStats.blockedVerifyCount,
    blocked_budget_count: taskStats.blockedBudgetCount,
    updatedAt,
    ...(planView === undefined ? {} : { plan: planView }),
  };
  return fitSnapshot(snapshot);
}
