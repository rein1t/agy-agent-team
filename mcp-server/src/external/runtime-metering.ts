import { isCliProtocol } from "./cli/protocol-metadata.js";
import type { AgentMessage, AgentTurnContext, AgentTurnDecision, StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { Api, AssistantMessage, AssistantMessageEventStream, Model, TextContent, Usage } from "@earendil-works/pi-ai";
import type { ActivityState } from "../activity.js";
import { compactConversation, computeCompactionThreshold, estimateTranscriptTokens, isContextOverflowError } from "./compaction.js";
import type { ContinueMemberOptions } from "./runtime-contracts.js";
import type { RuntimeDelivery } from "./runtime-delivery.js";
import { errorMessageOf, runtimeError } from "./runtime-errors.js";
import { countToolCalls, redactTranscript } from "./runtime-messages.js";
import { boundedText, costEstimable } from "./runtime-projection.js";
import type { RuntimeRuns } from "./runtime-runs.js";
import { MAX_ERROR_LENGTH, nowIso } from "./runtime-state.js";
import type { BoardState, MemberRecord } from "./runtime-state.js";
import {
  BUDGET_LIMIT_REASON as BUDGET_REASON, COMPACTION_FAILED_REASON, EMPTY_USAGE, addUsage, budgetBlockerHint,
  budgetExceededByTurns, budgetExceededByUsage, budgetStatus, emptyUsageTotals, modelUsageKey,
  nonNegativeFiniteNumber, raisePromptBudget, type ModelUsageBucket,
} from "./runtime-usage.js";
import { optionalPositiveInteger, optionalPositiveNumber } from "./runtime-validation.js";

interface RuntimeMeteringDeps {
  readonly runs: Pick<RuntimeRuns, "captureRunEpoch" | "scheduleTaskBlock">;
  readonly delivery: Pick<RuntimeDelivery, "discardTerminalFollowUps" | "clearReworkSettlement">;
  readonly lifetimeSignal: AbortSignal;
  readonly injectedStreamFn: StreamFn | undefined;
  isClosed(): boolean;
  startContinuation(record: MemberRecord, options: { readonly preserveTurns: true }): void;
  markDirty(state: BoardState): void;
  scheduleActivity(state: BoardState): void;
  noteActivity(record: MemberRecord, state: ActivityState): void;
  notifyWaiters(state: BoardState): void;
  queueWake(record: MemberRecord, kind: "error", text: string): Promise<void>;
}

type PromptLimits = Readonly<Pick<MemberRecord, "maxTotalTokens" | "maxCostUsd">>;

/** A protocol-level failure stream; streamFn must never throw. */
function errorStream(model: Model<Api>, message: string): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const assistant: AssistantMessage = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: EMPTY_USAGE,
    stopReason: "error",
    errorMessage: message.length > 0 ? message : "the provider request failed",
    timestamp: Date.now(),
  };
  stream.push({ type: "error", reason: "error", error: assistant });
  stream.end(assistant);
  return stream;
}

/** Owns prompt accounting and compaction on live board/member records. */
export class RuntimeMetering {
  /** Last automatic compaction that paid for a summary but declined to commit it. */
  readonly compactionDeferred = new WeakMap<MemberRecord, { readonly messageCount: number; readonly estimatedTokens: number }>();
  private readonly deps: RuntimeMeteringDeps;

  constructor(deps: RuntimeMeteringDeps) {
    this.deps = deps;
  }

  resetPromptWindow(record: MemberRecord): void {
    record.turnsThisPrompt = 0;
    record.promptTurnLimit = record.maxTurns;
    // A fresh prompt opens a fresh budget window. Only the window counters reset;
    // member totals and the per-model distribution stay valid for the whole member.
    record.promptUsage = emptyUsageTotals();
    record.overflowRetried = false;
    record.maxTotalTokens = record.configuredMaxTotalTokens;
    record.maxCostUsd = record.configuredMaxCostUsd;
    record.costUnmeasurable = false;
    record.turnLimitNoted = false;
    // A new prompt opens a fresh budget window; continueMember() is only needed
    // when the run ended without a new prompt.
    record.budgetReached = false;
    // Compaction failure is a per-run condition too: a fresh prompt retries it.
    record.compactionFailed = false;
    record.blockReason = null;
  }

