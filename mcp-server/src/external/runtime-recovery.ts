import * as nodeFsp from "node:fs/promises";
import * as path from "node:path";
import lockfile from "proper-lockfile";

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { MAX_ACTIVITY_LOGS, updateBoardActivity } from "../activity.js";
import { isRecord } from "../hooks/shared.js";
import { resolveRuntimePolicy } from "../runtime-policy.js";
import type { TaskBoard } from "../task-board.js";
import { TASK_STATUS_REASONS, TeamError, type CompactTaskView } from "../types.js";
import type { ModelRegistry } from "./config.js";
import {
  EXECUTION_HEARTBEAT_MS, EXECUTION_SCHEMA, classifyExecution as classifySnapshot, executionDirectory, executionTtlMs,
  processInstance, readExecutionEvidence, scanExecutionSnapshots, writeExecutionSnapshot,
  type ExecutionSnapshot, type ExecutionStatus, type ExecutionVerdict,
} from "./execution-registry.js";
import { createExternalModel } from "./model-factory.js";
import { resumeContextOf } from "./runtime-context.js";
import type {
  RecoverInterruptedResult, RecoverReviewResult, ResumeInterruptedMemberArgs, ResumeMemberResult,
} from "./runtime-contracts.js";
import { errorCodeOf, runtimeError } from "./runtime-errors.js";
import type { RuntimeMembers } from "./runtime-members.js";
import { executionSnapshotOf, publicWorkspacePath, statusOf, statusToExecution } from "./runtime-projection.js";
import { exhaustedReviewReason, reviewerName, type RuntimeReview } from "./runtime-review.js";
import {
  MEMBER_ID_PREFIX, MEMBER_KILLED_REASON, ORPHAN_REVIEW_WORKER_PREFIX,
  collectTaskRefs, ensureDirectory, nowIso, samePath, userMessage,
} from "./runtime-state.js";
import type { BoardState, MemberRecord, NormalizedSpawnArgs } from "./runtime-state.js";
import { intersectAllowedTools, intersectCeilings, normalizeMemberId, validateSpawnArgs } from "./runtime-validation.js";
import { MAX_TRANSCRIPT_PAGE, type TranscriptEntry } from "./transcripts.js";

/** A crashed runtime cannot hold the cross-process recovery lock forever. */
const RECOVERY_LOCK_STALE_MS = 30_000;

function executionBelongsToBoard(snapshot: ExecutionSnapshot, state: BoardState): boolean {
  return snapshot.board_key === state.key && snapshot.board_id === state.boardId
    && samePath(snapshot.workspace_root, state.workspaceRoot) && samePath(snapshot.state_root, state.stateDir);
}

interface RuntimeRecoveryDeps {
  readonly boards: ReadonlyMap<string, BoardState>;
  readonly env: NodeJS.ProcessEnv;
  readonly home: string | undefined;
  readonly boardState: (board: TaskBoard) => BoardState;
  readonly loadRegistry: (state: BoardState) => ModelRegistry;
  readonly members: Pick<RuntimeMembers,
    "assertOpen" | "isClosed" | "createRecord" | "startMemberSetup" | "finishMemberSetup" | "spawnReviewer">;
  readonly review: Pick<RuntimeReview, "isReviewFinalized">;
  readonly queueWake: (record: Pick<MemberRecord, "state" | "memberId" | "redact">, kind: "error", text: string) => Promise<void>;
}

/** Board recovery transactions and the durable execution evidence they rely on. */
export class RuntimeRecovery {
  private readonly deps: RuntimeRecoveryDeps;
  private readonly executionTtl: number;
  private readonly executionWrites = new WeakMap<MemberRecord, Promise<boolean>>();
  private readonly interruptedByKill = new WeakMap<BoardState, Set<string>>();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private heartbeatChain: Promise<void> = Promise.resolve();

  constructor(deps: RuntimeRecoveryDeps) {
    this.deps = deps;
    this.executionTtl = executionTtlMs(deps.env);
  }

