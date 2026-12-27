/** Pure conversions of live member data into MCP and persisted UI snapshots. */
import {
  MAX_ACTIVITY_LOGS,
  MAX_ACTIVITY_USAGE_MODELS,
  type ActivityLog,
  type ActivityMember,
  type ActivityModelUsage,
  type ActivityState,
} from "../activity.js";
import type { RuntimePolicy } from "../runtime-policy.js";
import type { ExternalProtocol, ReasoningEffort, Redactor, WorkspaceToolName } from "./config.js";
import type { ExecutionSnapshot, ExecutionStatus } from "./execution-registry.js";
import { promptUsageBudgetOf, reasoningEffortOf, type MemberPromptUsageBudget } from "./member-capabilities.js";
import {
  budgetBlockerHint,
  budgetBreakdown,
  usageSnapshot,
  type BudgetDimension,
  type BudgetDimensionStatus,
  type ModelUsageBucket,
  type UsageSnapshot,
  type UsageTotals,
} from "./runtime-usage.js";
import { sliceSurrogateSafe } from "./utf16-slice.js";

const MAX_PATH_LENGTH = 4096;

/** Live state of one external member, as reported over MCP. */
export type ExternalMemberStatus = "running" | "idle" | "blocked" | "interrupted" | "failed" | "killed";

/** Credential-free snapshot of one member. */
export interface MemberSnapshot extends MemberPromptUsageBudget {
  member_id: string;
  model_alias: string;
  readonly reasoning_effort?: ReasoningEffort;
  protocol: ExternalProtocol;
  workspace_path: string;
  workspace_mode: "inherit" | "worktree";
  status: ExternalMemberStatus;
  turn_count: number;
  allowed_tools: WorkspaceToolName[];
  usage: UsageSnapshot;
  last_summary?: string;
  last_error?: string;
  /** True when the member runs under the read-only role lock. */
  read_only?: boolean;
  /** Machine-readable reason while status is "blocked" (for example budget_limit_reached). */
  block_reason?: string;
  /** Effective per-prompt turn limit. */
  max_turns?: number;
  /** Default increment added by continueMember() when extraTurns is omitted. */
  continue_turn_increment?: number;
  /** Number of Leader-initiated auto-continues consumed so far. */
  auto_continue_count?: number;
  /** Maximum Leader-initiated auto-continues allowed by policy. */
  max_auto_continues?: number;
  /** Cumulative turn cap for Leader-initiated auto-continues. */
  auto_continue_max_total_turns?: number;
  /** Whether Leader autonomous continuation is currently enabled by policy. */
  allow_leader_auto_continue?: boolean;
  /** Number of inter-turn context compactions completed for this member. */
  compaction_count?: number;
  /** Member creation time (ms since epoch); stable across snapshots for generation binding. */
  created_at: number;
  /** Usage of the CURRENT prompt window (a new prompt opens a fresh window). */
  prompt_usage: UsageSnapshot;
  /** Live budget of the current prompt window plus continuation hints. */
  budget: MemberBudgetSnapshot;
  /** False when real requests reported tokens but no measurable USD cost. */
  cost_estimable: boolean;
  /** Real per-model request distribution over the member lifetime. */
  usage_by_model?: ActivityModelUsage[];
}

/** One budget dimension as exposed to Leader and UI. */
export interface BudgetDimensionSnapshot {
  dimension: BudgetDimension;
  used: number;
  limit: number;
  exhausted: boolean;
  /** Present when a USD ceiling cannot be verified (unknown pricing). */
  detail?: string;
}

export interface MemberBudgetSnapshot {
  turns: BudgetDimensionSnapshot;
  tokens?: BudgetDimensionSnapshot;
  cost?: BudgetDimensionSnapshot;
  /** Every exhausted dimension of the current prompt window. */
  exhausted: BudgetDimension[];
  exceeded: boolean;
  /** Actionable continuation hints; present only while something is exhausted. */
  hints?: string[];
  /**
   * Whether a continuation grant can reopen this window. Turns and token grants
   * always can; an unverifiable USD ceiling cannot, because the next request would
   * still have no price to check (clear max_cost_usd or keep the member paused).
   */
  can_continue: boolean;
}

/** Result of status() without a member id. */
export interface MemberListSnapshot {
  members: MemberSnapshot[];
}

