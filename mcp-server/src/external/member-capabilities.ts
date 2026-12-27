/**
 * One derivation of "what can the operator actually do with this member right now",
 * used by the MCP App snapshot (ui-tools.ts).
 *
 * P2-10: a live runtime connection is not proof that a member is operable. The
 * capability answer is derived from the member's own live snapshot plus its budget
 * window evidence, never from persisted UI node state.
 *
 * can_continue remains a turn-only grant. The separate can_continue_budget
 * capability requires an explicit operator grant for each exhausted dimension.
 */

// Browser-safe mirror of the model config allowlist (covered by contract tests).
export const MEMBER_TURN_REASONING_EFFORTS = ["off", "low", "medium", "high", "xhigh", "max"] as const;
type TurnReasoningEffort = typeof MEMBER_TURN_REASONING_EFFORTS[number];
type ReasoningEffort = TurnReasoningEffort | "minimal";
const REASONING_EFFORTS: ReadonlySet<unknown> = new Set<ReasoningEffort>(["minimal", ...MEMBER_TURN_REASONING_EFFORTS]);

export function reasoningEffortOf(value: unknown): ReasoningEffort | undefined {
  return REASONING_EFFORTS.has(value) ? value as ReasoningEffort : undefined;
}

export function isMemberTurnEffort(value: unknown): value is TurnReasoningEffort {
  return (MEMBER_TURN_REASONING_EFFORTS as readonly unknown[]).includes(value);
}

export type MemberCapabilityReason =
  | "not_live"
  | "not_blocked"
  | "compaction_failed"
  | "review_blocked"
  | "budget_tokens_requires_lead"
  | "budget_cost_requires_lead"
  | "budget_unknown"
  | "insufficient_evidence"
  | "unsupported_block_reason";

export type MemberBudgetDimension = "turns" | "tokens" | "cost";
export type MemberCostBudgetReason = "unmeasurable" | "exhausted";

/** Display-only evidence bound to the member generation by the snapshot writer. */
export interface MemberRuntimeEvidence {
  runtime_live?: boolean;
  budget_cost_reason?: MemberCostBudgetReason;
  can_continue_budget?: boolean;
  prompt_tokens_used?: number;
  prompt_tokens_limit?: number;
  prompt_cost_used?: number;
  prompt_cost_limit?: number;
  reasoning_effort?: ReasoningEffort;
}

/** One budget dimension as exposed by MemberSnapshot.budget. */
export interface MemberBudgetDimensionEvidence {
  readonly dimension?: string;
  readonly used?: number;
  readonly limit?: number;
  readonly exhausted?: boolean;
  readonly detail?: string;
}

/** The live `MemberSnapshot.budget` shape (runtime-projection.ts). */
export interface MemberBudgetEvidence {
  readonly turns?: MemberBudgetDimensionEvidence;
  readonly tokens?: MemberBudgetDimensionEvidence;
  readonly cost?: MemberBudgetDimensionEvidence;
  readonly exhausted?: readonly string[];
  readonly exceeded?: boolean;
  readonly can_continue?: boolean;
  /** Veto retained when a redacted summary cannot classify a cost blocker. */
  readonly grant_blocked?: true;
}

/** Current prompt window, not the member’s lifetime turn count. */
export interface MemberPromptTurnBudget {
  readonly turns_used?: number;
  readonly max_turns?: number;
}

export type MemberPromptUsageBudget = Readonly<Pick<MemberRuntimeEvidence,
  "prompt_tokens_used" | "prompt_tokens_limit" | "prompt_cost_used" | "prompt_cost_limit">>;

/** Optional evidence from the matching runtime record, never the board's current settings. */
export interface MemberContinuationEvidence {
  /** Lifetime turns, including earlier prompt windows. */
  turn_count?: number;
  /** Leader grants consumed; manual grants do not increment it. */
  auto_continue_count?: number;
  max_auto_continues?: number;
  auto_continue_max_total_turns?: number;
  allow_leader_auto_continue?: boolean;
}