  /** Records tasks a local kill already interrupted, for the next recovery receipt. */
  recordInterruptedByKill(state: BoardState, taskIds: readonly string[]): void {
    if (taskIds.length === 0) return;
    let interrupted = this.interruptedByKill.get(state);
    if (interrupted === undefined) {
      interrupted = new Set();
      this.interruptedByKill.set(state, interrupted);
    }
    for (const taskId of taskIds) interrupted.add(taskId);
  }

  async recoverInterruptedTasks(board: TaskBoard): Promise<RecoverInterruptedResult> {
    this.deps.members.assertOpen();
    const state = this.deps.boardState(board);
    const recovered: string[] = [];
    const owners = new Set<string>();
    // Serialize recovery across runtimes: two processes must never interrupt the
    // same task or race each other's owner/revision reads.
    const release = await this.acquireRecoveryLock(state);
    if (release === null) return { recovered };
    try {
      // Tasks a kill already settled are reported here exactly once.
      const interrupted = this.interruptedByKill.get(state);
      if (interrupted !== undefined) {
        for (const taskId of interrupted) recovered.push(taskId);
        this.interruptedByKill.delete(state);
      }
      let refs: Array<{ readonly id: string; readonly owner: string | null; readonly revision: number }>;
      try {
        refs = await collectTaskRefs(board, { status: "in_progress" });
      } catch {
        return { recovered };
      }
      const evidence = await this.executionSnapshots(state);
      for (const ref of refs) {
        const owner = ref.owner;
        if (owner === null || !owner.startsWith(MEMBER_ID_PREFIX)) continue;
        const record = state.members.get(owner);
        if (record !== undefined && !record.killed && statusOf(record) === "running") continue;
        const snapshot = evidence.snapshots.get(owner) ?? null;
        // Unreadable or corrupt evidence is unknown, never proof of death.
        if (snapshot === null && await this.executionEvidenceUnreliable(state, owner, evidence.degraded)) continue;
        const verdict = this.classifyExecution(snapshot);
        // A live owner (or one that only recently stopped heartbeating) may still
        // finish this task; interrupting it would race that process.
        if (verdict === "alive" || verdict === "unknown") continue;
        const reason = snapshot !== null && snapshot.status === "terminated"
          ? MEMBER_KILLED_REASON
          : "runtime_disconnected";
        try {
          // Hold the scan's revision and owner: if the task changed after the scan,
          // a possibly live owner is still working on it and CAS must fail.
          const marked = await board.markTaskInterrupted({
            taskId: ref.id,
            reason,
            expectedOwner: owner,
            expectedRevision: ref.revision,
          });
          if (marked === null) continue;
          recovered.push(ref.id);
          owners.add(owner);
        } catch {
          // One unreachable task must not hide the rest.
        }
      }
      if (owners.size > 0) await this.noteDisconnectedMembers(state, [...owners]);
      return { recovered };
    } finally {
      await release();
    }
  }