/** A projection only reads these fields; no board, provider or credential access. */
interface ProjectionSource {
  memberId: string;
  modelAlias: string;
  turnEffort?: ReasoningEffort;
  protocol: ExternalProtocol;
  workspacePath: string;
  workspaceMode: "inherit" | "worktree";
  status: ExternalMemberStatus;
  killed: boolean;
  overflowRecovery?: AbortController;
  agent: { state: { isStreaming: boolean } } | null;
  turnCount: number;
  allowedTools: readonly WorkspaceToolName[];
  usage: UsageTotals;
  promptUsage: UsageTotals;
  turnsThisPrompt: number;
  promptTurnLimit: number;
  maxTotalTokens?: number;
  maxCostUsd?: number;
  costUnmeasurable: boolean;
  usageByModel: ReadonlyMap<string, ModelUsageBucket>;
  redact: Redactor;
  lastSummary: string | null;
  lastError: string | null;
  readOnly: boolean;
  reviewTaskId?: string;
  blockReason: string | null;
  maxTurns: number;
  policy: RuntimePolicy;
  autoContinueCount: number;
  compactionCount: number;
  createdAt: number;
  updatedAt: number;
  activityState: ActivityState;
  activityStateAt: string;
  activityLogs: readonly ActivityLog[];
}

/**
 * Workspace paths are shown to the model and written to metadata, so they pass through
 * the same redactor as every other outward value. Only display copies are redacted;
 * filesystem operations always use the real path.
 */
export function publicWorkspacePath(workspacePath: string, redact: Redactor): string {
  return boundedText(redact(workspacePath), MAX_PATH_LENGTH);
}

export function boundedText(value: string, limit: number): string {
  if (value.length <= limit) return value;
  return sliceSurrogateSafe(value, 0, Math.max(0, limit - 1)) + "\u2026";
}

export function statusOf(record: ProjectionSource): ExternalMemberStatus {
  if (record.killed) return "killed";
  const agent = record.agent;
  if (record.overflowRecovery !== undefined || (agent !== null && agent.state.isStreaming)) return "running";
  return record.status;
}

export function memberSnapshot(record: ProjectionSource): MemberSnapshot {
  const budget = budgetSnapshotOf(record);
  const effort = reasoningEffortOf(record.turnEffort);
  const snapshot: MemberSnapshot = {
    member_id: record.memberId,
    model_alias: record.modelAlias,
    ...(effort === undefined ? {} : { reasoning_effort: effort }),
    protocol: record.protocol,
    workspace_path: publicWorkspacePath(record.workspacePath, record.redact),
    workspace_mode: record.workspaceMode,
    status: statusOf(record),
    turn_count: record.turnCount,
    allowed_tools: record.allowedTools.slice(),
    usage: usageSnapshot(record.usage),
    created_at: record.createdAt,
    prompt_usage: usageSnapshot(record.promptUsage),
    budget,
    ...promptUsageBudgetOf({ budget }),
    cost_estimable: costEstimable(record),
  };
  if (record.lastSummary !== null) snapshot.last_summary = record.lastSummary;
  if (record.lastError !== null) snapshot.last_error = record.lastError;
  if (record.readOnly) snapshot.read_only = true;
  if (record.blockReason !== null) snapshot.block_reason = record.blockReason;
  snapshot.max_turns = record.maxTurns;
  snapshot.continue_turn_increment = record.policy.continueTurnIncrement;
  snapshot.auto_continue_count = record.autoContinueCount;
  snapshot.max_auto_continues = record.policy.maxAutoContinues;
  snapshot.auto_continue_max_total_turns = record.policy.autoContinueMaxTotalTurns;
  snapshot.allow_leader_auto_continue = record.policy.allowLeaderAutoContinue;
  if (record.compactionCount > 0) snapshot.compaction_count = record.compactionCount;
  const usageByModel = modelUsageSnapshot(record.usageByModel);
  if (usageByModel.length > 0) snapshot.usage_by_model = usageByModel;
  return snapshot;
}

export function memberListSnapshot(records: Iterable<ProjectionSource>): MemberListSnapshot {
  const members = [...records]
    .sort((left, right) => {
      if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt;
      return left.memberId < right.memberId ? -1 : left.memberId > right.memberId ? 1 : 0;
    })
    .map(memberSnapshot);
  return { members };
}