  continuePromptWindow(record: MemberRecord, options?: { readonly preserveTurns?: boolean; readonly turnAllowance?: number }): void {
    if (options?.preserveTurns !== true) {
      if (options?.turnAllowance === undefined) {
        // A member resumed from a saved transcript opens a fresh prompt window.
        record.turnsThisPrompt = 0;
        record.promptTurnLimit = record.maxTurns;
      } else {
        // A continuation extends the CURRENT prompt window: the granted allowance is
        // added on top of the turns already spent, so used/limit stay comparable and
        // the same window's token/cost usage is not reset by a turn grant.
        record.promptTurnLimit = record.turnsThisPrompt + options.turnAllowance;
      }
    }
    record.turnLimitNoted = false;
    record.budgetReached = false;
    record.blockReason = null;
  }

  switchModelBudget(record: MemberRecord, resolvedMaxTurns: number): void {
    // The deferred-compaction watermark belongs to the previous model's window.
    this.clearCompactionDeferred(record);
    record.maxTurns = resolvedMaxTurns;
    // Only an unused window may take the new model default. In particular, a
    // blocked window must still show the exhausted turn limit until a grant.
    if (record.turnsThisPrompt === 0 && !record.budgetReached && record.status !== "blocked") {
      record.promptTurnLimit = resolvedMaxTurns;
    }
  }

  previewPromptGrant(record: MemberRecord, options: Pick<ContinueMemberOptions, "extraTokens" | "extraCostUsd">): PromptLimits {
    const grantedTokens = options.extraTokens === undefined
      ? undefined
      : optionalPositiveInteger(options.extraTokens, "extraTokens");
    const grantedCostUsd = options.extraCostUsd === undefined
      ? undefined
      : optionalPositiveNumber(options.extraCostUsd, "extraCostUsd");
    // Dry-run the grant on a copy first: a rejected or still-insufficient grant must
    // never leave a partial ceiling increase behind on the live record.
    const budgetPreview = {
      turnsThisPrompt: record.turnsThisPrompt,
      promptTurnLimit: record.promptTurnLimit,
      promptUsage: record.promptUsage,
      costUnmeasurable: record.costUnmeasurable,
      maxTotalTokens: record.maxTotalTokens,
      maxCostUsd: record.maxCostUsd,
    };
    try {
      if (grantedTokens !== undefined || grantedCostUsd !== undefined) {
        // Extend the CURRENT window; a continuation must never start with a fresh allowance.
        raisePromptBudget(budgetPreview, {
          ...(grantedTokens === undefined ? {} : { tokens: grantedTokens }),
          ...(grantedCostUsd === undefined ? {} : { costUsd: grantedCostUsd }),
        });
      }
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      throw runtimeError("TEAM_INVALID_ARGUMENT", error.message, {
        field: grantedTokens === undefined ? "extraCostUsd" : "extraTokens",
      });
    }
    // A grant only helps when it clears the exhausted dimension. Unmeasurable cost
    // stays blocked even after a USD grant, so the hint points at token/fresh windows.
    const blocked = budgetStatus(budgetPreview).filter((status) => status.dimension !== "turns");
    if (blocked.length > 0) {
      const dimension = blocked[0]!;
      throw runtimeError(
        "TEAM_CONFLICT",
        "external teammate " + record.redact(record.memberId) + " cannot continue: " + budgetBlockerHint(dimension),
        {
          member_id: record.redact(record.memberId),
          reason: BUDGET_REASON,
          dimension: dimension.dimension,
          used: dimension.used,
          limit: dimension.limit,
          ...(dimension.detail === undefined ? {} : { detail: dimension.detail }),
        },
      );
    }
    return { maxTotalTokens: budgetPreview.maxTotalTokens, maxCostUsd: budgetPreview.maxCostUsd };
  }

  applyPromptLimits(record: MemberRecord, limits: PromptLimits): void {
    record.maxTotalTokens = limits.maxTotalTokens;
    record.maxCostUsd = limits.maxCostUsd;
  }

  clearCompactionDeferred(record: MemberRecord): void {
    this.compactionDeferred.delete(record);
  }