  /**
   * Reads may settle a confirmed lost reviewer, never dispatch a paid request.
   * Only explicit recovery can start an unattempted review. Unknown evidence
   * is not proof of death, even if this runtime has no corresponding member.
   */
  async recoverReviewTasks(board: TaskBoard, mode: "observe" | "redispatch"): Promise<RecoverReviewResult> {
    this.deps.members.assertOpen();
    const state = this.deps.boardState(board);
    const redispatched: string[] = [];
    const pending_reviews: string[] = [];
    // The same cross-process lock guards interrupted-task recovery: two runtimes must
    // never dispatch two reviewers for one review round.
    const release = await this.acquireRecoveryLock(state);
    if (release === null) return { redispatched, pending_reviews };
    try {
      let refs: Array<{ readonly id: string; readonly owner: string | null; readonly revision: number }>;
      try {
        refs = await collectTaskRefs(board, { status: "completed", reviewStatus: "in_review" });
      } catch {
        return { redispatched, pending_reviews };
      }
      if (refs.length === 0) return { redispatched, pending_reviews };
      const evidence = await this.executionSnapshots(state);
      const policy = mode === "observe" ? undefined : resolveRuntimePolicy({
        workspaceRoot: state.workspaceRoot,
        ...(this.deps.home === undefined ? {} : { home: this.deps.home }),
      });
      for (const ref of refs) {
        let task: CompactTaskView;
        try {
          task = await board.getTask({ taskId: ref.id });
        } catch {
          pending_reviews.push(ref.id);
          continue;
        }
        if (task.status !== "completed" || task.review_status !== "in_review" || task.accepted === true) continue;
        // Keep the revision the scan saw: a task that moved since is owned by whoever
        // moved it, and this pass must not dispatch a reviewer against stale evidence.
        if (task.revision !== ref.revision) {
          pending_reviews.push(task.id);
          continue;
        }
        if (!task.review_model) {
          pending_reviews.push(task.id);
          continue;
        }
        const currentRounds = task.review_rounds ?? 0;
        // A reviewer in this process still owns the round; finalizedReviews means the
        // verdict is already being recorded by that reviewer.
        let localReviewer = false;
        for (const member of state.members.values()) {
          if (member.killed || member.reviewTaskId !== task.id || member.reviewTaskRevision !== task.revision) continue;
          if (this.deps.review.isReviewFinalized(member)) continue;
          localReviewer = true;
          break;
        }
        if (localReviewer) continue;
        // A previous attempt for this same revision that already ended is ambiguous
        // here: re-dispatching could review one revision twice. Leave it to the Lead.
        let staleAttempt = false;
        for (const member of state.members.values()) {
          if (member.reviewTaskId !== task.id || member.reviewTaskRevision !== task.revision) continue;
          if (member.killed || this.deps.review.isReviewFinalized(member)) {
            staleAttempt = true;
            break;
          }
        }
        if (staleAttempt) {
          pending_reviews.push(task.id);
          continue;
        }
        const base = reviewerName(task.id, currentRounds + 1, task.revision);
        const memberId = MEMBER_ID_PREFIX + base;
        // A dead process from an older submission is not evidence for this one.
        let lost = false;
        let unknown = evidence.degraded;
        let busy = false;
        for (const snapshot of evidence.snapshots.values()) {
          if (snapshot.review_task_id !== task.id) continue;
          // Old snapshots only prove this round through its deterministic name.
          // New snapshots bind liveness to the task revision explicitly.
          if (snapshot.review_task_revision === undefined
            ? snapshot.member_id !== memberId
            : snapshot.review_task_revision !== task.revision) continue;
          const verdict = this.classifyExecution(snapshot);
          if (verdict === "alive") busy = true;
          else if (verdict === "unknown") unknown = true;
          else lost = true;
        }
        if (busy) continue;
        if (lost && !unknown) {
          const reason = `Review of ${task.id}@${task.revision} was interrupted; Lead must inspect the evidence and reopen the task.`;
          try {
            const held = await board.recordReviewOutcome({
              taskId: task.id, expectedRevision: task.revision, reviewStatus: "changes_requested",
              reviewVerdict: "invalid", reviewOutput: reason, blockReason: TASK_STATUS_REASONS.reviewInterrupted,
              manualReviewRequired: true,
            });
            // Only the CAS winner notifies, using the normal serialized wake queue.
            if (held) await this.deps.queueWake({ state, memberId, redact: state.redact }, "error", reason);
          } catch (error) {
            if (error instanceof TeamError && error.code === "TEAM_TASK_STALE_REVISION") continue;
          }
          pending_reviews.push(task.id);
          continue;
        }
        const maxRounds = Math.min(3, task.max_review_rounds ?? policy?.maxReviewRounds ?? 0);
        if (unknown || !policy || maxRounds <= 0) {
          pending_reviews.push(task.id);
          continue;
        }
        if (currentRounds > maxRounds) {
          // The scan only admits in_review submissions. Preserve the current round:
          // this hold does not consume another manual verdict round.
          const reason = exhaustedReviewReason(task.id, task.revision, currentRounds);
          try {
            const held = await board.recordReviewOutcome({
              taskId: task.id, expectedRevision: task.revision, reviewStatus: "changes_requested",
              reviewRounds: currentRounds, reviewOutput: reason, blockReason: TASK_STATUS_REASONS.reviewMaxRoundsExceeded,
              manualReviewRequired: true, appendHistory: false,
            });
            if (held) await this.deps.queueWake({ state, memberId, redact: state.redact }, "error", reason);
          } catch (error) {
            if (error instanceof TeamError && error.code === "TEAM_TASK_STALE_REVISION") continue;
          }
          pending_reviews.push(task.id);
          continue;
        }
        // A recovered reviewer has no author handle. A live idle author of an
        // inherit-mode task lends its workspace lease; a worktree or still-running
        // author cannot be reviewed safely here and goes to the manual list instead of
        // approving the wrong tree.
        let reviewWorkerId = ORPHAN_REVIEW_WORKER_PREFIX + task.id;
        if (task.owner !== null) {
          const author = state.members.get(task.owner);
          const authorSnapshot = evidence.snapshots.get(task.owner) ?? null;
          const authorWorktree = author?.workspaceMode === "worktree"
            || author?.workspaceLease?.mode === "worktree"
            || authorSnapshot?.workspace_mode === "worktree";
          if (authorWorktree) {
            pending_reviews.push(task.id);
            continue;
          }
          if (author !== undefined && !author.killed) {
            if (author.workspaceLease === null || statusOf(author) === "running") {
              pending_reviews.push(task.id);
              continue;
            }
            reviewWorkerId = author.memberId;
          }
        }
        // A same-name record means this round already had an attempt: never add a
        // suffix to bypass it silently, leave the decision to the Lead.
        if (state.members.has(MEMBER_ID_PREFIX + base)) {
          pending_reviews.push(task.id);
          continue;
        }
        try {
          await this.deps.members.spawnReviewer(board, task, state.redact, {
            name: base,
            modelAlias: task.review_model,
            rolePrompt: "Independent read-only code reviewer (fresh context).",
            readOnly: true,
            contextMode: "fresh",
            reviewTaskId: task.id,
            reviewWorkerId,
            reviewTaskRevision: task.revision,
          });
          redispatched.push(task.id);
        } catch {
          // Model unavailable, workspace gone or the board moved: leave the task
          // untouched and surface it for the Lead instead of writing a verdict.
          pending_reviews.push(task.id);
        }
      }
      return { redispatched, pending_reviews };
    } finally {
      await release();
    }
  }

