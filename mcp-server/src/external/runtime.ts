/**
 * External teammate runtime (SPEC 5.3 / 5.4, Phase 1.5).
 *
 * One ExternalRuntime instance owns every live external teammate of one MCP server
 * process. Each teammate is a real pi-agent-core Agent with its own workspace, its own
 * credential (bound inside the model-factory closure) and a fixed tool set: the
 * authorized workspace tools plus role-appropriate team board tools.
 *
 * Lifecycle
 * - spawn() reserves the member id synchronously, prepares the workspace, builds the
 *   Agent and returns { status: "running" } without waiting for the first provider turn.
 *   The first prompt runs in the background.
 * - message() steers a running member ("queued_steering") or wakes an idle member
 *   ("woken"). An idle member keeps its transcript, so context survives between messages.
 * - status() reports a credential-free snapshot; kill() aborts the current run, waits for
 *   idle, disposes the workspace and keeps the member visible as "killed".
 * - close() aborts every member, disposes every workspace and releases every handle.
 *
 * Restart behavior
 * Members live only in this process. After a restart nothing is resurrected: status()
 * reports only members spawned by the current process, and the activity snapshot is a
 * merged, atomically replaced view that older runs also contributed to. A run record
 * file from an earlier process is never overwritten, so reusing a member name in the
 * same board fails with TEAM_EXTERNAL_MEMBER_EXISTS instead of silently adopting the old
 * record. The provider is never asked to resume a conversation it no longer has, and the
 * runtime never reports a member of a previous process as running.
 *
 * Redaction
 * Role prompts, the initial message, steering messages, every transcript message sent to
 * a provider, every result summary, every error and every persisted metadata field pass
 * through the registry redactor. The app-only transcript stores selected redacted
 * message blocks, never raw provider payloads, headers or transport metadata.
 */
import { isCliProtocol } from "./cli/protocol-metadata.js";
import * as path from "node:path";
import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import { MAX_ACTIVITY_LOGS, boardLeadConversation, updateBoardActivity, type ActivityState } from "../activity.js";
import { isRecord } from "../hooks/shared.js";
import type { TaskBoard } from "../task-board.js";
import { enqueueWake, sanitizeWakeSummary, type WakeInput, type WakeKind } from "../wake-queue.js";
import { loadModelRegistry, type ModelRegistry, type ModelSummary, type Redactor } from "./config.js";
import type {
  ContinueMemberOptions, ExternalRuntimeOptions, KillResult, MessageMemberArgs, MessageResult,
  RecoverInterruptedResult, RecoverReviewResult, ResumeInterruptedMemberArgs, ResumeMemberResult,
  RetryTaskWithModelArgs, RetryTaskWithModelResult, SpawnMemberArgs, SpawnResult, SwitchModelOptions, SwitchModelResult,
  WaitMembersArgs, WaitMembersResult, WakeDispatchFailure,
} from "./runtime-contracts.js";
import { RuntimeDelivery } from "./runtime-delivery.js";
import { errorMessageOf, runtimeError } from "./runtime-errors.js";
import { RuntimeHandover } from "./runtime-handover.js";
import { RuntimeMembers } from "./runtime-members.js";
import { RuntimeMetering } from "./runtime-metering.js";
import { memberListSnapshot, memberSnapshot, mergeActivityMembers, statusOf, type MemberListSnapshot, type MemberSnapshot } from "./runtime-projection.js";
import { RuntimeRecovery } from "./runtime-recovery.js";
import { RuntimeReview } from "./runtime-review.js";
import { RuntimeRuns } from "./runtime-runs.js";
import { EXTERNAL_DIR_NAME, canonicalPath, combineSignals, memberNotFound, toError, type BoardState, type MemberRecord } from "./runtime-state.js";
import { RuntimeTools } from "./runtime-tools.js";
import { normalizeMemberId } from "./runtime-validation.js";
import { MAX_TRANSCRIPT_HISTORY, TranscriptStore, transcriptBeforePage, transcriptPage, transcriptTailPage, type TranscriptPage } from "./transcripts.js";
import { createWebRedactor } from "./web-config.js";

// Preserve the public runtime API for callers importing the existing snapshot types.
export type { ExternalMemberStatus, MemberListSnapshot, MemberSnapshot } from "./runtime-projection.js";
export type { UsageSnapshot } from "./runtime-usage.js";