  /** Marks the budget circuit breaker as fired and logs it exactly once. */
  markBudgetReached(record: MemberRecord): void {
    if (record.budgetReached) return;
    record.budgetReached = true;
    record.blockReason = BUDGET_REASON;
    const statuses = budgetStatus(record);
    record.runFile?.append({
      ts: nowIso(),
      member_id: record.memberId,
      event: BUDGET_REASON,
      max_turns: record.maxTurns,
      turns: record.turnsThisPrompt,
      total_tokens: record.usage.totalTokens,
      cost_usd: record.usage.costTotal,
      prompt_turns: record.turnsThisPrompt,
      prompt_turn_limit: record.promptTurnLimit,
      prompt_total_tokens: record.promptUsage.totalTokens,
      prompt_cost_usd: record.promptUsage.costTotal,
      ...(statuses.length === 0 ? {} : { dimensions: statuses.map((status) => status.dimension) }),
      ...(record.maxTotalTokens === undefined ? {} : { max_total_tokens: record.maxTotalTokens }),
      ...(record.maxCostUsd === undefined ? {} : { max_cost_usd: record.maxCostUsd }),
    });
  }

  /** Returns (creating on first use) the accounting bucket of one model alias. */
  private usageBucket(record: MemberRecord, modelAlias: string = record.modelAlias, protocol: string = record.protocol): ModelUsageBucket {
    const key = modelUsageKey(protocol, modelAlias);
    let bucket = record.usageByModel.get(key);
    if (bucket === undefined) {
      bucket = { modelAlias, protocol, requests: 0, usage: emptyUsageTotals(), priced: true };
      record.usageByModel.set(key, bucket);
    }
    return bucket;
  }

  /** Counts one provider request before it is sent (compaction calls are paid too). */
  private noteModelRequest(record: MemberRecord): void {
    this.usageBucket(record).requests += 1;
  }

  /**
   * Records one real provider response in both the member total and the per-model
   * window bucket, and remembers when its USD cost cannot be measured.
   */
  private noteModelUsage(
    record: MemberRecord, usage: Usage | undefined,
    source: Pick<MemberRecord, "promptUsage" | "modelAlias" | "protocol" | "config"> = record,
  ): void {
    if (usage === undefined || usage === null) return;
    // A late summary still costs money, charged to the issuing window and model.
    addUsage(record.usage, usage);
    addUsage(source.promptUsage, usage);
    const bucket = this.usageBucket(record, source.modelAlias, source.protocol);
    addUsage(bucket.usage, usage);
    if (isCliProtocol(source.protocol)) return;
    const input = nonNegativeFiniteNumber(usage.input);
    const output = nonNegativeFiniteNumber(usage.output);
    const cacheRead = usage.cacheRead === undefined ? 0 : nonNegativeFiniteNumber(usage.cacheRead);
    const cacheWrite = usage.cacheWrite === undefined ? 0 : nonNegativeFiniteNumber(usage.cacheWrite);
    const totalTokens = nonNegativeFiniteNumber(usage.totalTokens);
    const breakdownValid = input !== null && output !== null && cacheRead !== null && cacheWrite !== null;
    const breakdownSum = breakdownValid ? input + output + cacheRead + cacheWrite : 0;
    const hasPositiveTokens = (totalTokens !== null && totalTokens > 0) || breakdownSum > 0;
    const cost = usage.cost;
    const costTotal = cost !== undefined && cost !== null ? nonNegativeFiniteNumber(cost.total) : null;
    const costValid = costTotal !== null
      && (cost.input === undefined || nonNegativeFiniteNumber(cost.input) !== null)
      && (cost.output === undefined || nonNegativeFiniteNumber(cost.output) !== null)
      && (cost.cacheRead === undefined || nonNegativeFiniteNumber(cost.cacheRead) !== null)
      && (cost.cacheWrite === undefined || nonNegativeFiniteNumber(cost.cacheWrite) !== null);
    const malformedCost = cost !== undefined && !costValid;
    const explicitPricing = source.config.pricing;
    const allRatesZero = explicitPricing !== undefined
      && explicitPricing.input === 0
      && explicitPricing.output === 0
      && explicitPricing.cacheRead === 0
      && explicitPricing.cacheWrite === 0;
    const weightedCost = explicitPricing !== undefined && breakdownValid
      ? input * explicitPricing.input
        + output * explicitPricing.output
        + cacheRead * explicitPricing.cacheRead
        + cacheWrite * explicitPricing.cacheWrite
      : null;
    const expectedZeroCost = explicitPricing !== undefined
      && costValid
      && costTotal === 0
      && breakdownValid
      && totalTokens !== null
      && (allRatesZero || (breakdownSum >= totalTokens && weightedCost === 0));
    if (malformedCost || (hasPositiveTokens && (!costValid || (costTotal === 0 && !expectedZeroCost)))) {
      // model-factory leaves every rate at zero for arbitrary endpoints, so a token
      // count with a zero, missing or malformed cost is unmeasurable unless explicit zero pricing applies.
      if (source.promptUsage === record.promptUsage) record.costUnmeasurable = true;
      bucket.priced = false;
    }
  }