  /** Marks disconnected external members as blocked in the shared activity view. */
  private async noteDisconnectedMembers(state: BoardState, memberIds: readonly string[]): Promise<void> {
    try {
      await updateBoardActivity(
        { workspaceRoot: state.workspaceRoot, stateDir: state.stateDir, boardId: state.boardId },
        (document) => {
          for (const memberId of memberIds) {
            const index = document.members.findIndex((member) => member.member_id === memberId);
            const previous = document.members[index];
            if (index < 0 || previous === undefined) continue;
            const at = new Date().toISOString();
            document.members[index] = {
              ...previous,
              state: "blocked",
              state_at: at,
              updated_at: at,
              logs: [...previous.logs, { at, state: "blocked" as const, label: "runtime_disconnected" }]
                .slice(-MAX_ACTIVITY_LOGS),
            };
          }
        },
        { redact: state.redact },
      );
    } catch {
      // The activity snapshot is advisory; recovery never fails on it.
    }
  }

  /**
   * Rebuilds a live member for a member id whose runtime disconnected, replays the
   * persisted transcript as the starting context and continues through
   * agentLoopContinue. The last reconstructed message is always a user message, so
   * `agent.continue()` is valid.
   */
  async resumeInterruptedMember(
    board: TaskBoard,
    args: ResumeInterruptedMemberArgs,
    signal?: AbortSignal,
  ): Promise<ResumeMemberResult> {
    this.deps.members.assertOpen();
    const state = this.deps.boardState(board);
    const release = await this.acquireRecoveryLock(state);
    if (!release) throw runtimeError("TEAM_CONFLICT", "Recovery or a handover is in progress; refresh before resuming.");
    try {
      return await this.resumeUnderLock(board, state, args, signal);
    } finally {
      await release();
    }
  }