function budgetSnapshotOf(record: ProjectionSource): MemberBudgetSnapshot {
  const breakdown = budgetBreakdown(record);
  const hints = breakdown.dimensions.filter((status) => status.exhausted).map(budgetBlockerHint);
  const canContinue = breakdown.dimensions.every(
    (status) => !status.exhausted || status.dimension !== "cost" || status.detail === undefined,
  );
  return {
    turns: budgetDimensionSnapshot(breakdown.turns),
    ...(breakdown.tokens === undefined ? {} : { tokens: budgetDimensionSnapshot(breakdown.tokens) }),
    ...(breakdown.cost === undefined ? {} : { cost: budgetDimensionSnapshot(breakdown.cost) }),
    exhausted: breakdown.exhausted.slice(),
    exceeded: breakdown.exceeded,
    ...(hints.length === 0 ? {} : { hints }),
    can_continue: canContinue,
  };
}

function budgetDimensionSnapshot(status: BudgetDimensionStatus): BudgetDimensionSnapshot {
  return {
    dimension: status.dimension,
    used: status.used,
    limit: status.limit,
    exhausted: status.exhausted,
    ...(status.detail === undefined ? {} : { detail: status.detail }),
  };
}

/** Lifetime pricing confidence: tokens without cost mean the endpoint has no pricing. */
export function costEstimable(record: ProjectionSource): boolean {
  return !record.costUnmeasurable && [...record.usageByModel.values()].every(bucket => bucket.priced);
}

/** Any accounted token is evidence that a priced request produced a measured response. */
function usageHasTokens(usage: UsageTotals): boolean {
  return usage.input > 0 || usage.output > 0 || usage.cacheRead > 0 || usage.cacheWrite > 0 || usage.totalTokens > 0;
}

/**
 * Projects the real per-model request distribution. The tail beyond the display
 * cap is merged into one `other` bucket, so totals keep matching member usage.
 */
export function modelUsageSnapshot(buckets: ReadonlyMap<string, ModelUsageBucket>): ActivityModelUsage[] {
  const sorted = [...buckets.values()].sort((left, right) => right.usage.totalTokens - left.usage.totalTokens);
  if (sorted.length <= MAX_ACTIVITY_USAGE_MODELS) return sorted.map(modelUsageBucketSnapshot);
  const kept = sorted.slice(0, MAX_ACTIVITY_USAGE_MODELS - 1);
  const rest = sorted.slice(MAX_ACTIVITY_USAGE_MODELS - 1);
  const snapshots = kept.map(modelUsageBucketSnapshot);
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
  for (const bucket of rest) {
    const entry = modelUsageBucketSnapshot(bucket);
    other.requests += entry.requests;
    other.input_tokens += entry.input_tokens;
    other.output_tokens += entry.output_tokens;
    other.cache_read_tokens += entry.cache_read_tokens;
    other.cache_write_tokens += entry.cache_write_tokens;
    other.total_tokens += entry.total_tokens;
    other.priced = other.priced && entry.priced;
    if (entry.cost_usd !== undefined) other.cost_usd = (other.cost_usd ?? 0) + entry.cost_usd;
  }
  snapshots.push(other);
  return snapshots;
}

function modelUsageBucketSnapshot(bucket: ModelUsageBucket): ActivityModelUsage {
  const entry: ActivityModelUsage = {
    model_alias: bucket.modelAlias,
    protocol: bucket.protocol,
    requests: bucket.requests,
    input_tokens: bucket.usage.input,
    output_tokens: bucket.usage.output,
    cache_read_tokens: bucket.usage.cacheRead,
    cache_write_tokens: bucket.usage.cacheWrite,
    total_tokens: bucket.usage.totalTokens,
    priced: bucket.priced,
  };
  // A request bucket exists before its response arrives, so priced=true and
  // requests>0 alone are not cost evidence: require positive cost or tokens.
  if (bucket.usage.costTotal > 0 || (bucket.priced && usageHasTokens(bucket.usage))) {
    entry.cost_usd = bucket.usage.costTotal;
  }
  return entry;
}