  /** True when the current prompt window must not start another provider request. */
  promptBudgetExhausted(record: MemberRecord): boolean {
    return budgetExceededByTurns(record) || budgetExceededByUsage(record);
  }

  /** Actionable last_error text for a budget pause, covering every exhausted dimension. */
  budgetErrorText(record: MemberRecord): string {
    const statuses = budgetStatus(record);
    if (statuses.length === 0) return `${BUDGET_REASON}: execution suspended after reaching its turn or token budget.`;
    return `${BUDGET_REASON}: ${statuses.map((status) => budgetBlockerHint(status)).join("; ")}`;
  }

  /** Per-turn hook: counts turns, accumulates usage and enforces the per-prompt bound. */
  finishTurn(record: MemberRecord, turn: AgentTurnContext): AgentTurnDecision | undefined {
    record.turnCount += 1;
    record.turnsThisPrompt += 1;
    this.noteModelUsage(record, turn.message.usage);
    record.updatedAt = Date.now();
    record.runFile?.append({
      ts: nowIso(),
      member_id: record.memberId,
      event: "turn",
      turn: record.turnCount,
      prompt_turn: record.turnsThisPrompt,
      model_alias: record.modelAlias,
      protocol: record.protocol,
      stop_reason: turn.message.stopReason,
      tool_calls: countToolCalls(turn.message),
      tool_results: turn.toolResults.length,
      prompt_total_tokens: record.promptUsage.totalTokens,
      prompt_cost_usd: record.promptUsage.costTotal,
      prompt_cost_estimable: !record.costUnmeasurable,
      cumulative_total_tokens: record.usage.totalTokens,
      cumulative_cost_usd: record.usage.costTotal,
      cumulative_cost_estimable: costEstimable(record),
      // Legacy turn readers expect lifetime tokens but current-prompt cost.
      total_tokens: record.usage.totalTokens,
      cost_usd: record.promptUsage.costTotal,
    });
    this.deps.markDirty(record.state);
    if (record.killed) return { action: "end" };
    if (budgetExceededByUsage(record)) {
      this.markBudgetReached(record);
      return { action: "end" };
    }
    if (budgetExceededByTurns(record)) {
      if (!record.turnLimitNoted) {
        record.turnLimitNoted = true;
        record.runFile?.append({
          ts: nowIso(),
          member_id: record.memberId,
          event: "turn_limit",
          max_turns: record.maxTurns,
          prompt_turn_limit: record.promptTurnLimit,
          turns: record.turnsThisPrompt,
        });
      }
      if (countToolCalls(turn.message) > 0 || turn.toolResults.length > 0) {
        // The member is still working when its budget ends: suspend instead of
        // silently reporting idle, so Lead can grant more turns.
        this.markBudgetReached(record);
        return { action: "end" };
      }
      // A natural stop on the last allowed turn: report idle, not blocked.
      return undefined;
    }
    return undefined;
  }