/** A structural superset of the live MemberSnapshot fields this derivation needs. */
export interface MemberCapabilitySource extends MemberPromptTurnBudget, MemberPromptUsageBudget, Readonly<MemberContinuationEvidence> {
  readonly reasoning_effort?: ReasoningEffort;
  readonly member_id: string;
  readonly status: string;
  readonly block_reason?: string | null;
  readonly created_at?: number;
  readonly continue_turn_increment?: number;
  readonly read_only?: boolean;
  readonly budget?: MemberBudgetEvidence | null;
}

export interface MemberCapability extends MemberPromptTurnBudget, MemberPromptUsageBudget, Readonly<MemberContinuationEvidence> {
  readonly reasoning_effort?: ReasoningEffort;
  readonly member_id: string;
  readonly status: string;
  /** A realtime record owned by a running runtime process. */
  readonly live: boolean;
  /** Stringified member createdAt: changes when the record is re-spawned. */
  readonly generation: string;
  readonly can_message: boolean;
  /** True only while a turn-only grant can reopen the block. */
  readonly can_continue: boolean;
  readonly can_continue_budget?: boolean;
  readonly can_continue_reason?: MemberCapabilityReason;
  readonly can_switch_model: boolean;
  readonly can_kill: boolean;
  /** No server-side resume action exists; a disconnected member must be re-dispatched. */
  readonly can_resume: false;
  /** Known exhausted dimensions of the live prompt window (safe subset). */
  readonly budget_exhausted?: readonly MemberBudgetDimension[];
  /** Why the current USD window is blocked, not whether the UI may grant turns. */
  readonly budget_cost_reason?: MemberCostBudgetReason;
  /** Default turn increment a continuation grant adds. */
  readonly continue_turn_increment?: number;
  /** Machine-readable block reason, allowlisted (never free-form text). */
  readonly block_reason?: string;
  readonly read_only?: boolean;
}

const LIVE_STATUSES: ReadonlySet<string> = new Set(["running", "idle", "blocked"]);
const STOPPED_STATUSES: ReadonlySet<string> = new Set(["killed", "failed", "interrupted"]);
const BLOCK_REASONS: ReadonlySet<string> = new Set([
  "budget_limit_reached",
  "compaction_failed",
  "review_failed",
  "review_max_rounds_exceeded",
]);
const DIMENSIONS: readonly MemberBudgetDimension[] = ["turns", "tokens", "cost"];
const DIMENSION_ALIASES: Readonly<Record<string, MemberBudgetDimension>> = {
  turn: "turns",
  turns: "turns",
  token: "tokens",
  tokens: "tokens",
  cost: "cost",
  cost_usd: "cost",
  usd: "cost",
};

export function isLiveMemberStatus(status: string): boolean {
  return LIVE_STATUSES.has(status);
}

function normalizeDimension(value: unknown): MemberBudgetDimension | undefined {
  if (typeof value !== "string") return undefined;
  return DIMENSION_ALIASES[value.trim().toLowerCase()];
}

function exhaustedDimensions(budget: MemberBudgetEvidence | null | undefined): MemberBudgetDimension[] {
  if (budget === null || budget === undefined) return [];
  const found = new Set<MemberBudgetDimension>();
  const declared = Array.isArray(budget.exhausted) ? budget.exhausted : [];
  for (const value of declared) {
    const dimension = normalizeDimension(value);
    if (dimension !== undefined) found.add(dimension);
  }
  for (const dimension of DIMENSIONS) {
    if (budget[dimension]?.exhausted === true) found.add(dimension);
  }
  return DIMENSIONS.filter((dimension) => found.has(dimension));
}