export type {
  ContinueMemberOptions, ExternalRuntimeOptions, KillResult, MemberNotice, MessageMemberArgs, MessageResult,
  RecoverInterruptedResult, RecoverReviewResult, ResumeInterruptedMemberArgs, ResumeMemberResult,
  RetryTaskWithModelArgs, RetryTaskWithModelResult, SpawnMemberArgs, SpawnResult, SwitchModelOptions, SwitchModelResult,
  WaitMembersArgs, WaitMembersResult, WakeDispatchFailure,
} from "./runtime-contracts.js";

const MAX_POLICY_LENGTH = 64 * 1024;
const MAX_BOARD_WAITERS = 32;
const ACTIVITY_BATCH_MS = 80;
/** Wake dispatches whose queue write failed, kept for the next wait to surface. */
const MAX_WAKE_FAILURES = 16;
/** Options accepted by the ExternalRuntime constructor. */
const RUNTIME_OPTION_KEYS: readonly string[] = ["policyText", "globalConfigPath", "home", "env", "streamFn", "wakeWriter"];
const IDENTITY_REDACT: Redactor = (text: string): string => text;

/**
 * Live external teammate runtime for one MCP server process.
 *
 * The runtime is bound to TaskBoard instances, never to a workspace path alone: two
 * boards of the same workspace never share members, and a member id is unique inside
 * one board only.
 */
export class ExternalRuntime {
  private readonly globalConfigPath: string | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly wakeWriter: (input: WakeInput) => Promise<unknown>;
  private readonly boards = new Map<string, BoardState>();
  private readonly evictedBoards = new WeakSet<TaskBoard>();
  private readonly evictingBoardDirs = new Set<string>();
  private readonly activityTimers = new Map<BoardState, ReturnType<typeof setTimeout>>();
  private activityClosing = false;
  private readonly delivery: RuntimeDelivery;
  private readonly members: RuntimeMembers;
  private readonly metering: RuntimeMetering;
  private readonly runs: RuntimeRuns;
  private readonly review: RuntimeReview;
  private readonly recovery: RuntimeRecovery;
  private readonly handover: RuntimeHandover;

