import { randomBytes } from "node:crypto";
import * as nodeFsp from "node:fs/promises";
import * as path from "node:path";
import { isRecord } from "../hooks/shared.js";
import type { TaskBoard } from "../task-board.js";
import { TeamError } from "../types.js";
import { getScopedTaskDiff } from "../ui/task-diff.js";
import { checkWorktreeMergeConflicts } from "../worktree-merge.js";
import { MAX_MODEL_ALIAS_LENGTH, type ModelRegistry, type WorkspaceToolName } from "./config.js";
import type {
  KillResult, RetryTaskWithModelArgs, RetryTaskWithModelResult, SpawnMemberArgs, SpawnResult,
} from "./runtime-contracts.js";
import { runtimeError } from "./runtime-errors.js";
import { MAX_INITIAL_MESSAGE_LENGTH } from "./runtime-prompt.js";
import { boundedText, statusOf } from "./runtime-projection.js";
import type { RuntimeRecovery } from "./runtime-recovery.js";
import { memberFileName } from "./runtime-run-file.js";
import { canonicalPath, collectTaskRefs, MEMBER_ID_PREFIX, samePath } from "./runtime-state.js";
import type { BoardState, MemberRecord, WorkspaceLease } from "./runtime-state.js";
import { intersectAllowedTools, isWorkspaceMode } from "./runtime-validation.js";
import { WRITE_TOOLS } from "./tool-guards.js";

interface RuntimeHandoverDeps {
  readonly boards: ReadonlyMap<string, BoardState>;
  readonly assertOpen: () => void;
  readonly boardState: (board: TaskBoard) => BoardState;
  readonly loadRegistry: (state: BoardState) => ModelRegistry;
  readonly recovery: Pick<RuntimeRecovery,
    "acquireRecoveryLock" | "executionSnapshots" | "executionEvidenceUnreliable" | "classifyExecution">;
  readonly stopPreviousOwner: (record: MemberRecord) => Promise<KillResult>;
  readonly spawn: (board: TaskBoard, args: SpawnMemberArgs, signal?: AbortSignal) => Promise<SpawnResult>;
}

/** Execution envelope + optional worktree lease retained across a retry handover until adopted. */
interface PendingHandover {
  readonly lease: WorkspaceLease | null;
  readonly workspaceRoot: string;
  readonly workspacePath?: string;
  readonly mode: "inherit" | "worktree";
  readonly previousOwner: string | null;
  readonly failedMemberId: string;
  failedRevision: number;
  readonly createdAt: number;
  readonly readOnly?: boolean;
  readonly allowedTools?: readonly WorkspaceToolName[];
  readonly requestedMaxTurns?: number;
  readonly maxTotalTokens?: number;
  readonly maxCostUsd?: number;
  readonly autoClaim?: boolean;
}

/** Board-qualified handover key: `task-1` exists on every board, so the id alone is not unique. */
function handoverKey(state: BoardState, taskId: string): string {
  return state.key + "\u0000" + taskId;
}

/** Board-qualified member key: the same member name exists on every board. */
function handoverMemberKey(state: BoardState, memberId: string): string {
  return state.key + "\u0000" + memberId;
}

/** Owns one-task model retries and worktree reservations until adoption or release. */
export class RuntimeHandover {
  private readonly deps: RuntimeHandoverDeps;
  /** Leases reserved for a retry member that is about to adopt a previous worktree. */
  private readonly handoverLeases = new Map<string, WorkspaceLease>();
  /** Worktree leases retained after a terminated member, keyed by the task they belong to. */
  private readonly pendingHandovers = new Map<string, PendingHandover>();

  constructor(deps: RuntimeHandoverDeps) {
    this.deps = deps;
  }

  /** All held worktrees, including paused/idle members and borrowed reviewer roots. */
  activeWorktreePaths(workspaceRoot: string): string[] {
    if (typeof workspaceRoot !== "string" || !workspaceRoot.trim()) return [];
    const root = canonicalPath(workspaceRoot);
    const paths = new Set<string>();
    for (const reservation of this.pendingHandovers.values()) {
      if (reservation.lease !== null && reservation.mode === "worktree" && reservation.workspacePath !== undefined
        && canonicalPath(reservation.workspaceRoot) === root) {
        paths.add(reservation.workspacePath);
      }
    }
    for (const state of this.deps.boards.values()) {
      for (const record of state.members.values()) {
        const lease = record.workspaceLease;
        if (lease?.mode !== "worktree") continue;
        if (canonicalPath(state.workspaceRoot) === root || canonicalPath(record.toolWorkspaceRoot ?? state.workspaceRoot) === root) {
          paths.add(lease.path);
        }
      }
    }
    return [...paths];
  }