function costBudgetReasonOf(budget: MemberBudgetEvidence): MemberCostBudgetReason | undefined {
  const cost = budget.cost;
  if (budget.exceeded === false || cost?.exhausted === false
    || (cost?.dimension !== undefined && normalizeDimension(cost.dimension) !== "cost")
    || (cost?.exhausted === true && Array.isArray(budget.exhausted)
    && !budget.exhausted.some(dimension => normalizeDimension(dimension) === "cost"))) return undefined;
  const canContinue = budget.can_continue;
  // The runtime uses cost.detail only for an unmeasurable prompt. Do not export it.
  if (typeof cost?.detail === "string" && cost.detail.trim()) return canContinue === true ? undefined : "unmeasurable";
  // Sidecar health carries only the summary flag. When the cost dimension is
  // present, do not infer missing pricing from a flag that could contradict it.
  if (cost === undefined) return canContinue === true ? "exhausted" : canContinue === false ? "unmeasurable" : undefined;
  if (canContinue === false) return undefined;
  const { used, limit } = cost;
  return (cost.exhausted === true || canContinue === true)
    && typeof limit === "number" && Number.isFinite(limit) && limit > 0
    && typeof used === "number" && Number.isFinite(used) && used >= limit ? "exhausted" : undefined;
}

function hasUnmeasurableCostDetail(budget: MemberBudgetEvidence): boolean {
  return typeof budget.cost?.detail === "string" && budget.cost.detail.trim() !== "";
}

/** Keep blockers and confirmed cost meaning when dropping the detailed prompt budget. */
export function memberBudgetSummaryOf(budget: MemberBudgetEvidence): Pick<MemberBudgetEvidence, "exhausted" | "can_continue" | "grant_blocked"> {
  const summary = { exhausted: exhaustedDimensions(budget) };
  if (!summary.exhausted.includes("cost")) {
    return budget.can_continue === undefined ? summary : { ...summary, can_continue: budget.can_continue };
  }
  // A summary-only consumer reads this flag as the kind of cost blocker.
  // Do not let the lossy summary turn contradictory evidence into a reason.
  const reason = costBudgetReasonOf(budget);
  if (reason !== undefined) return { ...summary, can_continue: reason === "exhausted" };
  return budget.can_continue === false || hasUnmeasurableCostDetail(budget)
    ? { ...summary, grant_blocked: true } : summary;
}

function blockReasonOf(source: MemberCapabilitySource): string | undefined {
  const reason = (source.block_reason ?? "").trim();
  return BLOCK_REASONS.has(reason) ? reason : undefined;
}

function continueDecision(
  source: MemberCapabilitySource,
): { readonly allowed: boolean; readonly reason?: MemberCapabilityReason } {
  if (!isLiveMemberStatus(source.status)) return { allowed: false, reason: "not_live" };
  if (source.status !== "blocked") return { allowed: false, reason: "not_blocked" };
  const reason = blockReasonOf(source);
  const rawReason = (source.block_reason ?? "").trim();
  if (reason === "compaction_failed" || rawReason === "compaction_failed") {
    // A turn grant cannot recreate the lost context; the member needs a fresh
    // dispatch or an explicit Lead recovery, not a fake "+turns" button.
    return { allowed: false, reason: "compaction_failed" };
  }
  if (reason?.startsWith("review_") === true || rawReason.startsWith("review_")) {
    return { allowed: false, reason: "review_blocked" };
  }
  if (reason === "budget_limit_reached") {
    const exhausted = exhaustedDimensions(source.budget);
    if (exhausted.includes("cost")) return { allowed: false, reason: "budget_cost_requires_lead" };
    if (exhausted.includes("tokens")) return { allowed: false, reason: "budget_tokens_requires_lead" };
    if (!exhausted.includes("turns")) return { allowed: false, reason: "budget_unknown" };
    // Only the turn window is blocking; the runtime hint must also confirm that a
    // continuation grant can reopen it (unknown USD pricing keeps it false).
    if (source.budget?.can_continue === false) return { allowed: false, reason: "budget_unknown" };
    return { allowed: true };
  }
  if (rawReason.length > 0 && reason === undefined) {
    return { allowed: false, reason: "unsupported_block_reason" };
  }
  // A blocked member without a machine-readable reason is NOT proof that only the
  // turn window ran out: tokens or cost may be exhausted too, and a turn-only
  // grant would then silently overrun the budget. Keep the legacy affordance only
  // when the live budget snapshot proves turn-only exhaustion.
  const legacyExhausted = exhaustedDimensions(source.budget);
  const turnOnly = legacyExhausted.length === 1 && legacyExhausted[0] === "turns";
  if (turnOnly && source.budget?.can_continue !== false) return { allowed: true };
  return { allowed: false, reason: "insufficient_evidence" };
}

