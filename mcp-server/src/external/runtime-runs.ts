import type { AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";
import { activityStateForTool, type ActivityState } from "../activity.js";
import { approvalStatus } from "../approval.js";
import type { TaskBoard } from "../task-board.js";
import type { TurnReasoningEffort } from "./config.js";
import type { ContinueMemberOptions, MessageResult } from "./runtime-contracts.js";
import type { RuntimeDelivery } from "./runtime-delivery.js";
import { errorMessageOf, runtimeError } from "./runtime-errors.js";
import type { RuntimeMembers } from "./runtime-members.js";
import { assistantText, lastAssistantMessage } from "./runtime-messages.js";
import type { RuntimeMetering } from "./runtime-metering.js";
import { boundedText, statusOf } from "./runtime-projection.js";
import type { RuntimeRecovery } from "./runtime-recovery.js";
import type { RuntimeReview } from "./runtime-review.js";
import {
  MAX_ERROR_LENGTH, MAX_JSONL_FIELD_LENGTH, MAX_SUMMARY_LENGTH, collectTaskRefs, memberKilled, memberNotFound, nowIso, userMessage,
  type BoardState, type MemberRecord, type QueuedReworkOrigin,
} from "./runtime-state.js";
import { BUDGET_LIMIT_REASON as BUDGET_REASON, COMPACTION_FAILED_REASON, budgetBlockerHint, budgetBreakdown } from "./runtime-usage.js";
import { MAX_SPAWN_TURNS, MAX_STEER_MESSAGE_LENGTH, normalizeMemberId } from "./runtime-validation.js";

/** Prompt used only when agent.continue() cannot be used on the saved transcript. */
const CONTINUE_FALLBACK_PROMPT =
  "Continue the interrupted work from where you stopped. Re-read your claimed task, stay inside its write_scopes, and report when done.";

interface RuntimeRunsDependencies {
  readonly env: NodeJS.ProcessEnv;
  readonly home: string | undefined;
  readonly members: Pick<RuntimeMembers, "assertOpen" | "beginControl" | "assertControl" | "endControl">;
  readonly delivery: Pick<RuntimeDelivery,
    "prepareReworkForRun" | "consumeQueuedUserMessage" | "acknowledgeAuthorReply" | "prepareRunPrompt"
    | "prepareSteeringSettlement" | "discardTerminalFollowUps">;
  readonly metering: Pick<RuntimeMetering,
    "cancelOverflowRecovery" | "reserveOverflowRecovery" | "budgetErrorText" | "resetPromptWindow"
    | "continuePromptWindow" | "previewPromptGrant" | "applyPromptLimits" | "clearCompactionDeferred">;
  readonly recovery: Pick<RuntimeRecovery, "persistExecutionBeforeRun">;
  readonly review: Pick<RuntimeReview,
    "noteReviewTurnEnd" | "noteReviewToolEnd" | "noteReviewAgentEnd" | "finalizeAutomatedReview" | "queueRunCompletedWake">;
  boardState(board: TaskBoard): BoardState;
  noteActivity(record: MemberRecord, state: ActivityState, tool?: string): void;
  markDirty(state: BoardState): void;
  scheduleActivity(state: BoardState): void;
  notifyWaiters(state: BoardState): void;
  queueWake(record: MemberRecord, kind: "error", text: string): Promise<void>;
  compactAndRetryOverflow(record: MemberRecord): Promise<void>;
}

/** Owns prompt/continuation execution and the task revisions suspended by a run. */
export class RuntimeRuns {
  // Key by record, not member name: another board or a resumed member is a separate generation.
  private readonly runEpochs = new WeakMap<MemberRecord, number>();
  private runEpochCounter = 0;
  private readonly blockingTasks = new WeakMap<MemberRecord, Promise<void>>();
  private readonly suspendedRevisions = new WeakMap<MemberRecord, Map<string, number>>();

  constructor(private readonly deps: RuntimeRunsDependencies) {}

  pendingTaskBlocks(record: MemberRecord): Promise<void> | undefined {
    return this.blockingTasks.get(record);
  }

  captureRunEpoch(record: MemberRecord): number {
    return this.runEpochs.get(record) ?? 0;
  }

  private beginRunEpoch(record: MemberRecord, overflowRetry = false): void {
    const epoch = ++this.runEpochCounter;
    this.deps.delivery.prepareReworkForRun(record, epoch, this.captureRunEpoch(record), overflowRetry);
    this.runEpochs.set(record, epoch);
    delete record.reviewReply;
    this.suspendedRevisions.delete(record);
    this.deps.metering.cancelOverflowRecovery(record);
  }


  /**
   * A deferred block is only valid while the suspension that scheduled it is still
   * current: a continue, kill, or fresh prompt clears the flag or bumps the epoch,
   * so a slow enumeration can never block tasks of a run that already recovered.
   */
  private blockStillWarranted(record: MemberRecord, reason: string, runEpoch?: number): boolean {
    if (record.killed) return false;
    if (record.status === "running") return false;
    if (runEpoch !== undefined && this.captureRunEpoch(record) !== runEpoch) return false;
    if (reason === COMPACTION_FAILED_REASON) return record.compactionFailed;
    if (reason === BUDGET_REASON) return record.budgetReached;
    return true;
  }

  scheduleTaskBlock(record: MemberRecord, reason: string, epoch: number): void {
    const pending = this.blockOwnedTasks(record, reason, epoch).catch(() => undefined);
    this.blockingTasks.set(record, pending);
  }

  /** Blocks every in_progress task this member owns, so nothing looks live. */
  private async blockOwnedTasks(
    record: MemberRecord,
    reason: string = BUDGET_REASON,
    runEpoch?: number,
  ): Promise<void> {
    if (!this.blockStillWarranted(record, reason, runEpoch)) return;
    const revisions = this.suspendedRevisions.get(record) ?? new Map<string, number>();
    this.suspendedRevisions.set(record, revisions);
    let refs: Array<{ readonly id: string; readonly owner: string | null; readonly revision: number }>;
    try {
      refs = await collectTaskRefs(record.board, { status: "in_progress", owner: record.memberId });
    } catch {
      return;
    }
    for (const ref of refs) {
      if (!this.blockStillWarranted(record, reason, runEpoch)) return;
      try {
        const fresh = await record.board.getTask({ taskId: ref.id });
        if (fresh.status !== "in_progress" || fresh.owner !== record.memberId) continue;
        // CAS on the scanned revision, never on the re-read one: a task that moved
        // between scan and re-read belongs to whoever moved it now.
        if (fresh.revision !== ref.revision) continue;
        const paused = await record.board.markTaskBlocked({
          taskId: ref.id,
          reason,
          expectedOwner: record.memberId,
          expectedRevision: ref.revision,
        });
        if (paused) revisions.set(ref.id, paused.revision);
      } catch {
        // The member state already says blocked; one unreachable task must not hide the rest.
      }
    }
  }

  /** Puts tasks resumed for a continue that never started back into blocked state. */
  private async reblockResumedTasks(record: MemberRecord, taskIds: string[]): Promise<void> {
    const revisions = this.suspendedRevisions.get(record);
    if (!revisions) return;
    for (const taskId of taskIds) {
      try {
        const pausedRevision = revisions.get(taskId);
        if (pausedRevision === undefined) continue;
        const restored = await record.board.markTaskBlocked({
          taskId,
          reason: record.compactionFailed ? COMPACTION_FAILED_REASON : BUDGET_REASON,
          expectedOwner: record.memberId,
          expectedRevision: pausedRevision + 1,
        });
        if (restored) revisions.set(taskId, restored.revision);
      } catch {
        // The original start failure is the real error; restore whatever is reachable.
      }
    }
  }

  /** Returns every guarded blocked or interrupted task this member owns to in_progress. */
  async resumeMemberTasks(
    record: MemberRecord,
    statuses: readonly ("blocked" | "interrupted")[],
    reasons: readonly string[],
  ): Promise<string[]> {
    const resumed: string[] = [];
    for (const status of statuses) {
      const revisions = status === "blocked" ? this.suspendedRevisions.get(record) : undefined;
      if (status === "blocked" && !revisions?.size) continue;
      let refs: Array<{ readonly id: string; readonly owner: string | null; readonly revision: number }>;
      try {
        refs = await collectTaskRefs(record.board, { status, owner: record.memberId });
      } catch {
        continue;
      }
      for (const ref of refs) {
        try {
          if (record.killed) return resumed;
          if (revisions && revisions.get(ref.id) !== ref.revision) continue;
          const fresh = await record.board.getTask({ taskId: ref.id });
          if (fresh.status !== status || fresh.owner !== record.memberId) continue;
          // Recheck only that the scanned revision is still current; the CAS below
          // uses the scan revision so a concurrent edit can never be overwritten.
          if (fresh.revision !== ref.revision) continue;
          if (fresh.status_reason === undefined || !reasons.includes(fresh.status_reason)) {
            continue;
          }
          const resumedTask = await record.board.resumeTask({
            taskId: ref.id,
            caller: record.memberId,
            expectedOwner: record.memberId,
            expectedRevision: ref.revision,
            ...(fresh.status_reason === undefined ? {} : { expectedStatusReason: fresh.status_reason }),
          });
          if (resumedTask !== null) resumed.push(ref.id);
        } catch {
          // A task that cannot be resumed stays in its state; continuation still runs.
        }
      }
    }
    return resumed;
  }

  handleAgentEvent(record: MemberRecord, event: AgentEvent): void {
    try {
      switch (event.type) {
        case "agent_start": {
          record.status = "running";
          this.deps.noteActivity(record, "thinking");
          break;
        }
        case "message_end": {
          record.transcript.append([event.message]);
          if (event.message.role === "user") {
            this.deps.delivery.consumeQueuedUserMessage(record, event.message, () => this.captureRunEpoch(record));
          }
          if (event.message.role === "assistant") {
            this.deps.delivery.acknowledgeAuthorReply(record, event.message);
            // Redact the full concatenated text before truncating: a truncated secret
            // fragment would no longer match the redactor's patterns.
            const text = record.redact(assistantText(event.message).trim());
            if (text.length > 0 || record.reviewTaskId !== undefined) {
              record.pendingSummary = boundedText(text, MAX_SUMMARY_LENGTH);
            }
          }
          break;
        }
        case "turn_end": {
          const message = event.message;
          this.deps.review.noteReviewTurnEnd(record, event);
          if (message.role === "assistant" && message.errorMessage !== undefined) {
            record.lastError = boundedText(record.redact(message.errorMessage), MAX_ERROR_LENGTH);
          }
          break;
        }
        case "turn_start": {
          this.deps.noteActivity(record, "thinking");
          break;
        }
        case "tool_execution_start": {
          this.deps.noteActivity(record, activityStateForTool(event.toolName), event.toolName);
          break;
        }
        case "tool_execution_end": {
          this.deps.review.noteReviewToolEnd(record, event);
          this.deps.noteActivity(record, "thinking");
          record.runFile?.append({
            ts: nowIso(),
            member_id: record.memberId,
            event: "tool",
            tool: event.toolName,
            is_error: event.isError,
          });
          break;
        }
        case "agent_end": {
          this.finishRun(record, event.messages);
          break;
        }
        default:
          break;
      }
    } catch {
      // A listener must never break a run.
    }
  }

  private finishRun(record: MemberRecord, messages: readonly AgentMessage[]): void {
    const last = lastAssistantMessage(messages);
    const stopReason = last === null ? "stop" : last.stopReason;
    const turns = record.turnsThisPrompt;
    const runEpoch = this.captureRunEpoch(record);
    this.deps.review.noteReviewAgentEnd(record, last, messages);
    if (record.killed) {
      record.status = "killed";
    } else if (record.compactionFailed) {
      record.status = "blocked";
      record.blockReason = COMPACTION_FAILED_REASON;
    } else if (record.budgetReached) {
      // The budget circuit breaker outranks a natural stop: the work is not done.
      record.status = "blocked";
      record.lastError = boundedText(record.redact(this.deps.metering.budgetErrorText(record)), MAX_ERROR_LENGTH);
    } else if (stopReason === "error" || stopReason === "aborted") {
      record.status = "failed";
      if (last !== null && last.errorMessage !== undefined) {
        record.lastError = boundedText(record.redact(last.errorMessage), MAX_ERROR_LENGTH);
      }
    } else {
      record.status = "idle";
      if (record.pendingSummary.length > 0) {
        // Defensive second pass: pendingSummary is already redacted at capture time.
        record.lastSummary = boundedText(record.redact(record.pendingSummary), MAX_SUMMARY_LENGTH);
      }
    }
    const recovering = this.deps.metering.reserveOverflowRecovery(record);
    // A member that finished its turn cleanly before Lead reaped it is not an error:
    // only a genuine failure or an abort mid-run is reported as one.
    const endedInError = record.status === "failed"
      || stopReason === "error"
      || stopReason === "aborted"
      || (record.killed && stopReason !== "stop");
    this.deps.noteActivity(
      record,
      recovering ? "thinking" : endedInError ? "error" : record.status === "blocked" ? "blocked" : "completed",
    );
    record.pendingSummary = "";
    record.turnLimitNoted = false;
    record.updatedAt = Date.now();
    const line: Record<string, unknown> = {
      ts: nowIso(),
      member_id: record.memberId,
      event: recovering ? "overflow_recovery" : "run_end",
      stop_reason: stopReason,
      turns,
      total_tokens: record.usage.totalTokens,
      prompt_turns: record.turnsThisPrompt,
      prompt_turn_limit: record.promptTurnLimit,
      prompt_total_tokens: record.promptUsage.totalTokens,
      prompt_cost_usd: record.promptUsage.costTotal,
    };
    const budget = budgetBreakdown(record);
    if (budget.exhausted.length > 0) line.budget_dimension = budget.exhausted;
    if (record.lastSummary !== null) line.summary = boundedText(record.lastSummary, MAX_JSONL_FIELD_LENGTH);
    if (record.lastError !== null) line.error = boundedText(record.lastError, MAX_JSONL_FIELD_LENGTH);
    record.runFile?.append(line);
    this.deps.markDirty(record.state);
    this.deps.scheduleActivity(record.state);
    // One-shot reviewers report their task decision, not a second member alert.
    if (record.reviewTaskId !== undefined) return;
    if (record.compactionFailed && !record.killed) {
      this.scheduleTaskBlock(record, COMPACTION_FAILED_REASON, runEpoch);
      void this.deps.queueWake(
        record,
        "error",
        `${COMPACTION_FAILED_REASON}: ${record.memberId} failed automatic context compaction and was paused.`,
      );
    } else if (record.budgetReached && !record.killed) {
      this.scheduleTaskBlock(record, BUDGET_REASON, runEpoch);
      const budget = budgetBreakdown(record);
      // An automatic turn grant cannot reopen an exhausted token/USD window.
      const canAutoContinue = budget.dimensions.every(
        (status) => !status.exhausted || status.dimension === "turns",
      )
        && record.policy.allowLeaderAutoContinue
        && record.autoContinueCount < record.policy.maxAutoContinues
        && record.turnCount + record.policy.continueTurnIncrement <= record.policy.autoContinueMaxTotalTurns
        && approvalStatus(record.state.workspaceRoot, this.deps.env, this.deps.home).mode !== "strict";
      const usedText = budget.dimensions
        .filter((status) => status.exhausted)
        .map((status) => `${status.dimension} ${status.used}/${status.limit}`)
        .join(", ");
      const hints = budget.dimensions.filter((status) => status.exhausted).map(budgetBlockerHint).join("; ");
      const actionHint = canAutoContinue
        ? `Leader may auto-continue (+${record.policy.continueTurnIncrement} turns; ${record.autoContinueCount}/${record.policy.maxAutoContinues} used) via continueMember, or stop.`
        : `Leader can grant budget with team_external_message continue_turns/continue_tokens/continue_cost_usd where measurable, or stop. ${hints}`;
      void this.deps.queueWake(
        record,
        "error",
        `${BUDGET_REASON}: ${record.memberId} exhausted ${usedText}. ${actionHint}`,
      );
    }
  }

  startRun(
    record: MemberRecord, text: string, effort?: TurnReasoningEffort, queued?: AgentMessage[], rework?: QueuedReworkOrigin,
  ): void {
    const agent = record.agent;
    if (agent === null || record.killed) return;
    this.beginRunEpoch(record);
    record.turnEffort = effort ?? record.switchedEffort ?? record.defaultEffort;
    record.relayCount = 0;
    this.deps.metering.resetPromptWindow(record);
    record.status = "running";
    // A new conversation round starts clean: a member that recovered from an
    // earlier failed round must not keep reporting its stale error in status and
    // in the run_end log line of the round that succeeds.
    record.lastError = null;
    record.lastSummary = null;
    record.pendingSummary = "";
    record.updatedAt = Date.now();
    this.deps.noteActivity(record, "thinking");
    const prompt = this.deps.delivery.prepareRunPrompt(record, text, rework);
    try {
      const promise = agent.prompt(queued ?? prompt);
      record.runPromise = promise.then(
        () => this.settleRun(record).catch(() => undefined),
        (error: unknown) => {
          this.handleRunRejection(record, prompt, error);
        },
      );
      this.deps.markDirty(record.state);
      this.deps.scheduleActivity(record.state);
    } catch (error) {
      this.handleRunRejection(record, prompt, error);
    }
  }

  private handleRunRejection(record: MemberRecord, prompt: string | AgentMessage, error: unknown): void {
    const raw = errorMessageOf(error);
    const agent = record.agent;
    if (!record.killed && agent !== null && /already processing/iu.test(raw)) {
      try {
        agent.steer(typeof prompt === "string" ? userMessage(prompt) : prompt);
        record.status = "running";
        this.deps.noteActivity(record, "thinking");
        record.runFile?.append({
          ts: nowIso(),
          member_id: record.memberId,
          event: "steer",
          delivery: "queued_steering",
          reason: "prompt-race",
        });
        return;
      } catch {
        // Fall through to the failure path.
      }
    }
    record.status = record.killed ? "killed" : "failed";
    record.lastError = boundedText(record.redact(raw), MAX_ERROR_LENGTH);
    const recovering = this.deps.metering.reserveOverflowRecovery(record);
    this.deps.noteActivity(record, recovering ? "thinking" : "error");
    record.runPromise = null;
    record.updatedAt = Date.now();
    record.runFile?.append({
      ts: nowIso(),
      member_id: record.memberId,
      event: recovering ? "overflow_recovery" : "failed",
      error: record.lastError,
    });
    this.deps.markDirty(record.state);
    this.deps.scheduleActivity(record.state);
    const settling = this.settleRun(record).catch(() => undefined);
    if (recovering) record.runPromise = settling;
  }

  /** Final agent notification is followed by the transport actually becoming idle. */
  private async settleRun(record: MemberRecord): Promise<void> {
    const agent = record.agent;
    if (record.killed || agent === null || agent.state.isStreaming) return;
    if (record.overflowRecovery === undefined) record.runPromise = null;
    const restartSteering = this.deps.delivery.prepareSteeringSettlement(record, agent);
    if (restartSteering !== undefined) {
      // Evidence before execution: never start a run another runtime cannot see.
      try {
        await this.deps.recovery.persistExecutionBeforeRun(record);
      } catch {
        // Keep the queued messages reserved; the next delivery retries the run.
        this.deps.notifyWaiters(record.state);
        return;
      }
      if (!restartSteering()) this.deps.notifyWaiters(record.state);
      return;
    }
    if (record.reviewTaskId !== undefined) {
      if (record.status !== "idle") await this.deps.delivery.discardTerminalFollowUps(record, agent);
      this.deps.notifyWaiters(record.state);
      await this.deps.review.finalizeAutomatedReview(record);
      return;
    }
    if (record.overflowRecovery !== undefined) {
      await this.deps.compactAndRetryOverflow(record);
      return;
    }
    if (record.status !== "idle") await this.deps.delivery.discardTerminalFollowUps(record, agent);
    this.deps.notifyWaiters(record.state);
    if (record.status === "failed") {
      void this.deps.queueWake(record, "error", record.lastError ?? "External teammate reported an error.");
    } else if (record.status === "idle") {
      void this.deps.review.queueRunCompletedWake(record);
    }
  }

  /**
   * Starts a run that continues the existing transcript. pi-agent-core's
   * agentLoopContinue path (agent.continue()) needs no synthetic user prompt, so
   * a continuation is lossless. Only when the transcript ends with an assistant
   * message — where continue() would throw — a short continuation prompt is used.
   */
  startContinuation(
    record: MemberRecord,
    options?: { readonly preserveTurns?: boolean; readonly turnAllowance?: number },
  ): { mode: "continue" | "prompt" } {
    const agent = record.agent;
    if (agent === null || record.killed) return { mode: "continue" };
    this.beginRunEpoch(record, options?.preserveTurns);
    record.relayCount = 0;
    this.deps.metering.continuePromptWindow(record, options);
    record.status = "running";
    record.lastError = null;
    record.lastSummary = null;
    record.pendingSummary = "";
    record.updatedAt = Date.now();
    this.deps.noteActivity(record, "thinking");
    const messages = agent.state.messages;
    const last = messages[messages.length - 1];
    const canContinue = last !== undefined && (last.role === "user" || last.role === "toolResult");
    const prompt = boundedText(record.redact(CONTINUE_FALLBACK_PROMPT), MAX_STEER_MESSAGE_LENGTH);
    const mode = canContinue ? "continue" : "prompt";
    try {
      const promise = canContinue ? agent.continue() : agent.prompt(prompt);
      record.runPromise = promise.then(
        () => this.settleRun(record).catch(() => undefined),
        (error: unknown) => {
          this.handleRunRejection(record, prompt, error);
        },
      );
      this.deps.markDirty(record.state);
      this.deps.scheduleActivity(record.state);
    } catch (error) {
      this.handleRunRejection(record, prompt, error);
    }
    return { mode };
  }

  /**
   * Lossless continuation after a budget suspension: raises the turn budget,
   * resumes this suspension's blocked revisions and continues the existing
   * transcript through pi-agent-core's `agentLoopContinue` (agent.continue()),
   * which needs no fake user prompt.
   */
  async continueMember(
    board: TaskBoard,
    memberId: string,
    options: ContinueMemberOptions,
  ): Promise<MessageResult> {
    this.deps.members.assertOpen();
    const state = this.deps.boardState(board);
    const id = normalizeMemberId(memberId);
    const record = state.members.get(id);
    if (record === undefined) throw memberNotFound();
    if (record.killed) throw memberKilled(id, record.redact);
    // One continuation per member at a time: racing leader/member calls must not
    // each extend the budget and start a second run.
    const token = this.deps.members.beginControl(record);
    try {
      return await this.continueMemberCommand(state, record, options, token);
    } finally {
      this.deps.members.endControl(record, token);
    }
  }

  private async continueMemberCommand(
    state: BoardState,
    record: MemberRecord,
    options: ContinueMemberOptions,
    token: { readonly token: number },
  ): Promise<MessageResult> {
    const id = record.memberId;
    const setup = record.setupPromise;
    if (setup !== null) {
      try {
        await setup;
      } catch {
        // spawn() already reported the setup failure.
      }
    }
    this.deps.members.assertControl(record, token);
    if (record.killed) throw memberKilled(id, record.redact);
    const agent = record.agent;
    if (agent === null) throw memberKilled(id, record.redact);
    if (agent.state.isStreaming || record.overflowRecovery !== undefined) {
      throw runtimeError(
        "TEAM_CONFLICT",
        "external teammate " + record.redact(id) + " is still running; let it settle before continuing",
        { member_id: record.redact(id), reason: "already-running" },
      );
    }
    const extraTurns = options.extraTurns ?? record.policy.continueTurnIncrement;
    if (record.compactionFailed !== (options.retryCompaction === true)) {
      throw runtimeError("TEAM_CONFLICT", record.compactionFailed
        ? "Context compaction failed. Resolve the cause and explicitly set retry_compaction to retry."
        : "There is no failed compaction to retry.", { reason: record.compactionFailed ? COMPACTION_FAILED_REASON : "not-compaction-blocked" });
    }
    const maxAllowedTurns = Math.max(MAX_SPAWN_TURNS, record.policy.autoContinueMaxTotalTurns);
    if (!Number.isSafeInteger(extraTurns) || extraTurns < 1 || extraTurns > maxAllowedTurns) {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "extraTurns must be an integer between 1 and " + maxAllowedTurns, {
        field: "extraTurns",
      });
    }
    if (options.source === "leader") {
      const approval = approvalStatus(state.workspaceRoot, this.deps.env, this.deps.home);
      if (approval.mode === "strict") {
        throw runtimeError(
          "TEAM_UNAUTHORIZED",
          "Leader auto-continue is disabled in strict approval mode; waiting for manual user confirmation.",
          { reason: "strict_approval_mode" },
        );
      }
      if (!record.policy.allowLeaderAutoContinue) {
        throw runtimeError(
          "TEAM_UNAUTHORIZED",
          "Leader auto-continue is disabled by runtimePolicy.allowLeaderAutoContinue; waiting for manual user confirmation.",
          { reason: "auto_continue_disabled" },
        );
      }
      if (record.autoContinueCount >= record.policy.maxAutoContinues) {
        throw runtimeError(
          "TEAM_UNAUTHORIZED",
          `Leader auto-continue limit reached (${record.autoContinueCount}/${record.policy.maxAutoContinues}); waiting for manual user confirmation.`,
          { reason: "auto_continue_count_limit", auto_continue_count: record.autoContinueCount, max_auto_continues: record.policy.maxAutoContinues },
        );
      }
      if (record.turnCount + extraTurns > record.policy.autoContinueMaxTotalTurns) {
        throw runtimeError(
          "TEAM_UNAUTHORIZED",
          `Leader auto-continue would exceed cumulative turn cap (${record.turnCount + extraTurns} > ${record.policy.autoContinueMaxTotalTurns}); waiting for manual user confirmation.`,
          { reason: "auto_continue_turn_cap", next_max_turns: record.turnCount + extraTurns, cap: record.policy.autoContinueMaxTotalTurns },
        );
      }
    }
    const budgetPreview = this.deps.metering.previewPromptGrant(record, options);
    // Both gates passed: commit the dry-run grant exactly once, then continue.
    const previousLimits = { maxTotalTokens: record.maxTotalTokens, maxCostUsd: record.maxCostUsd };
    const previousAutoContinueCount = record.autoContinueCount;
    const previousCompactionFailed = record.compactionFailed;
    let resumedTasks: string[] = [];
    try {
      await this.blockingTasks.get(record);
      this.deps.members.assertControl(record, token);
      this.deps.metering.applyPromptLimits(record, budgetPreview);
      this.deps.members.assertControl(record, token);
      if (options.source === "leader") record.autoContinueCount += 1;
      record.compactionFailed = false;
      resumedTasks = await this.resumeMemberTasks(record, ["blocked"], [previousCompactionFailed ? COMPACTION_FAILED_REASON : BUDGET_REASON]);
      this.deps.members.assertControl(record, token);
      // Evidence before execution: persist the running snapshot first.
      await this.deps.recovery.persistExecutionBeforeRun(record);
      this.deps.members.assertControl(record, token);
    } catch (error) {
      // A window that cannot be persisted must not open: undo the grant, the task
      // resumptions and the leader counters so the same continue can be retried.
      this.deps.metering.applyPromptLimits(record, previousLimits);
      record.autoContinueCount = previousAutoContinueCount;
      record.compactionFailed = previousCompactionFailed;
      await this.reblockResumedTasks(record, resumedTasks).catch(() => undefined);
      throw error;
    }
    if (options.retryCompaction === true) this.deps.metering.clearCompactionDeferred(record);
    const started = this.startContinuation(record, { turnAllowance: extraTurns });
    record.runFile?.append({
      ts: nowIso(),
      member_id: record.memberId,
      event: "continued",
      extra_turns: extraTurns,
      max_turns: record.promptTurnLimit,
      resumed_tasks: resumedTasks,
      mode: started.mode,
      total_tokens: record.usage.totalTokens,
    });
    this.deps.markDirty(state);
    this.deps.scheduleActivity(state);
    return {
      member_id: record.memberId,
      delivery: "woken",
      status: statusOf(record),
      turn_count: record.turnCount,
    };
  }
}