  /** Includes both pending retries and leases in transit to the replacement member. */
  hasRetainedLease(state: BoardState): boolean {
    const prefix = state.key + "\u0000";
    for (const [key, reservation] of this.pendingHandovers) {
      if (key.startsWith(prefix) && reservation.lease !== null) return true;
    }
    for (const key of this.handoverLeases.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }

  /** Takes the transient adoption handle; workspace setup retains its own lease reference. */
  takeHandoverLease(state: BoardState, memberId: string): WorkspaceLease | null {
    const key = handoverMemberKey(state, memberId);
    const adopted = this.handoverLeases.get(key) ?? null;
    this.handoverLeases.delete(key);
    return adopted;
  }

  /**
   * External-only "switch model and retry" for one task.
   *
   * The task keeps its EXACT id and revision chain: it is reassigned (or claimed
   * when still pending) through one CAS update under the Lead identity, and a fresh
   * external member on the requested model takes over with the previous failure
   * reason and the scoped changed-file list as context. A native task is refused,
   * because its scheduling belongs to the Antigravity host.
   */
  async retryTaskWithModel(
    board: TaskBoard,
    args: RetryTaskWithModelArgs,
    signal?: AbortSignal,
  ): Promise<RetryTaskWithModelResult> {
    this.deps.assertOpen();
    if (!isRecord(args)) {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "retry arguments must be an object", { field: "args" });
    }
    const state = this.deps.boardState(board);
    const release = await this.deps.recovery.acquireRecoveryLock(state);
    if (!release) throw runtimeError("TEAM_CONFLICT", "Recovery or a task handover is already in progress; refresh before retrying.");
    try {
      return await this.handoverTask(state, board, args, signal);
    } finally {
      await release();
    }
  }