function safeTurnCount(value: unknown, minimum: number): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum ? value : undefined;
}

// RuntimePolicyFieldsSchema bounds the Leader count and cap; lifetime turns are not policy-capped.
const CONTINUATION_COUNTERS = [
  ["turn_count", 0, Number.MAX_SAFE_INTEGER],
  ["auto_continue_count", 0, 10],
  ["max_auto_continues", 0, 10],
  ["auto_continue_max_total_turns", 1, 2_000],
] as const;

/** Selects and validates the same five fields at the runtime and UI wire boundaries. */
export function memberContinuationEvidenceOf(value: unknown): MemberContinuationEvidence {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const source = value as Record<keyof MemberContinuationEvidence, unknown>;
  const evidence: MemberContinuationEvidence = {};
  for (const [key, minimum, maximum] of CONTINUATION_COUNTERS) {
    const count = safeTurnCount(source[key], minimum);
    if (count !== undefined && count <= maximum) evidence[key] = count;
  }
  if (typeof source.allow_leader_auto_continue === "boolean") {
    evidence.allow_leader_auto_continue = source.allow_leader_auto_continue;
  }
  return evidence;
}

/** Copies validated live values and drops any fields the current record did not report. */
export function replaceMemberContinuationEvidence(target: MemberContinuationEvidence, evidence?: Readonly<MemberContinuationEvidence>): void {
  for (const [key] of CONTINUATION_COUNTERS) {
    const count = evidence?.[key];
    if (count === undefined) delete target[key];
    else target[key] = count;
  }
  const enabled = evidence?.allow_leader_auto_continue;
  if (enabled === undefined) delete target.allow_leader_auto_continue;
  else target.allow_leader_auto_continue = enabled;
}

export function replaceMemberRuntimeEvidence(target: MemberRuntimeEvidence, capability?: MemberCapability): void {
  if (capability?.live === true) target.runtime_live = true;
  else if (capability && STOPPED_STATUSES.has(capability.status)) target.runtime_live = false;
  else delete target.runtime_live;
  if (capability?.budget_cost_reason === undefined) delete target.budget_cost_reason;
  else target.budget_cost_reason = capability.budget_cost_reason;
  if (capability?.can_continue_budget === true) target.can_continue_budget = true;
  else delete target.can_continue_budget;
  for (const field of ["prompt_tokens_used", "prompt_tokens_limit", "prompt_cost_used", "prompt_cost_limit", "reasoning_effort"] as const) {
    replaceOptionalEvidence(target, field, capability?.[field]);
  }
}

function replaceOptionalEvidence<K extends keyof MemberRuntimeEvidence>(
  target: MemberRuntimeEvidence, key: K, value: MemberRuntimeEvidence[K],
): void {
  if (value === undefined) delete target[key];
  else target[key] = value;
}

/** Normalizes a runtime snapshot or the flat counters carried by runtime control. */
export function promptTurnBudgetOf(source: {
  readonly turns_used?: unknown;
  readonly max_turns?: unknown;
  readonly budget?: MemberBudgetEvidence | null;
}): MemberPromptTurnBudget {
  const turns = source.budget?.turns;
  // Continuation can extend the active limit without changing the configured max_turns.
  const turnsUsed = safeTurnCount(turns?.used ?? source.turns_used, 0);
  const maxTurns = safeTurnCount(turns?.limit ?? source.max_turns, 1);
  return {
    ...(turnsUsed === undefined ? {} : { turns_used: turnsUsed }),
    ...(maxTurns === undefined ? {} : { max_turns: maxTurns }),
  };
}