  /** Wraps the provider stream so nothing reaches a provider unredacted, and never throws. */
  wrapStreamFn(record: MemberRecord, authorTurn = false): StreamFn {
    const redact = record.redact;
    return async (model, context, options) => {
      // A replacement window must not outrun the old handoff CAS and Lead notice.
      // This waits only for local settlement, never for a superseded provider call.
      const settlement = record.reworkSettlement;
      if (settlement) {
        const epoch = this.deps.runs.captureRunEpoch(record);
        await settlement;
        if (record.killed || options?.signal?.aborted || this.deps.runs.captureRunEpoch(record) !== epoch) {
          return errorStream(model, "The pending request was cancelled.");
        }
        this.deps.delivery.clearReworkSettlement(record, settlement);
      }
      // Hard gate: once the prompt window is spent, no provider request (including a
      // compaction attempt) may be sent. The agent receives a normal error stream so
      // its own state machine still settles instead of hanging.
      if (this.promptBudgetExhausted(record)) {
        this.markBudgetReached(record);
        return errorStream(model, redact(`${BUDGET_REASON}: execution suspended after reaching its budget limit; no further provider requests were sent.`));
      }
      // Read the provider stream through the record, so an in-place switchModel()
      // takes effect on the very next request without rebuilding the Agent.
      const inner = record.injectedStreamFn ?? this.deps.injectedStreamFn ?? record.streamFn;
      try {
        // Keep the full rationale out of the notice, snapshots and compaction.
        // Bind it to this delivery only, after the queue has drained and the
        // preceding turn has been metered. Never infer provenance from text.
        const delivery = authorTurn ? record.pendingRework : undefined;
        if (delivery?.origin.reviewOutput !== undefined) {
          const { message, origin } = delivery;
          const task = await record.board.getTask({ taskId: origin.taskId });
          if (record.killed || options?.signal?.aborted || record.pendingRework !== delivery ||
              delivery.epoch !== this.deps.runs.captureRunEpoch(record) ||
              task.revision !== origin.revision || task.owner !== record.memberId || task.status !== "in_progress" ||
              !context.messages.includes(message)) {
            return errorStream(model, "Review rework is no longer current. Check the task board.");
          }
          // The saved user message is a historical reference, not a reusable instruction.
          const notice: TextContent = { type: "text", text: `[Review rework ${origin.taskId}@${origin.revision}]\n` +
            "Check ownership and revision via team_task_get before editing. Please fix and re-complete. Full review_output follows:\n" };
          const body: TextContent = { type: "text", text: delivery.origin.reviewOutput };
          context = { ...context, messages: context.messages.map(m => m === message ? { ...message, content: [notice, body] } : m) };
        }
        const sanitized = redactTranscript(context, redact, record.renderedReview ? record.initialMessage : undefined);
        // Use the same request limit for paid compactions and normal turns. Input
        // is an estimate; the provider may meter cached or reasoning tokens differently.
        const estimatedInput = estimateTranscriptTokens(sanitized.messages);
        let output = Math.min(model.maxTokens, options?.maxTokens ?? model.maxTokens);
        if (record.maxTotalTokens !== undefined) {
          output = Math.min(output, record.maxTotalTokens - record.promptUsage.totalTokens - estimatedInput);
        }
        if (record.maxCostUsd !== undefined && model.cost.output > 0) {
          const remaining = (record.maxCostUsd - record.promptUsage.costTotal) * 1_000_000;
          output = Math.min(output, (remaining - estimatedInput * model.cost.input) / model.cost.output);
        }
        if (delivery && (output < 1 || (record.maxCostUsd !== undefined &&
            estimatedInput * model.cost.input > (record.maxCostUsd - record.promptUsage.costTotal) * 1_000_000))) {
          return errorStream(model, "Review rework exceeds the remaining prompt budget.");
        }
        this.noteModelRequest(record);
        const result = inner(model, sanitized, record.maxTotalTokens === undefined && record.maxCostUsd === undefined
          ? options : { ...options, maxTokens: Math.max(1, Math.floor(output)) });
        return Promise.resolve(result).catch((error: unknown) => errorStream(model, redact(errorMessageOf(error))));
      } catch (error) {
        return errorStream(model, redact(errorMessageOf(error)));
      }
    };
  }