  private async handoverTask(
    state: BoardState,
    board: TaskBoard,
    args: RetryTaskWithModelArgs,
    signal?: AbortSignal,
  ): Promise<RetryTaskWithModelResult> {
    const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
    if (taskId.length === 0) {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "task_id must be a non-empty string", { field: "task_id" });
    }
    const modelAlias = typeof args.modelAlias === "string" ? args.modelAlias.trim() : "";
    if (modelAlias.length === 0) {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "model_alias must be a non-empty string", { field: "model_alias" });
    }
    if (modelAlias.length > MAX_MODEL_ALIAS_LENGTH) {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "model_alias is too long", { field: "model_alias" });
    }
    if (args.hint !== undefined && typeof args.hint !== "string") {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "hint must be a string", { field: "hint" });
    }
    if (args.expectedRevision !== undefined
      && (!Number.isSafeInteger(args.expectedRevision) || args.expectedRevision < 1)) {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "expected_revision must be a positive integer", { field: "expected_revision" });
    }
    if (args.expectedOwner !== undefined
      && (typeof args.expectedOwner !== "string" || args.expectedOwner.trim().length === 0)) {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "expected_owner must be a non-empty string", { field: "expected_owner" });
    }
    if (signal?.aborted === true) {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "The retry request was cancelled.", { reason: "aborted" });
    }
    const task = await board.getTask({ taskId });
    // The operator acted on a specific revision/owner; never retry a task that moved
    // on since, because the new member would overwrite work nobody looked at.
    if (args.expectedRevision !== undefined && task.revision !== args.expectedRevision) {
      throw runtimeError(
        "TEAM_CONFLICT",
        "task " + task.id + " changed since the retry was requested (revision " + task.revision + ", expected " + args.expectedRevision + "); reload it before retrying",
        { task_id: task.id, reason: "stale-task", expected_revision: args.expectedRevision, actual_revision: task.revision },
      );
    }
    if (args.expectedOwner !== undefined && task.owner !== args.expectedOwner.trim()) {
      throw runtimeError(
        "TEAM_CONFLICT",
        "task " + task.id + " is no longer owned by the member the retry was requested for; reload it before retrying",
        {
          task_id: task.id,
          reason: "owner-changed",
          expected_owner: state.redact(args.expectedOwner.trim()),
          actual_owner: task.owner === null ? null : state.redact(task.owner),
        },
      );
    }
    const previousOwner = task.owner;
    // Strict boundary: a native task is scheduled by the Antigravity host, not by us.
    if (previousOwner !== null && !previousOwner.startsWith(MEMBER_ID_PREFIX)) {
      throw new TeamError("TEAM_INVALID_ARGUMENT", "原生任务由 Antigravity 宿主调度，不支持换模型重试，请发给 Lead 处理。", {
        task_id: task.id,
        owner: previousOwner,
        reason: "native-task",
      });
    }
    // Validate the target model BEFORE anything is mutated.
    const registry = this.deps.loadRegistry(state);
    const redact = state.redact;
    const config = registry.getModel(modelAlias);
    if ([config.alias, config.modelId, config.baseUrl].some((value) => redact(value) !== value)) {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "The model alias, ID or endpoint contains credential-like text.");
    }
    registry.getApiKey(config.alias);
    // Validate approval and task state BEFORE stopping the previous member.
    await board.assertExecutionApproved();
    if (task.status === "completed") {
      throw runtimeError("TEAM_TASK_BLOCKED", "completed tasks cannot be retried with a different model", {
        task_id: task.id,
        status: task.status,
      });
    }
    if (args.workspaceMode !== undefined && !isWorkspaceMode(args.workspaceMode)) {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "workspace_mode must be inherit or worktree", { field: "workspace_mode" });
    }
    const previousRecord = previousOwner !== null ? state.members.get(previousOwner) : undefined;
    // Cross-process liveness: never take a task away from a live owner. A missing
    // snapshot is proof of death only when the evidence directory is readable.
    const evidence = await this.deps.recovery.executionSnapshots(state);
    const ownerSnapshot = previousOwner === null ? null : evidence.snapshots.get(previousOwner) ?? null;
    const localLive = previousRecord !== undefined && !previousRecord.killed;
    if (previousOwner !== null && !localLive) {
      const unreliable = ownerSnapshot === null
        && await this.deps.recovery.executionEvidenceUnreliable(state, previousOwner, evidence.degraded);
      const verdict = unreliable ? "unknown" : this.deps.recovery.classifyExecution(ownerSnapshot);
      if (verdict === "alive") {
        throw runtimeError(
          "TEAM_CONFLICT",
          "task " + task.id + " is still owned by " + redact(previousOwner) + " in another runtime; kill it there before retrying with a new model",
          { task_id: task.id, owner: redact(previousOwner), reason: "owner-running-elsewhere" },
        );
      }
      if (verdict === "unknown") {
        throw runtimeError(
          "TEAM_CONFLICT",
          "cannot prove " + redact(previousOwner) + " stopped: its execution evidence is stale or unreadable; retry after the owner lease expires",
          { task_id: task.id, owner: redact(previousOwner), reason: "owner-liveness-unknown" },
        );
      }
    }
    // Workspace & execution envelope handover: restore from live record, a saved
    // retry handover (bound to the exact failed retry attempt), or the cross-process snapshot.
    const rawPending = this.pendingHandovers.get(handoverKey(state, task.id)) ?? null;
    const pendingMatches = rawPending !== null
      && task.owner === rawPending.failedMemberId
      && task.status === "interrupted"
      && task.status_reason === "retry_spawn_failed"
      && task.revision === rawPending.failedRevision;
    if (rawPending !== null && !pendingMatches) {
      this.consumePendingHandover(state, task.id);
    }
    const pendingHandover = pendingMatches ? rawPending : null;
    const knownReadOnly = previousRecord?.readOnly ?? pendingHandover?.readOnly ?? ownerSnapshot?.read_only;
    const knownTools = previousRecord?.allowedTools ?? pendingHandover?.allowedTools ?? ownerSnapshot?.allowed_tools;
    const knownMaxTurns = previousRecord?.requestedMaxTurns ?? pendingHandover?.requestedMaxTurns ?? ownerSnapshot?.requested_max_turns;
    const knownMaxTokens = previousRecord !== undefined
      ? previousRecord.configuredMaxTotalTokens
      : (pendingHandover?.maxTotalTokens ?? ownerSnapshot?.max_total_tokens);
    const knownMaxCost = previousRecord !== undefined
      ? previousRecord.configuredMaxCostUsd
      : (pendingHandover?.maxCostUsd ?? ownerSnapshot?.max_cost_usd);
    const knownAutoClaim = previousRecord?.autoClaim ?? pendingHandover?.autoClaim ?? ownerSnapshot?.auto_claim;
    const inheritedReadOnly = args.readOnly ?? knownReadOnly;
    const inheritedTools = args.allowedTools ?? knownTools;

    const adoptableWorktreeLease = (lease: WorkspaceLease | null | undefined): WorkspaceLease | null =>
      lease !== undefined && lease !== null && lease.mode === "worktree"
      && lease.path.length > 0 && !samePath(lease.path, state.workspaceRoot)
        ? lease
        : null;
    const priorMode = previousRecord?.workspaceMode ?? pendingHandover?.mode ?? ownerSnapshot?.workspace_mode;
    const priorLease = localLive
      ? adoptableWorktreeLease(previousRecord.workspaceLease)
      : adoptableWorktreeLease(pendingHandover?.lease);
    const priorKept = priorLease !== null
      || previousRecord?.killResult?.workspace_removed === false
      || ownerSnapshot?.workspace_path !== undefined
      || (pendingHandover !== null && pendingHandover.workspacePath !== undefined);
    const priorWorktreePath = priorMode === "worktree" && priorKept
      ? (localLive
        ? previousRecord.workspacePath
        : pendingHandover?.workspacePath ?? ownerSnapshot?.workspace_path
          ?? (previousRecord?.killResult?.workspace_removed === false ? previousRecord.workspacePath : undefined))
      : undefined;
    if (previousOwner !== null && priorMode === undefined && args.workspaceMode === undefined) {
      throw runtimeError(
        "TEAM_CONFLICT",
        "cannot verify the previous workspace of " + task.id + " because " + redact(previousOwner)
          + " left no execution evidence; pass workspace_mode (inherit or worktree) explicitly to take over",
        { task_id: task.id, owner: redact(previousOwner), reason: "workspace-evidence-missing" },
      );
    }
    const desiredMode: "inherit" | "worktree" = args.workspaceMode ?? priorMode ?? "inherit";
    if (priorMode === "worktree" && priorLease === null && desiredMode !== "inherit") {
      if (priorKept) {
        throw runtimeError(
          "TEAM_CONFLICT",
          "the previous worktree of " + task.id + " belongs to another runtime and cannot be adopted; pass workspace_mode: inherit to retry in the main workspace",
          { task_id: task.id, reason: "worktree-handover-unavailable", previous_workspace: priorWorktreePath },
        );
      }
      throw runtimeError(
        "TEAM_CONFLICT",
        "the previous worktree of " + task.id + " is no longer available and cannot be verified; pass workspace_mode: inherit explicitly to retry in the main workspace instead of starting an empty worktree",
        { task_id: task.id, reason: "worktree-evidence-lost" },
      );
    }
    // Never widen unproven permissions when taking over from an external predecessor:
    // a writable successor requires BOTH read_only and allowed_tools to be established
    // by predecessor evidence or explicit caller authorization.
    const effectiveReadOnly = inheritedReadOnly === true;
    const effectiveTools = intersectAllowedTools(config.allowedTools, inheritedTools);
    const successorCanWrite = !effectiveReadOnly
      && effectiveTools.some((tool) => WRITE_TOOLS.has(tool) || tool === "run_command");
    const readOnlyProven = args.readOnly !== undefined || knownReadOnly !== undefined;
    const toolsProven = args.allowedTools !== undefined || knownTools !== undefined;
    if (previousOwner !== null && successorCanWrite && (!readOnlyProven || !toolsProven)) {
      throw runtimeError(
        "TEAM_CONFLICT",
        "cannot verify the previous permissions of " + redact(previousOwner) + " on " + task.id
          + "; pass read_only and allowed_tools explicitly before retrying with a writable model",
        { task_id: task.id, owner: redact(previousOwner), reason: "permissions-unproven" },
      );
    }
    // The previous owner keeps its other unfinished tasks: a retry replaces one
    // task, not a whole member. Enumerating them is mandatory; when the board
    // cannot be read the retry is refused rather than handing over blindly.
    const siblingTasks: string[] = [];
    if (previousOwner !== null) {
      const seen = new Set<string>();
      try {
        // Every unfinished or still-unaccepted piece of work keeps the old owner
        // relevant: blocked and interrupted tasks (readMemberWork does not list
        // them) plus completed tasks whose review verdict is still open.
        for (const status of ["in_progress", "interrupted", "blocked"] as const) {
          const refs = await collectTaskRefs(board, { status, owner: previousOwner });
          for (const ref of refs) {
            if (ref.id === task.id || seen.has(ref.id)) continue;
            seen.add(ref.id);
            siblingTasks.push(ref.id);
          }
        }
        const work = await board.readMemberWork(previousOwner);
        for (const entry of work.pendingReview) {
          if (entry.id === task.id || seen.has(entry.id)) continue;
          seen.add(entry.id);
          siblingTasks.push(entry.id);
        }
      } catch {
        throw runtimeError(
          "TEAM_CONFLICT",
          "cannot enumerate the other tasks of " + state.redact(previousOwner) + "; retry refused until the board is readable",
          { task_id: task.id, owner: state.redact(previousOwner), reason: "owner-work-unknown" },
        );
      }
    }
    // A member that keeps other work stays alive; its worktree can only be shared
    // while it is not actively writing into it.
    const keepsPreviousOwner = previousOwner !== null && localLive && siblingTasks.length > 0;
    if (keepsPreviousOwner && priorMode === "worktree" && desiredMode === "worktree" && statusOf(previousRecord) === "running") {
      throw runtimeError(
        "TEAM_CONFLICT",
        "the previous owner of " + task.id + " is still writing in its worktree; wait for it to settle or pass workspace_mode: inherit",
        { task_id: task.id, owner: state.redact(previousOwner), reason: "worktree-busy", previous_workspace: priorWorktreePath },
      );
    }
    // A worktree can be handed to the successor only while this process holds its
    // real worktree lease: a live record reserves it, a failed retry already reserved it.
    const handoverLease: WorkspaceLease | null = desiredMode === "worktree" ? priorLease : null;
    // Compact context: the previous failure reason plus a scoped changed-file list.
    const failureParts: string[] = [];
    if (task.status_reason !== undefined) failureParts.push("上次中断原因：" + task.status_reason);
    if (task.output !== undefined && task.output.trim().length > 0) {
      failureParts.push("上次输出：" + boundedText(task.output.trim(), 1_500));
    }
    let changedFiles: string[] = [];
    let changedRows = 0;
    let sampleOnly = false;
    const diffNotes: string[] = [];
    try {
      const diff = await getScopedTaskDiff(board, {
        taskId: task.id,
        includeWorkspaceFallback: false,
        redact,
        ...(priorWorktreePath === undefined ? {} : { worktreePath: priorWorktreePath }),
        ...(signal === undefined ? {} : { signal }),
      });
      if (diff.scopes_omitted) diffNotes.push("未覆盖全部写域");
      if (diff.files_omitted) diffNotes.push("文件列表有省略");
      if (diff.directories_collapsed) diffNotes.push("未跟踪目录已折叠");
      if (!diff.available || diff.partial) diffNotes.push("Git 差异读取失败，可重试");
      sampleOnly = diffNotes.length > 0;
      // Patch bytes do not determine whether the status list is complete.
      if (diff.truncated) diffNotes.push("补丁已截断");
      changedRows = diff.files.length;
      changedFiles = diff.files
        .slice(0, 16)
        .map((file) => (file.status.length === 0 ? file.path : file.path + " (" + file.status + ")"));
    } catch {
      // Attribution is advisory; a non-git workspace or a failed probe never blocks a retry.
      diffNotes.push("Git 差异读取失败，可重试");
    }
    let committedFiles: string[] = [];
    let totalCommittedFiles = 0;
    let committedAttributionUncertain = false;
    if (priorWorktreePath !== undefined) {
      const scopes = Array.isArray(task.write_scopes) && task.write_scopes.length > 0 ? task.write_scopes : undefined;
      if (scopes !== undefined) {
        try {
          const preflight = await checkWorktreeMergeConflicts({
            workspaceRoot: state.workspaceRoot,
            worktreePath: priorWorktreePath,
            writeScopes: scopes,
            redact,
            ...(signal === undefined ? {} : { signal }),
          });
          if (preflight.ok) {
            if (preflight.has_conflicts) {
              committedAttributionUncertain = true;
            } else {
              const outOfScope = new Set(preflight.out_of_scope_files);
              const scopedCommitted = (preflight.committed_changed_files ?? [])
                .filter((file) => !outOfScope.has(file));
              totalCommittedFiles = scopedCommitted.length;
              committedFiles = scopedCommitted.slice(0, 16);
            }
          }
        } catch {
          committedFiles = [];
          totalCommittedFiles = 0;
        }
      }
    }
    const name = await this.uniqueRetryMemberName(state, task.id);
    const newMemberId = MEMBER_ID_PREFIX + name;
    if (signal?.aborted || (localLive && (previousRecord.killed
      || adoptableWorktreeLease(previousRecord.workspaceLease) !== priorLease
      || (keepsPreviousOwner && handoverLease && statusOf(previousRecord) === "running")))) {
      throw runtimeError("TEAM_CONFLICT", "The source workspace changed during preflight; refresh before retrying.");
    }
    const pending = task.status === "pending";
    const assigned = await board.updateTask(pending
      ? {
        taskId: task.id,
        expectedRevision: task.revision,
        action: "claim",
        caller: newMemberId,
        callerRole: "member",
      }
      : {
        taskId: task.id,
        expectedRevision: task.revision,
        action: "reassign",
        caller: "lead",
        callerRole: "lead",
        owner: newMemberId,
      });
    // Only stop the previous live member once the CAS ownership transfer succeeded.
    // A member that still owns other tasks keeps running; its worktree lease is
    // shared by reference count instead of being moved out from under it.
    let previousOwnerStopped = false;
    this.retainHandoverEnvelope(state, task.id, {
      lease: handoverLease,
      mode: desiredMode,
      ...(desiredMode === "worktree" && priorWorktreePath !== undefined ? { workspacePath: priorWorktreePath } : {}),
      previousOwner,
      failedMemberId: newMemberId,
      failedRevision: assigned.revision,
      ...(inheritedReadOnly === undefined ? {} : { readOnly: inheritedReadOnly }),
      ...(inheritedTools === undefined ? {} : { allowedTools: [...inheritedTools] }),
      ...(knownMaxTurns === undefined ? {} : { requestedMaxTurns: knownMaxTurns }),
      ...(knownMaxTokens === undefined ? {} : { maxTotalTokens: knownMaxTokens }),
      ...(knownMaxCost === undefined ? {} : { maxCostUsd: knownMaxCost }),
      ...(knownAutoClaim === undefined ? {} : { autoClaim: knownAutoClaim }),
    });
    if (localLive && handoverLease !== null && keepsPreviousOwner) {
      handoverLease.sharedWriters = true;
    }
    if (handoverLease !== null) this.handoverLeases.set(handoverMemberKey(state, newMemberId), handoverLease);
    if (!keepsPreviousOwner) {
      if (previousRecord !== undefined && !previousRecord.killed) {
        await this.deps.stopPreviousOwner(previousRecord).catch(() => undefined);
        previousOwnerStopped = previousRecord.killed;
      }
    }
    const revision = assigned.revision;
    const rolePrompt = [
      "You are the retry owner of task " + task.id + " on this Agent Team board.",
      "The previous attempt did not finish on the previous model. Re-read the task and its revision before acting,",
      "keep every change inside its write_scopes, and prefer the files the previous attempt already touched",
      "instead of rewriting unrelated code.",
      ...(desiredMode === "worktree" && priorWorktreePath !== undefined
        ? ["The previous attempt's worktree was handed over: keep working in " + priorWorktreePath + ", not the main workspace."]
        : []),
      ...(inheritedReadOnly === true ? ["This retry runs read-only: report findings instead of editing files."] : []),
    ].join("\n");
    // P1-4 (R17): prioritize current task goals, acceptance description,
    // worktree instructions and user correction hints ahead of prior-owner
    // failure details and file lists so long history never truncates instructions.
    const primarySections = [
      "重试任务 " + task.id + "：" + task.subject,
      "",
      "请先用 team_task_get 读取 " + task.id + " 的当前 revision，再按 write_scopes 完成工作，并以 team_task_update complete 交回。",
      ...(args.hint === undefined || args.hint.trim().length === 0 ? [] : ["", "用户补充说明：", args.hint.trim()]),
      ...(desiredMode === "worktree" && priorWorktreePath !== undefined
        ? ["", "工作区：沿用上次工作树 " + priorWorktreePath + "，不要在主工作区重复同一改动。"]
        : []),
      "",
      "任务描述：",
      task.description ?? "(无)",
    ];
    const primaryText = boundedText(primarySections.join("\n"), MAX_INITIAL_MESSAGE_LENGTH);
    const fitFileList = (title: string, sample: readonly string[], total: number, budget: number, inexact = false): string => {
      if (budget <= title.length + 1) return "";
      const bodyBudget = budget - title.length - 1;
      const omission = (count: number) => inexact ? "- …（仅列部分样本）" : `- … (+${count} more files omitted, total ${total})`;
      const shown: string[] = [];
      let used = 0;
      for (const file of sample) {
        const line = "- " + file;
        const omittedAfter = total - (shown.length + 1);
        const footerReserve = omittedAfter > 0 ? 1 + omission(omittedAfter).length : 0;
        const lineCost = (shown.length > 0 ? 1 : 0) + line.length;
        if (used + lineCost + footerReserve > bodyBudget) break;
        shown.push(line);
        used += lineCost;
      }
      const omitted = total - shown.length;
      if (omitted > 0) {
        const footer = omission(omitted);
        if (shown.length === 0) {
          if (footer.length > bodyBudget) return "";
          shown.push(footer);
        } else {
          shown.push(footer);
        }
      }
      return shown.length > 0 ? `${title}\n${shown.join("\n")}` : "";
    };
    const secondarySeparator = "\n\n---\n";
    const secondaryBudget = MAX_INITIAL_MESSAGE_LENGTH - primaryText.length - secondarySeparator.length;
    let initialMessage = primaryText;
    if (secondaryBudget >= 32) {
      const metaParts = [
        ...(diffNotes.length ? ["上次改动汇总：" + diffNotes.join("；")] : []),
        "上次负责人：" + (previousOwner ?? "无（此前无人认领）"),
        ...failureParts,
        ...(diffNotes.length === 0 && changedRows === 0 && totalCommittedFiles === 0 && !committedAttributionUncertain
          ? ["上次改动文件：无可归因记录"]
          : []),
        ...(committedAttributionUncertain
          ? ["上次工作树存在合并冲突，已提交改动归因不确定，请先核对工作树中的提交历史。"]
          : []),
        ...(siblingTasks.length === 0
          ? []
          : keepsPreviousOwner
            ? ["", "旧成员的其它在途任务（本次重试不会转交，仍留在原负责人名下；不要认领或修改它们）：", ...siblingTasks.map((id) => "- " + id)]
            : ["", "原负责人名下的其它未结任务（本次重试不会转交；需要处理时请由 lead 重新分配）：", ...siblingTasks.map((id) => "- " + id)]),
      ];
      const fileSpecs: Array<{ title: string; sample: readonly string[]; total: number; inexact?: boolean }> = [
        ...(changedFiles.length > 0
          ? [{ title: sampleOnly ? "上次改动样本（按 write_scopes 归因，仅供参考）：" : "上次改动文件（按 write_scopes 归因，仅供参考）：",
            sample: changedFiles, total: changedRows, inexact: sampleOnly }]
          : []),
        ...(committedFiles.length > 0
          ? [{ title: "上次工作树中已提交但尚未合入的改动文件（按 write_scopes 归因，仅供参考）：", sample: committedFiles, total: totalCommittedFiles }]
          : []),
      ];
      const fileReserve = fileSpecs.length > 0 ? Math.min(Math.floor(secondaryBudget * 0.5), 2_400) : 0;
      const metaBudget = Math.max(32, secondaryBudget - fileReserve);
      const metaText = boundedText(metaParts.join("\n"), metaBudget);
      const secondaryParts: string[] = metaText.length > 0 ? [metaText] : [];
      let remainingSecondary = secondaryBudget - metaText.length;
      for (let i = 0; i < fileSpecs.length; i += 1) {
        const spec = fileSpecs[i]!;
        const sepCost = secondaryParts.length > 0 ? 1 : 0;
        const remainingLists = fileSpecs.length - i;
        const share = remainingLists > 1
          ? Math.floor((remainingSecondary - sepCost) / remainingLists)
          : remainingSecondary - sepCost;
        if (share <= 0) break;
        const block = fitFileList(spec.title, spec.sample, spec.total, share, spec.inexact);
        if (block.length > 0) {
          secondaryParts.push(block);
          remainingSecondary -= sepCost + block.length;
        }
      }
      const secondaryText = secondaryParts.join("\n");
      if (secondaryText.length > 0) {
        initialMessage = `${primaryText}${secondarySeparator}${secondaryText}`;
      }
    }
    // The successor keeps the previous attempt's execution envelope: same turn
    // allowance, same per-prompt budgets and the same automation preference.
    try {
      const spawned = await this.deps.spawn(board, {
        name,
        modelAlias: config.alias,
        rolePrompt,
        initialMessage,
        workspaceMode: desiredMode,
        ...(inheritedTools === undefined ? {} : { allowedTools: inheritedTools }),
        ...(inheritedReadOnly === undefined ? {} : { readOnly: inheritedReadOnly }),
        ...(args.contextMode === undefined ? {} : { contextMode: args.contextMode }),
        ...(args.contextMode === "fork" && previousOwner !== null ? { forkFromMemberId: previousOwner } : {}),
        ...(args.streamFn === undefined ? {} : { streamFn: args.streamFn }),
        ...(knownMaxTurns === undefined ? {} : { maxTurns: knownMaxTurns }),
        ...(knownMaxTokens === undefined ? {} : { maxTotalTokens: knownMaxTokens }),
        ...(knownMaxCost === undefined ? {} : { maxCostUsd: knownMaxCost }),
        ...(knownAutoClaim === true ? { autoClaim: true } : {}),
      }, signal);
      // The successor adopted the workspace itself, so the reservation is spent.
      this.consumePendingHandover(state, task.id);
      this.handoverLeases.delete(handoverMemberKey(state, spawned.member_id));
      return {
        task_id: task.id,
        revision,
        member_id: spawned.member_id,
        model_alias: spawned.model_alias,
        status: "running",
        previous_owner: previousOwner,
        workspace_mode: desiredMode,
        workspace_path: spawned.workspace_path,
        ...(desiredMode === "worktree" && priorWorktreePath !== undefined ? { previous_worktree_path: priorWorktreePath } : {}),
        previous_owner_stopped: previousOwnerStopped,
        sibling_tasks: siblingTasks,
      };
    } catch (error) {
      // Never leave the task owned by a member that never started or a dead prior owner: mark interrupted cleanly.
      let interruptedRevision = assigned.revision;
      try {
        const marked = await board.markTaskInterrupted({
          taskId: task.id,
          reason: "retry_spawn_failed",
          expectedOwner: newMemberId,
          expectedRevision: assigned.revision,
        });
        if (marked !== null) interruptedRevision = marked.revision;
      } catch {
        // Best effort; the original spawn failure is the real error.
      }
      this.bindPendingHandoverRevision(state, task.id, newMemberId, interruptedRevision);
      throw error;
    } finally {
      // On failure the pending reservation survives for the next retry; only the
      // transient adoption reference of this attempt is dropped.
      this.handoverLeases.delete(handoverMemberKey(state, newMemberId));
    }
  }

  /** A fresh, unused, filesystem-safe member name for a retry of one task. */
  private async uniqueRetryMemberName(state: BoardState, taskId: string): Promise<string> {
    const slug = taskId.toLowerCase().replace(/[^a-z0-9._-]/gu, "-").replace(/^[^a-z0-9]+/u, "").slice(0, 56);
    const base = slug.length === 0 ? "retry" : "retry-" + slug;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const candidate = base + "-" + randomBytes(3).toString("hex");
      if (state.redact(candidate) !== candidate) continue;
      const memberId = MEMBER_ID_PREFIX + candidate;
      if (state.members.has(memberId)) continue;
      try {
        // A run record from an earlier process would make spawn() refuse this name.
        await nodeFsp.lstat(path.join(state.externalDir, memberFileName(memberId)));
        continue;
      } catch {
        return candidate;
      }
    }
    return "retry-" + randomBytes(8).toString("hex");
  }

  /** Reserves the execution envelope (and optional worktree lease) across a retry handover. */
  private retainHandoverEnvelope(
    state: BoardState,
    taskId: string,
    input: {
      readonly lease: WorkspaceLease | null;
      readonly mode: "inherit" | "worktree";
      readonly workspacePath?: string;
      readonly previousOwner: string | null;
      readonly failedMemberId: string;
      readonly failedRevision: number;
      readonly readOnly?: boolean;
      readonly allowedTools?: readonly WorkspaceToolName[];
      readonly requestedMaxTurns?: number;
      readonly maxTotalTokens?: number;
      readonly maxCostUsd?: number;
      readonly autoClaim?: boolean;
    },
  ): PendingHandover {
    const key = handoverKey(state, taskId);
    const existing = this.pendingHandovers.get(key);
    const nextLease = input.lease;
    if (existing?.lease !== nextLease) {
      if (nextLease !== null) {
        nextLease.references += 1;
      }
      if (existing !== undefined && existing.lease !== null) {
        if (--existing.lease.references <= 0) {
          void existing.lease.cleanup().catch(() => undefined);
        }
      }
    }
    const handover: PendingHandover = {
      lease: nextLease,
      workspaceRoot: state.workspaceRoot,
      ...(input.workspacePath === undefined ? {} : { workspacePath: input.workspacePath }),
      mode: input.mode,
      previousOwner: input.previousOwner,
      failedMemberId: input.failedMemberId,
      failedRevision: input.failedRevision,
      createdAt: existing?.createdAt ?? Date.now(),
      ...(input.readOnly === undefined ? {} : { readOnly: input.readOnly }),
      ...(input.allowedTools === undefined ? {} : { allowedTools: input.allowedTools }),
      ...(input.requestedMaxTurns === undefined ? {} : { requestedMaxTurns: input.requestedMaxTurns }),
      ...(input.maxTotalTokens === undefined ? {} : { maxTotalTokens: input.maxTotalTokens }),
      ...(input.maxCostUsd === undefined ? {} : { maxCostUsd: input.maxCostUsd }),
      ...(input.autoClaim === undefined ? {} : { autoClaim: input.autoClaim }),
    };
    this.pendingHandovers.set(key, handover);
    return handover;
  }

  /** Binds the retained retry envelope to the task revision written by markTaskInterrupted. */
  private bindPendingHandoverRevision(
    state: BoardState,
    taskId: string,
    failedMemberId: string,
    failedRevision: number,
  ): void {
    const existing = this.pendingHandovers.get(handoverKey(state, taskId));
    if (existing !== undefined && existing.failedMemberId === failedMemberId) {
      existing.failedRevision = failedRevision;
    }
  }

  /** Spends a pending reservation once its retry successor adopted the workspace. */
  private consumePendingHandover(state: BoardState, taskId: string): void {
    const key = handoverKey(state, taskId);
    const handover = this.pendingHandovers.get(key);
    if (handover === undefined) return;
    this.pendingHandovers.delete(key);
    if (handover.lease === null) return;
    if (--handover.lease.references > 0) return;
    void handover.lease.cleanup().catch(() => undefined);
  }

  /** Releases every handover lease nobody adopted (failed retries, shutdown). */
  async releasePendingHandovers(): Promise<void> {
    for (const handover of this.pendingHandovers.values()) {
      if (handover.lease === null) continue;
      if (--handover.lease.references > 0) continue;
      await handover.lease.cleanup().catch(() => undefined);
    }
    this.pendingHandovers.clear();
    this.handoverLeases.clear();
  }
}