function safePromptCost(value: unknown, limit: boolean): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && (limit ? value > 0 : value >= 0) ? value : undefined;
}

/** Only numeric totals from the current prompt window cross the UI boundary. */
export function promptUsageBudgetOf(source: {
  readonly budget?: MemberBudgetEvidence | null;
  readonly prompt_tokens_used?: unknown;
  readonly prompt_tokens_limit?: unknown;
  readonly prompt_cost_used?: unknown;
  readonly prompt_cost_limit?: unknown;
}): MemberPromptUsageBudget {
  const tokensUsed = safeTurnCount(source.budget?.tokens?.used ?? source.prompt_tokens_used, 0);
  const tokensLimit = safeTurnCount(source.budget?.tokens?.limit ?? source.prompt_tokens_limit, 1);
  const costUsed = safePromptCost(source.budget?.cost?.used ?? source.prompt_cost_used, false);
  const costLimit = safePromptCost(source.budget?.cost?.limit ?? source.prompt_cost_limit, true);
  return {
    ...(tokensUsed === undefined ? {} : { prompt_tokens_used: tokensUsed }),
    ...(tokensLimit === undefined ? {} : { prompt_tokens_limit: tokensLimit }),
    ...(costUsed === undefined ? {} : { prompt_cost_used: costUsed }),
    ...(costLimit === undefined ? {} : { prompt_cost_limit: costLimit }),
  };
}

/** Pure derivation: no IO, no dependency on runtime internals. */
export function memberCapability(source: MemberCapabilitySource): MemberCapability {
  const status = source.status;
  const live = isLiveMemberStatus(status);
  const decision = continueDecision(source);
  const blockReason = blockReasonOf(source);
  const exhausted = exhaustedDimensions(source.budget);
  const costReason = status === "blocked" && exhausted.includes("cost") && source.budget
    ? costBudgetReasonOf(source.budget) : undefined;
  const canContinueBudget = live && status === "blocked" && blockReason === "budget_limit_reached"
    && (exhausted.includes("tokens") || exhausted.includes("cost"))
    && costReason !== "unmeasurable" && source.budget?.can_continue !== false
    && source.budget?.grant_blocked !== true
    && !(exhausted.includes("cost") && source.budget && hasUnmeasurableCostDetail(source.budget));
  const effort = reasoningEffortOf(source.reasoning_effort);
  return {
    member_id: source.member_id,
    status,
    live,
    generation: typeof source.created_at === "number" ? String(source.created_at) : "",
    can_message: live && status !== "blocked",
    can_continue: decision.allowed,
    ...(decision.allowed || decision.reason === undefined ? {} : { can_continue_reason: decision.reason }),
    can_switch_model: status === "idle" || status === "blocked",
    // runtime.kill() accepts any record this process still holds, whatever its
    // status (a failed/interrupted member can be reaped), so only a member that
    // is already terminal/killed is excluded. A view with no live record never
    // reaches this function as live; the bridge routes it to applyStaleNode.
    can_kill: status !== "killed",
    can_resume: false as const,
    ...promptTurnBudgetOf(source),
    ...promptUsageBudgetOf(source),
    ...(effort === undefined ? {} : { reasoning_effort: effort }),
    ...(canContinueBudget ? { can_continue_budget: true } : {}),
    ...memberContinuationEvidenceOf(source),
    ...(exhausted.length === 0 ? {} : { budget_exhausted: exhausted }),
    ...(costReason === undefined ? {} : { budget_cost_reason: costReason }),
    ...(typeof source.continue_turn_increment === "number"
      ? { continue_turn_increment: source.continue_turn_increment }
      : {}),
    ...(blockReason === undefined ? {} : { block_reason: blockReason }),
    ...(typeof source.read_only === "boolean" ? { read_only: source.read_only } : {}),
  };
}

export function memberCapabilities(sources: readonly MemberCapabilitySource[]): MemberCapability[] {
  return sources.map((source) => memberCapability(source));
}
