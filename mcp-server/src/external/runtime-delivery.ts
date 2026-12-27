import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { recordActivityMessage } from "../activity.js";
import { isRecord } from "../hooks/shared.js";
import type { TaskBoard } from "../task-board.js";
import { TASK_STATUS_REASONS } from "../types.js";
import type { ReasoningEffort, TurnReasoningEffort } from "./config.js";
import type { MessageMemberArgs, MessageResult } from "./runtime-contracts.js";
import { errorMessageOf, runtimeError } from "./runtime-errors.js";
import { boundedText, statusOf } from "./runtime-projection.js";
import { checkPromptSize, memberKilled, memberNotFound, nowIso, userMessage } from "./runtime-state.js";
import type { BoardState, MemberRecord, QueuedReworkOrigin } from "./runtime-state.js";
import { BUDGET_LIMIT_REASON, COMPACTION_FAILED_REASON as COMPACTION_FAILURE_REASON } from "./runtime-usage.js";
import { MAX_STEER_MESSAGE_LENGTH, normalizeMemberId, validateMessageText, validateTurnEffort } from "./runtime-validation.js";

/** Upper bound of queued (not yet consumed) messages, regardless of delivery mode. */
const MAX_QUEUED_MESSAGES = 16;
/** Upper bound of queued message bytes of both delivery modes together. */
const MAX_QUEUED_MESSAGE_BYTES = 64 * 1024;

interface RuntimeDeliveryDeps {
  openBoard(board: TaskBoard): BoardState;
  hasControl(record: MemberRecord): boolean;
  persistExecutionBeforeRun(record: MemberRecord): Promise<void>;
  startRun(record: MemberRecord, text: string, effort?: TurnReasoningEffort, queued?: AgentMessage[], rework?: QueuedReworkOrigin): void;
  queueWake(record: Pick<MemberRecord, "state" | "memberId" | "redact">, kind: "error", summary: string): Promise<void>;
}

interface SteeringState {
  readonly queued: Set<AgentMessage>;
  readonly effort: WeakMap<AgentMessage, ReasoningEffort>;
}

/** Owns runtime message delivery and its reservations; pi-agent-core owns the transport queues. */
export class RuntimeDelivery {
  private readonly steering = new WeakMap<MemberRecord, SteeringState>();
  private readonly followUpMessages = new WeakMap<MemberRecord, Set<AgentMessage>>();
  private readonly queuedBytes = new WeakMap<MemberRecord, number>();
  private readonly queuedMessageBytes = new WeakMap<AgentMessage, number>();
  /** The original task revision; never inferred from the text of a message. */
  private readonly reworkOrigins = new WeakMap<AgentMessage, QueuedReworkOrigin>();
  private readonly peerCounts = new WeakMap<BoardState, Map<string, number>>();

  constructor(private readonly deps: RuntimeDeliveryDeps) {}

  /** Read-only compatibility views for the runtime queue tests. */
  get followUps(): Pick<WeakMap<MemberRecord, ReadonlySet<AgentMessage>>, "get"> {
    return this.followUpMessages;
  }

  get queuedReworkOrigins(): Pick<WeakMap<AgentMessage, QueuedReworkOrigin>, "get"> {
    return this.reworkOrigins;
  }