export function activityMemberOf(record: ProjectionSource): ActivityMember {
  return {
    member_id: record.memberId,
    label: record.memberId,
    kind: "external",
    role: record.reviewTaskId === undefined ? "worker" : "reviewer",
    state: record.activityState,
    state_at: record.activityStateAt,
    created_at: new Date(record.createdAt).toISOString(),
    updated_at: new Date(record.updatedAt).toISOString(),
    logs: record.activityLogs.slice(-MAX_ACTIVITY_LOGS),
    model_alias: record.modelAlias,
    protocol: record.protocol,
    usage: {
      input_tokens: record.usage.input,
      output_tokens: record.usage.output,
      cache_read_tokens: record.usage.cacheRead,
      cache_write_tokens: record.usage.cacheWrite,
    },
    ...(record.usage.costTotal > 0
      || (costEstimable(record) && record.usageByModel.size > 0 && usageHasTokens(record.usage))
      ? { cost_usd: record.usage.costTotal }
      : {}),
    ...(() => {
      const usageByModel = modelUsageSnapshot(record.usageByModel);
      return usageByModel.length > 0 ? { usage_by_model: usageByModel } : {};
    })(),
  };
}

export function mergeActivityMembers(
  existing: readonly ActivityMember[],
  records: Iterable<ProjectionSource>,
  purged: ReadonlyMap<string, number>,
): ActivityMember[] {
  // Preserve entries written by native hooks and other processes, then
  // upsert this process's members and drop members purged by a failed spawn.
  const members = new Map<string, ActivityMember>();
  for (const member of existing) members.set(member.member_id, member);
  for (const record of records) {
    const current = members.get(record.memberId);
    if (current?.created_at && Date.parse(current.created_at) > record.createdAt) continue;
    members.set(record.memberId, activityMemberOf(record));
  }
  for (const [id, created] of purged) {
    const current = members.get(id);
    if (current?.created_at && Date.parse(current.created_at) === created) members.delete(id);
  }
  return [...members.values()];
}

export function statusToExecution(status: ExternalMemberStatus): ExecutionStatus {
  if (status === "killed") return "terminated";
  if (status === "failed") return "failed";
  if (status === "blocked") return "blocked";
  if (status === "idle") return "idle";
  return "running";
}

interface ExecutionProjectionSource {
  readonly memberId: string;
  readonly createdAt: number;
  readonly workspaceMode: ExecutionSnapshot["workspace_mode"];
  readonly readOnly: boolean;
  readonly allowedTools: readonly WorkspaceToolName[];
  readonly maxTurns: number;
  readonly requestedMaxTurns?: number;
  readonly configuredMaxTotalTokens?: number;
  readonly configuredMaxCostUsd?: number;
  readonly autoClaim: boolean;
  readonly workspaceLease: object | null;
  readonly killResult: { readonly workspace_removed: boolean } | null;
  readonly workspacePath: string;
  readonly reviewTaskId?: string;
  readonly reviewTaskRevision?: number;
}

interface ExecutionBoardIdentity {
  readonly key: string;
  readonly boardId: string;
  readonly workspaceRoot: string;
  readonly stateDir: string;
}

interface ExecutionProjectionEvidence {
  readonly schema: ExecutionSnapshot["schema"];
  readonly instanceId: string;
  readonly pid: number;
  readonly heartbeatAt: string;
}

export function executionSnapshotOf(
  record: ExecutionProjectionSource,
  board: ExecutionBoardIdentity,
  status: ExecutionStatus,
  evidence: ExecutionProjectionEvidence,
): ExecutionSnapshot {
  const snapshot: ExecutionSnapshot = {
    schema: evidence.schema,
    board_key: board.key,
    board_id: board.boardId,
    workspace_root: board.workspaceRoot,
    state_root: board.stateDir,
    member_id: record.memberId,
    instance_id: evidence.instanceId,
    pid: evidence.pid,
    generation: record.createdAt,
    status,
    started_at: new Date(record.createdAt).toISOString(),
    heartbeat_at: evidence.heartbeatAt,
    workspace_mode: record.workspaceMode,
    read_only: record.readOnly,
    allowed_tools: [...record.allowedTools],
    max_turns: record.maxTurns,
    ...(record.requestedMaxTurns === undefined ? {} : { requested_max_turns: record.requestedMaxTurns }),
    ...(record.configuredMaxTotalTokens === undefined ? {} : { max_total_tokens: record.configuredMaxTotalTokens }),
    ...(record.configuredMaxCostUsd === undefined ? {} : { max_cost_usd: record.configuredMaxCostUsd }),
    auto_claim: record.autoClaim,
  };
  if (record.workspaceLease !== null || record.killResult?.workspace_removed === false) {
    snapshot.workspace_path = record.workspacePath;
  }
  if (record.reviewTaskId !== undefined) snapshot.review_task_id = record.reviewTaskId;
  if (record.reviewTaskRevision !== undefined) snapshot.review_task_revision = record.reviewTaskRevision;
  return snapshot;
}