  /**
   * Inter-turn automatic context compaction hook (v0.5.0 M1).
   * Runs before each model call (including right after every tool batch).
   * Appends an immutable CompactionEntry to the member's JSONL run file and
   * fails closed (pauses member + wakes Lead) if summarization fails.
   */
  async transformContext(
    record: MemberRecord,
    messages: AgentMessage[],
    signal?: AbortSignal,
  ): Promise<AgentMessage[]> {
    if (record.killed || record.agent === null || isCliProtocol(record.protocol)) return messages;
    const { threshold } = computeCompactionThreshold(record.config.contextWindow, record.policy);
    const estimated = estimateTranscriptTokens(messages);
    if (estimated < threshold) return messages;
    const activeAgent = record.agent;
    const epoch = this.deps.runs.captureRunEpoch(record);
    // Summarization is a real paid request: never start it after the window is spent.
    if (this.promptBudgetExhausted(record)) {
      this.markBudgetReached(record);
      return messages;
    }
    // P2-4: a summary we already paid for was rejected because it did not shrink
    // the transcript. Do not buy the same rejected summary on every turn: wait for
    // both new messages and a meaningful token-growth step before retrying.
    const deferred = this.compactionDeferred.get(record);
    if (deferred !== undefined) {
      const retryGrowth = Math.max(1024, Math.ceil(threshold * 0.1));
      if (messages.length <= deferred.messageCount || estimated - deferred.estimatedTokens < retryGrowth) return messages;
    }

    // Only a paid summary that was rejected for not shrinking the transcript may
    // set the hysteresis watermark. Split-selection early returns never call the
    // provider, so they must leave the next turn free to attempt a valid split.
    let summaryAttempted = false;
    try {
      const result = await compactConversation({
        messages,
        model: record.agent.state.model,
        streamFn: this.wrapStreamFn(record),
        onUsage: usage => {
          summaryAttempted = true;
          this.noteModelUsage(record, usage);
        },
        policy: record.policy,
        redact: record.redact,
        contextWindow: record.config.contextWindow,
        ...(record.lastCompactionSummary !== null ? { previousSummary: record.lastCompactionSummary } : {}),
        modifiedFiles: [...record.modifiedFiles],
        ...(signal === undefined ? {} : { signal }),
      });
      if (record.killed || record.agent !== activeAgent || this.deps.runs.captureRunEpoch(record) !== epoch) return messages;
      if (result === null) {
        // Persist the watermark in memory until the transcript grows enough to
        // justify another paid summarization attempt. Overflow compaction bypasses it.
        if (summaryAttempted) {
          this.compactionDeferred.set(record, { messageCount: messages.length, estimatedTokens: estimated });
        }
        return messages;
      }
      this.compactionDeferred.delete(record);
      record.compactionCount += 1;
      record.lastCompactionSummary = result.entry.summary;
      record.runFile?.append({
        ...result.entry,
        member_id: record.memberId,
        event: "compaction",
      });
      this.deps.markDirty(record.state);
      // Commit the compacted transcript to BOTH live arrays, in place: pi-agent-core's loop
      // keeps its own copy for the running turn, while agent.state.messages is replayed by
      // the next prompt. Returning or assigning a new array left at least one copy on the
      // old history, so the same context was re-summarized every turn and old messages
      // came back on the next prompt (P2-05).
      const compacted = result.messages;
      messages.splice(0, messages.length, ...compacted);
      const stateMessages = record.agent.state.messages;
      if (stateMessages !== messages) stateMessages.splice(0, stateMessages.length, ...compacted);
      return messages;
    } catch (error) {
      if (record.killed || record.agent !== activeAgent || this.deps.runs.captureRunEpoch(record) !== epoch) throw error;
      // Fail-closed: never send an overflowing context silently; pause and wake Lead.
      record.compactionFailed = true;
      record.status = "blocked";
      record.blockReason = COMPACTION_FAILED_REASON;
      record.lastError = boundedText(
        record.redact(`${COMPACTION_FAILED_REASON}: ${errorMessageOf(error)}`),
        MAX_ERROR_LENGTH,
      );
      record.runFile?.append({
        ts: nowIso(),
        member_id: record.memberId,
        event: COMPACTION_FAILED_REASON,
        error: record.lastError,
      });
      throw error;
    }
  }

  cancelOverflowRecovery(record: MemberRecord): void {
    const recovery = record.overflowRecovery;
    delete record.overflowRecovery;
    recovery?.abort();
  }