  async deliverMessage(
    board: TaskBoard,
    args: MessageMemberArgs,
    source: string,
    reworkOrigin?: QueuedReworkOrigin,
  ): Promise<MessageResult> {
    const state = this.deps.openBoard(board);
    if (!isRecord(args)) {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "message arguments must be an object", { field: "args" });
    }
    const memberId = normalizeMemberId(args.memberId);
    const text = validateMessageText(args.message);
    const effort = validateTurnEffort(args.reasoningEffort);
    const record = state.members.get(memberId);
    if (record === undefined) throw memberNotFound();
    if (record.killed) throw memberKilled(memberId, record.redact);
    const setup = record.setupPromise;
    if (setup !== null) {
      try {
        await setup;
      } catch {
        // spawn() reports the setup failure; the member is gone.
      }
    }
    if (record.killed) throw memberKilled(memberId, record.redact);
    const agent = record.agent;
    if (agent === null) throw memberKilled(memberId, record.redact);
    const redacted = boundedText(record.redact(text), MAX_STEER_MESSAGE_LENGTH);
    // Long rework travels as one follow-up with a short notice and a separate,
    // bounded text block. Charge both even if the author is still streaming.
    const feedback = reworkOrigin?.reviewOutput;
    const deliveryMode = args.deliveryMode === "follow_up" ? "follow_up" : "steering";
    if (agent.state.isStreaming) {
      return this.queueBusyMessage(record, agent, redacted, effort, deliveryMode, source, reworkOrigin);
    }
    if (this.deps.hasControl(record)) throw runtimeError("TEAM_CONFLICT", "A control command is pending; refresh before sending a message.", { reason: "control-in-flight" });
    if (record.compactionFailed || record.budgetReached || statusOf(record) === "blocked") {
      throw runtimeError("TEAM_CONFLICT", "This member is suspended. Check the block reason before continuing.", {
        member_id: record.redact(memberId), reason: record.blockReason ?? "member-blocked", block_reason: record.blockReason,
      });
    }
    checkPromptSize(record, redacted + (feedback ?? ""));
    // Evidence before execution: persist the running snapshot first so another
    // runtime scanning this board never mistakes this run for a zombie.
    await this.deps.persistExecutionBeforeRun(record);
    if (record.killed) throw memberKilled(memberId, record.redact);
    const current = record.agent;
    if (current === null) throw memberKilled(memberId, record.redact);
    // Two idle deliveries may both wait for the evidence write. The second one must
    // queue into the run the first one started instead of starting a second prompt.
    // An overflow recovery only projects as running for waiters: its idle agent
    // cannot consume queued messages. A fresh prompt supersedes and aborts it.
    if (current.state.isStreaming || record.status === "running") {
      return this.queueBusyMessage(record, current, redacted, effort, deliveryMode, source, reworkOrigin);
    }
    if (this.deps.hasControl(record)) throw runtimeError("TEAM_CONFLICT", "A control command is pending; refresh before sending a message.", { reason: "control-in-flight" });
    // An ordinary message must never launder a suspended member back into a run:
    // only an explicit continue (with its approval and grant) may resume these states.
    if (statusOf(record) === "blocked" || record.budgetReached || record.compactionFailed) {
      throw runtimeError(
        "TEAM_CONFLICT",
        "external teammate " + record.redact(memberId) + " is suspended ("
          + (record.blockReason ?? (record.budgetReached ? BUDGET_LIMIT_REASON : COMPACTION_FAILURE_REASON))
          + "); use continue to resume it",
        {
          member_id: record.redact(memberId),
          reason: record.budgetReached ? BUDGET_LIMIT_REASON : record.compactionFailed ? COMPACTION_FAILURE_REASON : "member-blocked",
          ...(record.blockReason === null ? {} : { block_reason: record.blockReason }),
        },
      );
    }
    this.deps.startRun(record, redacted, effort, undefined, reworkOrigin);
    const noted = this.noteMessage(record, source);
    if (source !== "lead") await noted;
    return {
      member_id: memberId,
      delivery: "woken",
      status: statusOf(record),
      turn_count: record.turnCount,
    };
  }

  /**
   * Queues one message into a run that is already in progress. Shared by the streaming
   * path and the post-persist re-check of deliverMessage(), so two concurrent deliveries
   * can never start two prompts on one member.
   */
  private async queueBusyMessage(
    record: MemberRecord,
    agent: Agent,
    redacted: string,
    effort: TurnReasoningEffort | undefined,
    deliveryMode: "steering" | "follow_up",
    source: string,
    reworkOrigin?: QueuedReworkOrigin,
  ): Promise<MessageResult> {
    const message = userMessage(redacted);
    const memberId = record.memberId;
    this.reserveQueueSlot(record, message, redacted + (reworkOrigin?.reviewOutput ?? ""));
    const steering = this.steeringState(record);
    steering.effort.set(message, effort ?? record.switchedEffort ?? record.defaultEffort);
    if (deliveryMode === "follow_up") {
      // Queued until the member would otherwise stop, so it cannot derail work.
      try {
        agent.followUp(message);
        this.followUpQueue(record).add(message);
        if (reworkOrigin !== undefined) this.reworkOrigins.set(message, reworkOrigin);
      } catch (error) {
        steering.effort.delete(message);
        this.releaseQueueSlot(record, message);
        throw error;
      }
      record.runFile?.append({
        ts: nowIso(),
        member_id: memberId,
        event: "steer",
        delivery: "queued_follow_up",
        turn_count: record.turnCount,
      });
      const notedFollowUp = this.noteMessage(record, source);
      if (source !== "lead") await notedFollowUp;
      return {
        member_id: memberId,
        delivery: "queued_follow_up",
        status: "running",
        turn_count: record.turnCount,
      };
    }
    steering.queued.add(message);
    agent.steer(message);
    record.runFile?.append({
      ts: nowIso(),
      member_id: memberId,
      event: "steer",
      delivery: "queued_steering",
      turn_count: record.turnCount,
    });
    const noted = this.noteMessage(record, source);
    if (source !== "lead") await noted;
    return {
      member_id: memberId,
      delivery: "queued_steering",
      status: "running",
      turn_count: record.turnCount,
    };
  }

  /**
   * M2.2: 1-to-1 peer messaging routed directly through deliverMessage(follow_up).
   * Enforces per-task cap (`p2pMaxMessagesPerTask`, default 6) and writes redacted audit trail.
   */
  async routePeerMessage(
    sender: MemberRecord,
    input: { fromMemberId: string; toMemberId: string; message: string; taskId?: string },
  ): Promise<{ delivered: boolean; to_member_id: string; count_for_task: number; max_messages: number }> {
    const state = sender.state;
    const target = state.members.get(input.toMemberId);
    if (!target || target.killed) {
      throw runtimeError("TEAM_EXTERNAL_MEMBER_NOT_FOUND", `Target teammate '${input.toMemberId}' is not active on this board.`);
    }
    const maxMessages = sender.policy.p2pMaxMessagesPerTask;
    const taskKey = input.taskId?.trim() || "_board_p2p";
    let counts = this.peerCounts.get(state);
    if (counts === undefined) {
      counts = new Map();
      this.peerCounts.set(state, counts);
    }
    const currentCount = counts.get(taskKey) ?? 0;
    if (currentCount >= maxMessages) {
      throw runtimeError(
        "TEAM_TASK_BLOCKED",
        `Peer message limit reached for ${taskKey} (${currentCount}/${maxMessages}). Escalate to Lead instead.`,
        { task_id: taskKey, count: currentCount, max_messages: maxMessages },
      );
    }
    counts.set(taskKey, currentCount + 1);
    const cleanBody = sender.redact(input.message);
    const tagged = `[Peer message from ${input.fromMemberId}${input.taskId ? ` on ${input.taskId}` : ""}]\n${cleanBody}`;
    await this.deliverMessage(sender.board, { memberId: input.toMemberId, message: tagged, deliveryMode: "follow_up" }, input.fromMemberId);
    sender.runFile?.append({
      ts: nowIso(),
      member_id: sender.memberId,
      event: "peer_message",
      to_member_id: input.toMemberId,
      ...(input.taskId ? { task_id: input.taskId } : {}),
      count_for_task: currentCount + 1,
      max_messages: maxMessages,
    });
    return {
      delivered: true,
      to_member_id: input.toMemberId,
      count_for_task: currentCount + 1,
      max_messages: maxMessages,
    };
  }

  /** Delivers review rework through the runtime follow-up path, not the peer-chat quota. */
  async deliverReviewRework(
    worker: MemberRecord, taskId: string, revision: number, message: string, reviewOutput?: string,
  ): Promise<void> {
    const evidence = reviewOutput === undefined ? undefined : validateMessageText(worker.redact(reviewOutput));
    await this.deliverMessage(worker.board, {
      memberId: worker.memberId,
      message: evidence === undefined ? `[Review rework ${taskId}]\n${message}` : message,
      deliveryMode: "follow_up",
    }, "review", { taskId, revision, reviewOutput: evidence });
  }

  noteMessage(record: MemberRecord, from: string, to = record.memberId): Promise<void> {
    // A message is not a snapshot: serialize every append with our writes to the
    // same board file so our own process never waits on its own filesystem lock.
    const state = record.state;
    const append = () => recordActivityMessage(state, { from, to }, { redact: record.redact });
    state.activityChain = state.activityChain.then(append, append).then(() => undefined, () => undefined);
    return state.activityChain;
  }

  prepareRunPrompt(record: MemberRecord, text: string, rework?: QueuedReworkOrigin): AgentMessage {
    const notice = record.renderedReview && text === record.initialMessage ? text
      : boundedText(record.redact(text), MAX_STEER_MESSAGE_LENGTH);
    const prompt = userMessage(notice);
    if (rework?.reviewOutput !== undefined) this.reworkOrigins.set(prompt, rework);
    return prompt;
  }

  consumeQueuedUserMessage(record: MemberRecord, message: Extract<Message, { role: "user" }>, captureRunEpoch: () => number): void {
    const effort = this.steering.get(record)?.effort.get(message);
    const origin = this.reworkOrigins.get(message);
    if (origin?.reviewOutput !== undefined) {
      record.pendingRework = { message, origin, epoch: captureRunEpoch() };
    }
    this.dropQueuedMessage(record, message);
    if (effort !== undefined) record.turnEffort = effort;
  }

  acknowledgeAuthorReply(record: MemberRecord, message: AssistantMessage): void {
    if (message.stopReason !== "error" && message.stopReason !== "aborted" && !message.errorMessage) {
      delete record.pendingRework;
    }
  }

  prepareReworkForRun(record: MemberRecord, epoch: number, previousEpoch: number, overflowRetry = false): void {
    const pending = record.pendingRework;
    if (overflowRetry && (!pending || pending.epoch === previousEpoch)) {
      // Only a retry of this window inherits its dequeued and queued handoffs.
      if (pending) pending.epoch = epoch;
    } else if (record.agent) {
      // Detach before a fresh prompt can emit events, even if the summary never returns.
      const dropped = this.detachFollowUps(record, record.agent, "long-rework");
      if (dropped.length) void this.settleDiscardedRework(record, dropped);
    }
  }

  clearReworkSettlement(record: MemberRecord, settlement: Promise<void>): void {
    if (record.reworkSettlement === settlement) delete record.reworkSettlement;
  }

  /**
   * Take the steering snapshot at settlement. For an idle member, the caller
   * must persist run evidence before invoking the synchronous restart.
   */
  prepareSteeringSettlement(record: MemberRecord, agent: Agent): (() => boolean) | undefined {
    const queue = this.steering.get(record)?.queued;
    if (!queue?.size) return undefined;
    const pending = [...queue];
    const clear = () => {
      queue.clear();
      agent.clearSteeringQueue();
      // These messages have not reached the transcript yet.
      for (const message of pending) this.releaseQueueSlot(record, message);
    };
    if (record.status !== "idle") {
      clear();
      return undefined;
    }
    // A message may have arrived after the final steering poll or at the turn cap.
    return () => {
      // Another delivery may have started a prompt while evidence was pending.
      // In that case the Agent still holds these messages: leave them reserved.
      if (record.killed || record.agent === null || statusOf(record) !== "idle") return false;
      clear();
      this.deps.startRun(record, "", undefined, pending);
      return true;
    };
  }

  /**
   * P2-6: a non-idle terminal returns before pi-agent-core drains its follow-up
   * queue. Clear both queue views and release the reserved bytes before any board
   * I/O. Review rework carries its original task revision in metadata; compensate
   * that exact revision and alert Lead instead of silently losing the work item.
   */
  async discardTerminalFollowUps(record: MemberRecord, agent: Agent): Promise<void> {
    const dropped = this.detachFollowUps(record, agent, "all");
    if (dropped.length) await this.settleDiscardedRework(record, dropped);
  }

  /** Drop long handoffs on window replacement, leaving ordinary follow-ups and reservations in order. */
  detachFollowUps(record: MemberRecord, agent: Agent, scope: "all" | "long-rework"): QueuedReworkOrigin[] {
    const origins = new Map<string, QueuedReworkOrigin>();
    if (record.pendingRework) {
      const { origin } = record.pendingRework;
      origins.set(`${origin.taskId}\u0000${origin.revision}`, origin);
      delete record.pendingRework;
    }
    const queue = this.followUpMessages.get(record);
    if (queue?.size) {
      const removed = [...queue].filter(m => scope === "all" || this.reworkOrigins.get(m)?.reviewOutput !== undefined);
      if (removed.length) {
        for (const message of removed) {
          const origin = this.reworkOrigins.get(message);
          if (origin) origins.set(`${origin.taskId}\u0000${origin.revision}`, origin);
          this.steering.get(record)?.effort.delete(message);
          this.dropQueuedMessage(record, message);
        }
        // The SDK has no selective removal API. Retain the original message objects.
        try {
          agent.clearFollowUpQueue();
          for (const message of queue) agent.followUp(message);
        } catch {
          // A disposed transport must not prevent the task CAS and Lead notice.
        }
        if (!queue.size) this.followUpMessages.delete(record);
      }
    }
    return [...origins.values()];
  }

  /** Claim each discarded delivery synchronously. A subsequent kill waits for its CAS. */
  private settleDiscardedRework(record: MemberRecord, origins: Iterable<QueuedReworkOrigin>): Promise<void> {
    const previous = record.reworkSettlement;
    const status = record.status;
    const settle = async () => {
      if (previous) await previous;
      for (const origin of origins) await this.interruptRework(record, origin, status);
    };
    record.reworkSettlement = settle();
    return record.reworkSettlement;
  }

  private async interruptRework(record: MemberRecord, origin: QueuedReworkOrigin, status: string): Promise<void> {
    let compensation: string;
    try {
      const interrupted = await record.board.markTaskInterrupted({
        taskId: origin.taskId,
        expectedRevision: origin.revision,
        expectedOwner: record.memberId,
        reason: TASK_STATUS_REASONS.reviewInterrupted,
      });
      compensation = interrupted === null
        ? "the rework interrupt was not confirmed because the ownership or revision changed"
        : "the task is interrupted";
    } catch (error) {
      compensation = `the rework interrupt could not be confirmed (${errorMessageOf(error)})`;
    }
    await this.deps.queueWake(
      { state: record.state, memberId: record.memberId, redact: record.redact },
      "error",
      `Pending review rework for ${origin.taskId} was discarded when ${record.memberId} ended ${status}; ${compensation}, Lead must check the board.`,
    );
  }

  clearMemberQueue(record: MemberRecord): void {
    this.followUpMessages.delete(record);
    this.queuedBytes.delete(record);
    this.steering.get(record)?.queued.clear();
  }

  pendingQueuedMessages(record: MemberRecord): number {
    return (this.steering.get(record)?.queued.size ?? 0) + (this.followUpMessages.get(record)?.size ?? 0);
  }

  queuedByteCount(record: MemberRecord): number {
    return this.queuedBytes.get(record) ?? 0;
  }

  /** Reserves queue space for one message; throws when either bounded limit is exceeded. */
  private reserveQueueSlot(record: MemberRecord, message: AgentMessage, redacted: string): void {
    if (this.pendingQueuedMessages(record) >= MAX_QUEUED_MESSAGES) {
      throw runtimeError(
        "TEAM_INVALID_ARGUMENT",
        "external teammate " + record.redact(record.memberId) + " already has " + MAX_QUEUED_MESSAGES
          + " queued messages; wait for it to consume them before sending more",
        { member_id: record.redact(record.memberId), reason: "queued_messages", limit: MAX_QUEUED_MESSAGES },
      );
    }
    const bytes = Buffer.byteLength(redacted, "utf8");
    const used = this.queuedByteCount(record);
    if (used + bytes > MAX_QUEUED_MESSAGE_BYTES) {
      throw runtimeError(
        "TEAM_INVALID_ARGUMENT",
        "external teammate " + record.redact(record.memberId) + " has too many queued message bytes ("
          + used + "/" + MAX_QUEUED_MESSAGE_BYTES + "); wait for it to consume them before sending more",
        {
          member_id: record.redact(record.memberId),
          reason: "queued_message_bytes",
          limit: MAX_QUEUED_MESSAGE_BYTES,
          used,
        },
      );
    }
    this.queuedBytes.set(record, used + bytes);
    this.queuedMessageBytes.set(message, bytes);
  }

  private releaseQueueSlot(record: MemberRecord, message: AgentMessage): void {
    const bytes = this.queuedMessageBytes.get(message);
    if (bytes === undefined) return;
    this.queuedMessageBytes.delete(message);
    this.queuedBytes.set(record, Math.max(0, this.queuedByteCount(record) - bytes));
  }

  private followUpQueue(record: MemberRecord): Set<AgentMessage> {
    const existing = this.followUpMessages.get(record);
    if (existing !== undefined) return existing;
    const created = new Set<AgentMessage>();
    this.followUpMessages.set(record, created);
    return created;
  }

  /** A queued message reached the transcript; drop it from both queue accounting paths. */
  private dropQueuedMessage(record: MemberRecord, message: AgentMessage): void {
    this.steering.get(record)?.queued.delete(message);
    this.followUpMessages.get(record)?.delete(message);
    this.reworkOrigins.delete(message);
    this.releaseQueueSlot(record, message);
  }

  private steeringState(record: MemberRecord): SteeringState {
    const existing = this.steering.get(record);
    if (existing !== undefined) return existing;
    const created: SteeringState = { queued: new Set(), effort: new WeakMap() };
    this.steering.set(record, created);
    return created;
  }
}