  private async resumeUnderLock(board: TaskBoard, state: BoardState, args: ResumeInterruptedMemberArgs, signal?: AbortSignal): Promise<ResumeMemberResult> {
    if (!isRecord(args)) {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "resume arguments must be an object", { field: "args" });
    }
    const id = normalizeMemberId(args.memberId);
    const existing = state.members.get(id);
    if (existing?.killPromise) await existing.killPromise;
    const evidence = await readExecutionEvidence(executionDirectory(state.boardDir), id);
    const snapshot = evidence.snapshot;
    if (evidence.degraded || (snapshot !== null && !executionBelongsToBoard(snapshot, state))
      || this.classifyExecution(snapshot) !== "dead") {
      throw runtimeError("TEAM_CONFLICT", "Cannot resume a member with live or uncertain execution evidence.", { reason: "owner-not-disconnected" });
    }
    if (existing !== undefined && !existing.killed && existing.agent !== null) {
      throw runtimeError(
        "TEAM_EXTERNAL_MEMBER_EXISTS",
        "external teammate " + state.redact(id) + " is already live in this board",
        { member_id: state.redact(id), reason: "live-member" },
      );
    }
    // Absence can prove liveness is gone, but never authorizes a new execution.
    if (snapshot?.read_only === undefined || snapshot.allowed_tools === undefined) {
      throw runtimeError("TEAM_CONFLICT", "Cannot resume without evidence of the previous member's permissions.", { reason: "permissions-unproven" });
    }
    if (snapshot.review_task_id !== undefined) {
      throw runtimeError("TEAM_CONFLICT", "Cannot resume a one-shot reviewer as a general member; recover its review instead.", { reason: "review-recovery-required" });
    }
    // Older snapshots only prove a turn limit when it was explicitly requested.
    const previousMaxTurns = intersectCeilings(snapshot.max_turns, snapshot.requested_max_turns);
    if (previousMaxTurns === undefined) {
      throw runtimeError("TEAM_CONFLICT", "Cannot resume without evidence of the previous member's turn limit.", { reason: "budget-unproven" });
    }
    const registry = this.deps.loadRegistry(state);
    const redact = state.redact;
    const requested = validateSpawnArgs({
      name: id.slice(MEMBER_ID_PREFIX.length),
      modelAlias: args.modelAlias,
      rolePrompt: args.rolePrompt,
      // Unused: a resumed member continues its transcript instead of prompting.
      initialMessage: "resume",
      ...(args.allowedTools === undefined ? {} : { allowedTools: args.allowedTools }),
      ...(args.workspaceMode === undefined ? {} : { workspaceMode: args.workspaceMode }),
      ...(args.reasoningEffort === undefined ? {} : { reasoningEffort: args.reasoningEffort }),
      ...(args.readOnly === undefined ? {} : { readOnly: args.readOnly }),
      ...(args.maxTurns === undefined ? {} : { maxTurns: args.maxTurns }),
      ...(args.maxTotalTokens === undefined ? {} : { maxTotalTokens: args.maxTotalTokens }),
      ...(args.maxCostUsd === undefined ? {} : { maxCostUsd: args.maxCostUsd }),
      ...(args.streamFn === undefined ? {} : { streamFn: args.streamFn }),
    });
    if (args.workspaceMode !== undefined && requested.workspaceMode !== snapshot.workspace_mode) {
      throw runtimeError("TEAM_CONFLICT", "Cannot change workspace mode when resuming a member.", { reason: "workspace-mode-mismatch" });
    }
    const request: NormalizedSpawnArgs = {
      ...requested,
      readOnly: snapshot.read_only || requested.readOnly,
      allowedTools: requested.allowedTools === undefined
        ? snapshot.allowed_tools
        : intersectAllowedTools(snapshot.allowed_tools, requested.allowedTools),
      workspaceMode: snapshot.workspace_mode,
      // Pin the restored limit, so a different model default cannot widen it.
      maxTurns: Math.min(previousMaxTurns, requested.maxTurns ?? previousMaxTurns),
      maxTotalTokens: intersectCeilings(snapshot.max_total_tokens, requested.maxTotalTokens),
      maxCostUsd: intersectCeilings(snapshot.max_cost_usd, requested.maxCostUsd),
    };
    const config = registry.getModel(request.modelAlias);
    if ([config.alias, config.modelId, config.baseUrl].some((value) => redact(value) !== value)) {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "The model alias, ID or endpoint contains credential-like text.");
    }
    const modelCredential = registry.getApiKey(request.modelAlias);
    const external = createExternalModel(config, modelCredential);
    const allowedTools = intersectAllowedTools(config.allowedTools, request.allowedTools);
    const record = this.deps.members.createRecord(state, board, request, id, config, redact, allowedTools, external.streamFn, registry);
    // Reuse the interrupted member id: the previous process is gone, and its
    // persisted state file belongs to this member.
    record.transcriptBase = 0;
    const prior = await this.loadResumeMessages(record);
    const resumedTasks: string[] = [];
    const setup = this.deps.members.startMemberSetup(state, record, external, signal, {
      resumeMessages: prior.messages,
      resumedTasks,
      allowExistingRunFile: true,
    });
    try {
      await setup;
    } finally {
      this.deps.members.finishMemberSetup(record, setup);
    }
    record.runFile?.append({
      ts: nowIso(),
      member_id: record.memberId,
      event: "resumed",
      resumed_tasks: resumedTasks,
      resumed_messages: prior.count,
    });
    return {
      member_id: record.memberId,
      status: "running",
      model_alias: record.modelAlias,
      protocol: record.protocol,
      workspace_path: publicWorkspacePath(record.workspacePath, record.redact),
      resumed_tasks: resumedTasks,
      resumed_messages: prior.count,
    };
  }

  /** Replays the persisted transcript as one bounded context message. */
  private async loadResumeMessages(record: MemberRecord): Promise<{ messages: AgentMessage[]; count: number }> {
    let entries: readonly TranscriptEntry[] = [];
    try {
      let page = await record.transcript.readTail(MAX_TRANSCRIPT_PAGE);
      entries = page.entries;
      for (let pages = 1; pages < 5 && page.has_older && page.entries.length; pages++) {
        if (page.entries.some(entry => entry.role === "user" && entry.blocks.some(block => block.kind === "text" && block.text.trim()))) break;
        page = await record.transcript.readBefore(page.entries[0]!.index, MAX_TRANSCRIPT_PAGE);
        entries = [...page.entries, ...entries];
      }
    } catch {
      entries = [];
    }
    const { text, count } = resumeContextOf(entries, (text) => record.redact(text));
    return { messages: count === 0 ? [] : [userMessage(text)], count };
  }

  /**
   * Writes liveness evidence for one member: another process (or a restarted one) can
   * then distinguish a dead runtime from one that is still working on the same board.
   */
  persistExecution(record: MemberRecord, status?: ExecutionStatus): Promise<boolean> {
    // A heartbeat already in flight must never overwrite the final tombstone.
    const previous = this.executionWrites.get(record) ?? Promise.resolve(true);
    const pending = previous.then(() => this.writeExecution(record, status));
    this.executionWrites.set(record, pending);
    return pending;
  }

  private async writeExecution(record: MemberRecord, status?: ExecutionStatus): Promise<boolean> {
    if ((this.deps.members.isClosed() || record.killed) && status !== "terminated") return false;
    const state = record.state;
    const finalStatus = status ?? statusToExecution(statusOf(record));
    const snapshot = executionSnapshotOf(record, state, finalStatus, {
      schema: EXECUTION_SCHEMA,
      instanceId: processInstance().instanceId,
      pid: processInstance().pid,
      heartbeatAt: new Date().toISOString(),
    });
    try {
      await ensureDirectory(executionDirectory(state.boardDir), record.redact);
      await writeExecutionSnapshot(executionDirectory(state.boardDir), snapshot);
      if (finalStatus !== "terminated") this.startHeartbeat();
      return true;
    } catch {
      // Never fatal for heartbeat/termination paths; run-start paths use
      // persistExecutionBeforeRun() and refuse to start without evidence.
      return false;
    }
  }

  /**
   * Evidence before execution: a run may only start once its liveness
   * snapshot is durable, otherwise another runtime could mistake the fresh run for
   * a zombie and interrupt its tasks.
   */
  async persistExecutionBeforeRun(record: MemberRecord): Promise<void> {
    if (await this.persistExecution(record, "running")) return;
    throw runtimeError(
      "TEAM_CONFLICT",
      "external teammate " + record.redact(record.memberId)
        + " cannot start: its execution evidence could not be persisted",
      { member_id: record.redact(record.memberId), reason: "execution-evidence-unavailable" },
    );
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer !== null || this.deps.members.isClosed()) return;
    const timer = setInterval(() => {
      this.heartbeatChain = this.heartbeatChain
        .then(() => this.refreshExecutionHeartbeats())
        .catch(() => undefined);
    }, EXECUTION_HEARTBEAT_MS);
    timer.unref();
    this.heartbeatTimer = timer;
  }

  stopHeartbeat(): void {
    if (this.heartbeatTimer === null) return;
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  /** Shutdown waits for the existing heartbeat chain, after settling member work. */
  drainHeartbeats(): Promise<void> {
    return this.heartbeatChain;
  }

  /** Refreshes only members that can still make progress in this process. */
  private async refreshExecutionHeartbeats(): Promise<void> {
    if (this.deps.members.isClosed()) return;
    for (const state of this.deps.boards.values()) {
      for (const record of state.members.values()) {
        if (record.killed || record.agent === null) continue;
        await this.persistExecution(record);
      }
    }
  }

  classifyExecution(snapshot: ExecutionSnapshot | null): ExecutionVerdict {
    return classifySnapshot(snapshot, { ttlMs: this.executionTtl });
  }

  /** Snapshots of one board written by any process on this board. */
  async executionSnapshots(state: BoardState): Promise<{ snapshots: Map<string, ExecutionSnapshot>; degraded: boolean }> {
    const snapshots = new Map<string, ExecutionSnapshot>();
    let degraded = false;
    try {
      const scan = await scanExecutionSnapshots(executionDirectory(state.boardDir));
      degraded = scan.degraded;
      for (const snapshot of scan.snapshots) {
        if (!executionBelongsToBoard(snapshot, state)) {
          degraded = true;
          continue;
        }
        snapshots.set(snapshot.member_id, snapshot);
      }
    } catch {
      // An unreadable instance directory is missing evidence, not proof of death.
      degraded = true;
    }
    return { snapshots, degraded };
  }

  /**
   * True when the evidence for one member cannot be trusted (a damaged snapshot or
   * an unreadable instance directory): callers must treat it as unknown, never dead.
   */
  async executionEvidenceUnreliable(state: BoardState, memberId: string, scanDegraded: boolean): Promise<boolean> {
    if (scanDegraded) return true;
    try {
      const latest = await readExecutionEvidence(executionDirectory(state.boardDir), memberId);
      return latest.degraded || latest.snapshot !== null;
    } catch {
      return true;
    }
  }

  async acquireRecoveryLock(state: BoardState, waitForStartup = false): Promise<(() => Promise<void>) | null> {
    // A fixed timestamp lock expired mid-handover on slow volumes. Use the
    // same renewable primitive as the journal, under a separate lock name.
    try {
      const target = path.join(state.boardDir, "recovery");
      const lockPath = target + ".lock";
      const stats = await nodeFsp.lstat(lockPath).catch(error => {
        if (errorCodeOf(error) !== "ENOENT") throw error;
        return null;
      });
      if (stats && (!stats.isDirectory() || stats.isSymbolicLink())) return null;
      const release = await lockfile.lock(target, { realpath: false, stale: RECOVERY_LOCK_STALE_MS,
        update: RECOVERY_LOCK_STALE_MS / 3,
        retries: waitForStartup ? { retries: 8, minTimeout: 25, maxTimeout: 750 } : 0 });
      return async () => { await release().catch(() => undefined); };
    } catch {
      return null;
    }
  }
}