  reserveOverflowRecovery(record: MemberRecord): boolean {
    if (isCliProtocol(record.protocol)) return false;
    if (record.overflowRecovery !== undefined) return true;
    if (this.deps.isClosed() || record.killed || record.agent === null || record.reviewTaskId !== undefined ||
        record.status !== "failed" || record.budgetReached || record.compactionFailed ||
        record.overflowRetried || !isContextOverflowError(record.lastError ?? undefined)) return false;
    record.overflowRetried = true;
    record.overflowRecovery = new AbortController();
    return true;
  }

  /** One automatic compact-and-retry attempt when the upstream provider reports context overflow. */
  async compactAndRetryOverflow(record: MemberRecord): Promise<void> {
    const agent = record.agent;
    if (this.deps.isClosed() || record.killed || agent === null) return;
    const recovery = record.overflowRecovery ??= new AbortController();
    const signal = AbortSignal.any([this.deps.lifetimeSignal, recovery.signal]);
    const runEpoch = this.deps.runs.captureRunEpoch(record);
    const isCurrent = () => !signal.aborted && !record.killed && record.agent === agent &&
      record.overflowRecovery === recovery && this.deps.runs.captureRunEpoch(record) === runEpoch;
    let reason: typeof BUDGET_REASON | typeof COMPACTION_FAILED_REASON = BUDGET_REASON;
    try {
      if (!this.promptBudgetExhausted(record)) {
        try {
          const { promptUsage, modelAlias, protocol, config } = record;
          const result = await compactConversation({
            messages: agent.state.messages,
            model: agent.state.model,
            streamFn: this.wrapStreamFn(record),
            overflow: true,
            signal,
            onUsage: usage => {
              this.noteModelUsage(record, usage, { promptUsage, modelAlias, protocol, config });
              // A superseded run has no subsequent turn to publish its paid summary.
              if (!this.deps.isClosed() && !isCurrent() && record.state.members.get(record.memberId) === record) {
                this.deps.scheduleActivity(record.state);
              }
            },
            policy: record.policy,
            redact: record.redact,
            contextWindow: record.config.contextWindow,
            ...(record.lastCompactionSummary !== null ? { previousSummary: record.lastCompactionSummary } : {}),
            modifiedFiles: [...record.modifiedFiles],
          });
          if (!isCurrent()) return;
          if (result === null) throw new Error("Transcript could not be split for overflow compaction.");
          this.compactionDeferred.delete(record);
          record.compactionCount += 1;
          record.lastCompactionSummary = result.entry.summary;
          record.runFile?.append({
            ...result.entry,
            member_id: record.memberId,
            event: "compaction",
            trigger: "context_overflow_retry",
          });
          agent.state.messages.splice(0, agent.state.messages.length, ...result.messages);
          // Recheck after paying for the summary; keep the compacted context for a later grant.
          if (!this.promptBudgetExhausted(record)) {
            // Synchronous handoff: the new epoch must not abort or clear its own run.
            delete record.overflowRecovery;
            this.deps.startContinuation(record, { preserveTurns: true });
            return;
          }
        } catch (error) {
          if (!isCurrent()) return;
          reason = COMPACTION_FAILED_REASON;
          record.compactionFailed = true;
          record.lastError = boundedText(record.redact(`${reason}: ${errorMessageOf(error)}`), MAX_ERROR_LENGTH);
        }
      }
      if (reason === BUDGET_REASON) {
        this.markBudgetReached(record);
        record.lastError = boundedText(record.redact(this.budgetErrorText(record)), MAX_ERROR_LENGTH);
      }
      record.status = "blocked";
      record.blockReason = reason;
      // A queued rework keeps its own CAS and Lead alert before the generic block.
      await this.deps.delivery.discardTerminalFollowUps(record, agent);
      if (!isCurrent()) return;
      this.deps.runs.scheduleTaskBlock(record, reason, runEpoch);
      const notice = reason === BUDGET_REASON
        ? `${this.budgetErrorText(record)} (${record.memberId} hit context overflow and its prompt budget is already spent.)`
        : `${COMPACTION_FAILED_REASON}: ${record.memberId} hit context overflow and compaction retry failed.`;
      void this.deps.queueWake(record, "error", notice);
    } finally {
      if (isCurrent()) {
        delete record.overflowRecovery;
        record.runPromise = null;
        this.deps.noteActivity(record, record.status === "blocked" ? "blocked" : "error");
        this.deps.notifyWaiters(record.state);
      }
    }
  }
}