  constructor(options: ExternalRuntimeOptions) {
    if (!isRecord(options)) {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "ExternalRuntime options must be an object", {
        field: "options",
      });
    }
    for (const key of Object.keys(options)) {
      if (!RUNTIME_OPTION_KEYS.includes(key)) {
        throw runtimeError("TEAM_INVALID_ARGUMENT", "ExternalRuntime does not accept the option " + key, {
          option: key,
        });
      }
    }
    const policyText = options.policyText;
    if (typeof policyText !== "string" || policyText.trim().length === 0) {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "policyText must be a non-empty string", { field: "policyText" });
    }
    if (policyText.length > MAX_POLICY_LENGTH) {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "policyText is too long", { field: "policyText" });
    }
    const policy = policyText.trim();
    const globalConfigPath = options.globalConfigPath;
    if (globalConfigPath !== undefined && (typeof globalConfigPath !== "string" || globalConfigPath.length === 0)) {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "globalConfigPath must be a non-empty string", {
        field: "globalConfigPath",
      });
    }
    this.globalConfigPath = globalConfigPath;
    const home = typeof options.home === "string" && options.home.length > 0
      ? options.home
      : globalConfigPath !== undefined
        ? path.dirname(globalConfigPath)
        : undefined;
    const env = options.env;
    if (env !== undefined && (typeof env !== "object" || env === null)) {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "env must be an object", { field: "env" });
    }
    this.env = env === undefined ? { ...process.env } : { ...env };
    const streamFn = options.streamFn;
    if (streamFn !== undefined && typeof streamFn !== "function") {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "streamFn must be a function", { field: "streamFn" });
    }
    if (options.wakeWriter !== undefined && typeof options.wakeWriter !== "function") {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "The wake writer must be a function.");
    }
    this.wakeWriter = options.wakeWriter ?? enqueueWake;

    // A member is assembled from single-purpose owners. Lazy getters resolve the
    // few call-graph cycles after construction; none of the constructors uses them.
    const boardState = (board: TaskBoard) => this.boardState(board);
    const loadRegistry = (state: BoardState, root?: string) => this.loadRegistry(state, root);
    const noteActivity = (record: MemberRecord, state: ActivityState, tool?: string) => this.noteActivity(record, state, tool);
    const markDirty = (state: BoardState) => this.markDirty(state);
    const scheduleActivity = (state: BoardState) => this.scheduleActivity(state);
    const notifyWaiters = (state: BoardState) => this.notifyWaiters(state);
    const queueWake = (record: Parameters<ExternalRuntime["queueWake"]>[0], kind: WakeKind, text: string) =>
      this.queueWake(record, kind, text);

    const delivery: RuntimeDelivery = new RuntimeDelivery({
      openBoard: (board) => {
        members.assertOpen();
        return boardState(board);
      },
      hasControl: (record) => members.hasControl(record),
      persistExecutionBeforeRun: (record): Promise<void> => recovery.persistExecutionBeforeRun(record),
      startRun: (...args) => runs.startRun(...args),
      queueWake,
    });
    const tools = new RuntimeTools({
      env: this.env,
      markBudgetReached: (record) => metering.markBudgetReached(record),
      noteActivity,
      activityChanged: (state) => {
        markDirty(state);
        scheduleActivity(state);
      },
      onTaskCompleted: (...args) => review.onTaskCompleted(...args),
      routePeerMessage: (...args) => delivery.routePeerMessage(...args),
      noteMessage: (...args) => delivery.noteMessage(...args),
      notifyWaiters,
      queueWake,
    });
    const members: RuntimeMembers = new RuntimeMembers({
      boards: this.boards,
      env: this.env,
      home,
      policyText: policy,
      tools,
      delivery,
      get metering(): RuntimeMetering { return metering; },
      get runs(): RuntimeRuns { return runs; },
      get recovery(): RuntimeRecovery { return recovery; },
      get review(): RuntimeReview { return review; },
      get handover(): RuntimeHandover { return handover; },
      boardState,
      loadRegistry,
      noteActivity,
      batchActivity: (state) => this.batchActivity(state),
      markDirty,
      flushActivity: (state) => this.flushActivity(state),
      notifyWaiters,
      queueWake,
    });
    const metering = new RuntimeMetering({
      get runs(): RuntimeRuns { return runs; },
      delivery,
      lifetimeSignal: members.lifetimeSignal,
      injectedStreamFn: streamFn,
      isClosed: () => members.isClosed(),
      startContinuation: (record, options) => this.startContinuation(record, options),
      markDirty: (state) => {
        markDirty(state);
        // A metered turn is a usage checkpoint, not a transient activity
        // event. Publish its usage along with any pending activity batch.
        if (this.activityTimers.has(state)) void this.flushActivity(state);
      },
      scheduleActivity,
      noteActivity,
      notifyWaiters,
      queueWake,
    });
    const runs = new RuntimeRuns({
      env: this.env,
      home,
      members,
      delivery,
      metering,
      get recovery(): RuntimeRecovery { return recovery; },
      get review(): RuntimeReview { return review; },
      boardState,
      noteActivity,
      markDirty,
      scheduleActivity,
      notifyWaiters,
      queueWake,
      compactAndRetryOverflow: (record) => this.compactAndRetryOverflow(record),
    });
    const review: RuntimeReview = new RuntimeReview({
      delivery,
      members,
      runs,
      get recovery(): RuntimeRecovery { return recovery; },
      queueWake,
      deliverReviewRework: (...args) => this.deliverReviewRework(...args),
      retireReviewer: (record) => this.retireReviewer(record),
    });
    const recovery: RuntimeRecovery = new RuntimeRecovery({
      boards: this.boards,
      env: this.env,
      home,
      boardState,
      loadRegistry,
      members,
      review,
      queueWake,
    });
    const handover = new RuntimeHandover({
      boards: this.boards,
      assertOpen: () => members.assertOpen(),
      boardState,
      loadRegistry,
      recovery,
      stopPreviousOwner: (record) => members.stopPreviousOwner(record),
      spawn: (board, args, signal) => this.spawn(board, args, signal),
    });

    this.delivery = delivery;
    this.members = members;
    this.metering = metering;
    this.runs = runs;
    this.review = review;
    this.recovery = recovery;
    this.handover = handover;
  }

  /** Lists the configured external models; never includes a credential. */
  listModels(board: TaskBoard): ModelSummary[] {
    this.members.assertOpen();
    const state = this.boardState(board);
    try {
      const registry = this.loadRegistry(state);
      return registry.listModels().filter((model) => [model.model_alias, model.model_id, model.endpoint_origin]
        .every((value) => state.redact(value) === value));
    } catch (error) {
      throw toError(error, state.redact);
    }
  }

  /**
   * Reserves a member id, prepares its workspace and starts its first turn in the
   * background. Resolves as soon as the member is live and running.
   */
  spawn(board: TaskBoard, args: SpawnMemberArgs, signal?: AbortSignal): Promise<SpawnResult> {
    return this.members.spawn(board, args, signal);
  }

  /** Delivers a message: queue while a turn runs or start a new prompt. */
  async message(board: TaskBoard, args: MessageMemberArgs): Promise<MessageResult> {
    return this.delivery.deliverMessage(board, args, "lead");
  }

  /** Returns one member snapshot, or the list of members of this board. */
  async status(board: TaskBoard, memberId?: string): Promise<MemberSnapshot | MemberListSnapshot> {
    this.members.assertOpen();
    const state = this.boardState(board);
    await this.flushActivity(state);
    if (memberId === undefined) {
      return memberListSnapshot(state.members.values());
    }
    const id = normalizeMemberId(memberId);
    const record = state.members.get(id);
    if (record === undefined) throw memberNotFound();
    return memberSnapshot(record);
  }

  /**
   * Read-only view of the wake writes that failed and the Lead notices that
   * were dropped since the last wait. A caller must not short-circuit a wait on
   * consumer health alone while these are pending: a heartbeat proves the
   * consumer reads the queue, not that every wake reached it. Reading does not
   * clear them; the next wait reports and clears them.
   */
  wakeAlerts(board: TaskBoard): { wake_failures: WakeDispatchFailure[]; notices_dropped: number } {
    this.members.assertOpen();
    const state = this.boardState(board);
    return {
      wake_failures: state.wakeFailures.map((failure) => ({ ...failure })),
      notices_dropped: state.noticesDropped,
    };
  }

  private canReadLiveTranscript(record: MemberRecord | undefined): record is MemberRecord & { agent: Agent } {
    if (isCliProtocol(record?.protocol) || record?.transcriptDiverged === true) return false;
    // A context summary or a reconstructed prompt has no transcript index. Once
    // the model history diverges from the journal, use its actual stable cursors
    // even while streaming. The journal read flushes completed turns first.
    return record?.agent?.state.isStreaming === true && record.transcriptBase === 0
      && record.compactionCount === 0 && record.agent.state.messages.length < MAX_TRANSCRIPT_HISTORY;
  }

  async memberTranscript(board: TaskBoard, memberId: string, afterIndex?: number, limit?: number): Promise<TranscriptPage> {
    this.members.assertOpen();
    const state = this.boardState(board);
    const id = normalizeMemberId(memberId);
    const record = state.members.get(id);
    if (record === undefined) this.loadRegistry(state);
    const redact = record?.redact ?? state.redact;
    if (this.canReadLiveTranscript(record)) {
      // Pi inserts the internal system policy without a message_end event; keep
      // it private and exclude it from the cursor shared with the append journal.
      return transcriptPage(record.agent.state.messages.filter((message) => message.role !== "system"), redact, afterIndex, limit, record.transcriptBase);
    }
    const store = record?.transcript ?? new TranscriptStore(state.workspaceRoot, state.boardId, id, redact, state.stateDir);
    return store.read(afterIndex, limit);
  }

  /** The newest window of a transcript; a fresh view loads this before it loads anything older. */
  async memberTranscriptTail(board: TaskBoard, memberId: string, limit?: number): Promise<TranscriptPage> {
    this.members.assertOpen();
    const state = this.boardState(board);
    const id = normalizeMemberId(memberId);
    const record = state.members.get(id);
    if (record === undefined) this.loadRegistry(state);
    const redact = record?.redact ?? state.redact;
    if (this.canReadLiveTranscript(record)) {
      // The live agent holds the newest messages; the journal is a step behind.
      return transcriptTailPage(record.agent.state.messages.filter((message) => message.role !== "system"), redact, limit, record.transcriptBase);
    }
    const store = record?.transcript ?? new TranscriptStore(state.workspaceRoot, state.boardId, id, redact, state.stateDir);
    return store.readTail(limit);
  }

  /** The window just before beforeIndex, so a view can walk backwards through the transcript. */
  async memberTranscriptBefore(board: TaskBoard, memberId: string, beforeIndex: number, limit?: number): Promise<TranscriptPage> {
    this.members.assertOpen();
    const state = this.boardState(board);
    const id = normalizeMemberId(memberId);
    const record = state.members.get(id);
    if (record === undefined) this.loadRegistry(state);
    const redact = record?.redact ?? state.redact;
    const store = record?.transcript ?? new TranscriptStore(state.workspaceRoot, state.boardId, id, redact, state.stateDir);
    if (this.canReadLiveTranscript(record) && beforeIndex > record.transcriptBase) {
      return transcriptBeforePage(record.agent.state.messages.filter((message) => message.role !== "system"), redact, beforeIndex, limit, record.transcriptBase);
    }
    return store.readBefore(beforeIndex, limit);
  }

  /** One notification subscription and one deadline; no status polling. */
  async wait(board: TaskBoard, args: WaitMembersArgs = {}, signal?: AbortSignal): Promise<WaitMembersResult> {
    this.members.assertOpen();
    const state = this.boardState(board);
    const mode = args.mode ?? "any";
    const seconds = args.timeoutSeconds ?? 120;
    if ((mode !== "any" && mode !== "all") || !Number.isInteger(seconds) || seconds < 1 || seconds > 170) {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "Invalid wait mode or timeout; specify 1–170 seconds.");
    }
    if (args.memberIds !== undefined && (!Array.isArray(args.memberIds) || args.memberIds.length === 0 || args.memberIds.length > 128)) {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "member_ids must identify 1–128 external teammates.");
    }
    const records = args.memberIds === undefined ? [...state.members.values()]
      : [...new Set(args.memberIds.map(normalizeMemberId))].map((id) => {
          const record = state.members.get(id);
          if (record === undefined) throw memberNotFound();
          return record;
        });
    const active = records.filter((record) => statusOf(record) === "running");
    const watched = args.memberIds === undefined && active.length > 0 ? active : records;
    const messageTargets = new Set(records.map((record) => record.memberId));
    const abort = combineSignals(this.members.lifetimeSignal, signal);
    if (state.waiters.size >= MAX_BOARD_WAITERS) {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "Too many concurrent waits on this team board.");
    }
    return new Promise((resolve, reject) => {
      const cleanUp = () => {
        clearTimeout(timer);
        abort.removeEventListener("abort", cancel);
        state.waiters.delete(check);
      };
      const finish = (reason: WaitMembersResult["reason"]) => {
        cleanUp();
        const messages = state.notices.filter((notice) => messageTargets.has(notice.member_id));
        state.notices = state.notices.filter((notice) => !messageTargets.has(notice.member_id));
        const wakeFailures = state.wakeFailures;
        state.wakeFailures = [];
        const dropped = state.noticesDropped;
        state.noticesDropped = 0;
        resolve({
          reason,
          members: records.map(memberSnapshot),
          messages,
          ...(wakeFailures.length === 0 ? {} : { wake_failures: wakeFailures }),
          ...(dropped === 0 ? {} : { notices_dropped: dropped }),
        });
      };
      const cancel = () => {
        cleanUp();
        reject(runtimeError("TEAM_INVALID_ARGUMENT", "The external teammate wait was cancelled."));
      };
      const check = () => {
        const settled = (record: MemberRecord) => statusOf(record) !== "running";
        if (watched.length === 0 || (mode === "all" ? watched.every(settled) : watched.some(settled))) return finish("ready");
        if (mode === "any" && state.notices.some((notice) => messageTargets.has(notice.member_id))) finish("message");
      };
      const timer = setTimeout(() => finish("timeout"), seconds * 1_000);
      timer.unref();
      if (abort.aborted) return cancel();
      abort.addEventListener("abort", cancel, { once: true });
      state.waiters.add(check);
      check();
    });
  }

  /** Synchronous by design: pin the displayed generation until the control takes its record. */
  assertMemberGeneration(board: TaskBoard, memberId: string, expectedCreatedAt: number): void {
    this.members.assertOpen();
    const record = this.boardState(board).members.get(normalizeMemberId(memberId));
    if (!record || record.createdAt !== expectedCreatedAt) {
      throw runtimeError("TEAM_CONFLICT", "成员实例已更换，请刷新后重新确认操作。");
    }
  }

  /** Aborts a member, settles its pending work and disposes its workspace. */
  async kill(board: TaskBoard, memberId: string): Promise<KillResult> {
    this.members.assertOpen();
    const state = this.boardState(board);
    const [result] = await Promise.all([this.members.kill(board, memberId), this.flushActivity(state)]);
    return result;
  }

  /** All held worktrees, including paused/idle members and borrowed reviewer roots. */
  activeWorktreePaths(workspaceRoot: string): string[] {
    return this.handover.activeWorktreePaths(workspaceRoot);
  }

  /** Lowercase board ids of this workspace that still host a running external member. */
  activeBoardIdsForWorkspace(workspaceRoot: string): Set<string> {
    const active = new Set<string>();
    if (typeof workspaceRoot !== "string" || workspaceRoot.trim().length === 0) return active;
    let root: string | null = null;
    try {
      root = canonicalPath(workspaceRoot);
    } catch {
      return active;
    }
    for (const state of this.boards.values()) {
      if (canonicalPath(state.workspaceRoot) !== root) continue;
      for (const record of state.members.values()) {
        if (record.killed) continue;
        if (statusOf(record) !== "running") continue;
        active.add(state.boardId.toLowerCase());
        break;
      }
    }
    return active;
  }

  /**
   * Switches the model of one live member IN PLACE (request-level routing).
   *
   * The transcript, the workspace, the tool set and the run record stay untouched:
   * only the model descriptor, the protocol, the config entry and the
   * credential-bound provider stream are replaced, so the next request — and every
   * request after it — goes to the newly selected model. A member that is still
   * streaming is refused, because its current request already runs on the old
   * model. The target is validated before anything is mutated.
   */
  switchModel(board: TaskBoard, memberId: string, newModelAlias: string, options?: SwitchModelOptions): Promise<SwitchModelResult> {
    return this.members.switchModel(board, memberId, newModelAlias, options);
  }

  /** Assigns the same task revision chain to a fresh member on another model. */
  retryTaskWithModel(board: TaskBoard, args: RetryTaskWithModelArgs, signal?: AbortSignal): Promise<RetryTaskWithModelResult> {
    return this.handover.retryTaskWithModel(board, args, signal);
  }

  /** A retained worktree may still be merged after the worker exits; GC uses activeWorktreePaths instead. */
  getWorktreePath(board: TaskBoard, memberId: string): string | null {
    const key = JSON.stringify([canonicalPath(board.workspaceRoot), canonicalPath(board.stateDir), board.boardId]);
    const state = this.boards.get(key);
    if (state === undefined) return null;
    const record = state.members.get(memberId);
    if (!record || record.workspaceMode !== "worktree") return null;
    // During startup workspacePath is still the main project, never expose it as an isolated checkout.
    if (!record.workspaceLease && record.killResult?.workspace_removed !== false) return null;
    return record.workspacePath;
  }

  /** Resumes the current budget window and the revisions suspended with it. */
  continueMember(board: TaskBoard, memberId: string, options: ContinueMemberOptions = {}): Promise<MessageResult> {
    return this.runs.continueMember(board, memberId, options);
  }

  /** Marks abandoned external work interrupted without starting a provider. */
  recoverInterruptedTasks(board: TaskBoard): Promise<RecoverInterruptedResult> {
    return this.recovery.recoverInterruptedTasks(board);
  }

  recoverReviewTasks(board: TaskBoard, mode: "observe" | "redispatch" = "redispatch"): Promise<RecoverReviewResult> {
    return this.recovery.recoverReviewTasks(board, mode);
  }

  resumeInterruptedMember(board: TaskBoard, args: ResumeInterruptedMemberArgs, signal?: AbortSignal): Promise<ResumeMemberResult> {
    return this.recovery.resumeInterruptedMember(board, args, signal);
  }

  /** Aborts every member, disposes every workspace and releases every handle. */
  close(): Promise<void> {
    this.activityClosing = true;
    for (const state of this.boards.values()) void this.flushActivity(state);
    return this.members.close();
  }

  private protectsBoard(state: BoardState): boolean {
    return this.handover.hasRetainedLease(state)
      || [...state.members.values()].some(record => !record.killed || record.workspaceLease != null);
  }

  /** Strict, read-only deletion guard; deliberately broader than the cleanup heuristic. */
  protectedBoardIdsForWorkspace(workspaceRoot: string): Set<string> {
    if (typeof workspaceRoot !== "string" || !path.isAbsolute(workspaceRoot)) {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "Board deletion requires an absolute workspace root.");
    }
    const root = canonicalPath(workspaceRoot);
    const protectedIds = new Set<string>();
    for (const state of this.boards.values()) {
      if (canonicalPath(state.workspaceRoot) === root && this.protectsBoard(state)) {
        protectedIds.add(state.boardId.toLowerCase());
      }
    }
    return protectedIds;
  }

  /** Drain and detach inactive runtime shells so a later open gets a fresh board handle. */
  async evictInactiveBoard(workspaceRoot: string, stateDir: string, boardId: string, cached?: TaskBoard): Promise<() => void> {
    const target = canonicalPath(path.resolve(workspaceRoot, stateDir, boardId));
    if (this.evictingBoardDirs.has(target)) throw runtimeError("TEAM_CONFLICT", "The board is being deleted.");
    this.evictingBoardDirs.add(target);
    const release = () => { this.evictingBoardDirs.delete(target); };
    try {
      const states = [...this.boards.values()].filter(state => canonicalPath(state.boardDir) === target);
      if (states.some(state => this.protectsBoard(state) || state.waiters.size > 0)) {
        throw runtimeError("TEAM_CONFLICT", "The board still has an active runtime or retained workspace lease.");
      }
      await Promise.all(states.map(async state => {
        await this.flushActivity(state);
        await state.wakeChain;
      }));
      if (states.some(state => this.protectsBoard(state) || state.waiters.size > 0 || state.dirty || state.activityWriteQueued)) {
        throw runtimeError("TEAM_CONFLICT", "The board runtime changed while preparing deletion.");
      }
      if (cached !== undefined) this.evictedBoards.add(cached);
      for (const state of states) {
        this.evictedBoards.add(state.board);
        this.boards.delete(state.key);
      }
      await Promise.all(states.map(state => state.board.close()));
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }

  private boardState(board: TaskBoard): BoardState {
    if (this.evictedBoards.has(board)) throw runtimeError("TEAM_CONFLICT", "The board runtime was evicted.");
    if (!isRecord(board)) {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "a task board is required", { field: "board" });
    }
    const workspaceRoot = board.workspaceRoot;
    const stateDir = board.stateDir;
    const boardId = board.boardId;
    if (typeof workspaceRoot !== "string" || typeof stateDir !== "string" || typeof boardId !== "string") {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "the task board is not initialized", { field: "board" });
    }
    const boardDir = path.join(stateDir, boardId);
    if (this.evictingBoardDirs.has(canonicalPath(boardDir))) throw runtimeError("TEAM_CONFLICT", "The board is being deleted.");
    const key = JSON.stringify([canonicalPath(workspaceRoot), canonicalPath(stateDir), boardId]);
    const existing = this.boards.get(key);
    if (existing !== undefined) return existing;
    const externalDir = path.join(boardDir, EXTERNAL_DIR_NAME);
    const state: BoardState = {
      key,
      board,
      workspaceRoot,
      stateDir,
      boardId,
      boardDir,
      externalDir,
      redact: IDENTITY_REDACT,
      members: new Map<string, MemberRecord>(),
      purged: new Map<string, number>(),
      activityChain: Promise.resolve(),
      activityWriteQueued: false,
      wakeChain: Promise.resolve(),
      wakeFailures: [],
      waiters: new Set(),
      notices: [],
      noticesDropped: 0,
      relayTimes: [],
      dirty: false,
    };
    this.boards.set(key, state);
    return state;
  }

  private loadRegistry(state: BoardState, configWorkspaceRoot?: string): ModelRegistry {
    const workspaceRoot = configWorkspaceRoot ?? state.workspaceRoot;
    const rules: string[] = [];
    const observeRules = (fingerprint: string) => { rules.push(fingerprint); };
    // Pin named model ENV lookups for this load, so getApiKey cannot add a
    // credential that was not covered by the observed model rules.
    const modelValues = new Map<PropertyKey, unknown>();
    const env = new Proxy(this.env, {
      get(target, key) {
        if (!modelValues.has(key)) modelValues.set(key, Reflect.get(target, key));
        return modelValues.get(key);
      },
    });
    const registry = loadModelRegistry(workspaceRoot, {
      env, observeRules, ...(this.globalConfigPath === undefined ? {} : { globalConfigPath: this.globalConfigPath }),
    });
    state.redact = createWebRedactor({ workspaceRoot, env: this.env }, registry.redact, observeRules);
    state.redactionRules = JSON.stringify(rules);
    return registry;
  }

  private markDirty(state: BoardState): void {
    state.dirty = true;
  }

  private scheduleActivity(state: BoardState): void {
    this.markDirty(state);
    void this.flushActivity(state).catch(() => undefined);
  }

  private flushActivity(state: BoardState): Promise<void> {
    const timer = this.activityTimers.get(state);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.activityTimers.delete(state);
    }
    // Activity is a snapshot, not the event log. Keep at most one successor
    // behind an in-flight write. It projects the latest state and all retained
    // tool events when it runs, instead of repeatedly committing the same JSON.
    if (!state.dirty || state.activityWriteQueued) return state.activityChain;
    state.activityWriteQueued = true;
    const run = async (): Promise<void> => {
      state.activityWriteQueued = false;
      state.dirty = false;
      try {
        await this.writeActivity(state);
      } catch {
        // The activity snapshot is advisory; status() never fails on it.
      }
    };
    state.activityChain = state.activityChain.then(run, run);
    return state.activityChain;
  }

  private async writeActivity(state: BoardState): Promise<void> {
    await updateBoardActivity(
      { workspaceRoot: state.workspaceRoot, stateDir: state.stateDir, boardId: state.boardId },
      (document) => {
        document.members = mergeActivityMembers(document.members, state.members.values(), state.purged);
      },
      { redact: state.redact },
    );
  }

  /** Records the member's new activity state and recent bounded action log. */
  private noteActivity(record: MemberRecord, state: ActivityState, tool?: string): void {
    const at = new Date().toISOString();
    record.activityState = state;
    record.activityStateAt = at;
    record.updatedAt = Date.now();
    record.activityLogs.push({
      at,
      state,
      label: tool ?? state,
      ...(tool === undefined ? {} : { tool }),
    });
    if (record.activityLogs.length > MAX_ACTIVITY_LOGS) {
      record.activityLogs = record.activityLogs.slice(-MAX_ACTIVITY_LOGS);
    }
    if (this.activityClosing || state === "completed" || state === "error" || state === "blocked" || state === "idle") {
      this.scheduleActivity(record.state);
    } else {
      this.batchActivity(record.state);
    }
  }

  private batchActivity(board: BoardState): void {
    this.markDirty(board);
    if (!this.activityTimers.has(board)) {
      // Anchor the window to the first event, so a busy stream cannot keep
      // delaying the write. Explicit flushes cancel this timer immediately.
      const timer = setTimeout(() => { void this.flushActivity(board); }, ACTIVITY_BATCH_MS);
      timer.unref();
      this.activityTimers.set(board, timer);
    }
  }

  private notifyWaiters(state: BoardState): void {
    for (const check of state.waiters) check();
  }

  private queueWake(
    record: Pick<MemberRecord, "state" | "memberId" | "redact"> & { killed?: boolean },
    kind: WakeKind, text: string,
  ): Promise<void> {
    const state = record.state;
    void this.flushActivity(state);
    const summary = sanitizeWakeSummary(text, { redact: record.redact });
    const write = async () => {
      if (record.killed || record.redact(state.boardId) !== state.boardId) return;
      // Serialize this read with our own atomic activity replacements. Never infer
      // a missing Lead from the brief gap between a role update and its commit.
      const lookup = state.activityChain.then(() => boardLeadConversation(state));
      state.activityChain = lookup.then(() => undefined, () => undefined);
      const lead = await lookup;
      if (lead === null) return;
      await this.wakeWriter({ conversationId: lead.conversation_id, boardId: state.boardId,
        memberId: record.memberId, kind, summary });
    };
    // Keep failures visible to the next wait: a swallowed write error means the
    // Lead was told a wake was queued when no notification will ever arrive.
    state.wakeChain = state.wakeChain.then(write).catch((error: unknown) => {
      state.wakeFailures.push({
        member_id: record.memberId,
        kind,
        at: new Date().toISOString(),
        // The error may quote a URL, header or provider response: sanitize it
        // with the same redactor as wake summaries before the Lead can see it.
        message: sanitizeWakeSummary(errorMessageOf(error), { redact: record.redact, limit: 300 }),
      });
      if (state.wakeFailures.length > MAX_WAKE_FAILURES) state.wakeFailures = state.wakeFailures.slice(-MAX_WAKE_FAILURES);
    });
    return state.wakeChain;
  }

  // Old white-box tests observe the live stores and exercise the real dispatch.
  // Keep only these private seams; production otherwise calls the owner directly.
  private get followUps() {
    return this.delivery.followUps;
  }

  private get queuedReworkOrigins() {
    return this.delivery.queuedReworkOrigins;
  }

  private pendingQueuedMessages(record: MemberRecord): number {
    return this.delivery.pendingQueuedMessages(record);
  }

  private queuedByteCount(record: MemberRecord): number {
    return this.delivery.queuedByteCount(record);
  }

  private deliverReviewRework(...args: Parameters<RuntimeDelivery["deliverReviewRework"]>): Promise<void> {
    return this.delivery.deliverReviewRework(...args);
  }

  private get compactionDeferred() {
    return this.metering.compactionDeferred;
  }

  private transformContext(record: MemberRecord, messages: AgentMessage[], signal?: AbortSignal): Promise<AgentMessage[]> {
    return this.metering.transformContext(record, messages, signal);
  }

  private compactAndRetryOverflow(record: MemberRecord): Promise<void> {
    return this.metering.compactAndRetryOverflow(record);
  }

  private startRun(...args: Parameters<RuntimeRuns["startRun"]>): void {
    return this.runs.startRun(...args);
  }

  private startContinuation(...args: Parameters<RuntimeRuns["startContinuation"]>): { mode: "continue" | "prompt" } {
    return this.runs.startContinuation(...args);
  }

  private tryAutoClaimNextTask(record: MemberRecord): Promise<void> {
    return this.review.tryAutoClaimNextTask(record);
  }

  private finalizeAutomatedReview(record: MemberRecord): Promise<void> {
    return this.review.finalizeAutomatedReview(record);
  }

  private retireReviewer(record: MemberRecord): Promise<void> {
    return this.review.retireReviewer(record);
  }
}
