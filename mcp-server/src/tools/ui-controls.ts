import type { RuntimeControlHandler } from '../runtime-control.js';
import type { TaskBoard } from '../task-board.js';
import type { ToolContext } from './context.js';
import { TeamError } from '../types.js';
import { uiI18n } from '../ui/display-helpers.js';
import { z } from 'zod/v4';
import { realpathSync } from 'node:fs';
import * as path from 'node:path';
import { MAX_MODEL_ALIAS_LENGTH, TURN_REASONING_EFFORTS, WORKSPACE_TOOL_NAMES } from '../external/config.js';
import { REDACTED, type Redactor } from '../external/redaction-shapes.js';
import type { WorktreeCheckResult, WorktreeMergeResult, WorktreeTaskBinding } from '../worktree-merge.js';
import { deferTool, externalMemberId, validateExternal } from './shared.js';
import { uiBoundArgs, uiTaskId, uiResult, uiTextDescriptor, uiTextRedactor } from './ui-common.js';

const uiMemberActionArgs = z.strictObject({
  member_id: externalMemberId,
  expected_created_at: z.int().positive().optional(),
  action: z.enum(['message', 'continue', 'kill']),
  message: z.string().min(1).max(16_384).optional(),
  delivery: z.enum(['steering', 'follow_up']).optional(),
  extra_turns: z.int().min(1).max(1000).optional(),
  extra_tokens: z.number().int().positive().max(10_000_000).optional(),
  extra_cost_usd: z.number().positive().max(1_000_000).optional(),
});
const uiReassignRetryArgs = z.strictObject({
  task_id: uiTaskId,
  model_alias: z.string().min(1).max(MAX_MODEL_ALIAS_LENGTH),
  /**
   * Optimistic-concurrency guard for handing the task to a new member: the retry
   * only proceeds while the task is still on this revision and owned by this member.
   */
  expected_revision: z.int().min(1).optional(),
  expected_owner: z.string().min(5).max(68).regex(/^ext:/u).optional(),
  hint: z.string().max(4000).optional(),
  allowed_tools: z.array(z.enum(WORKSPACE_TOOL_NAMES)).max(WORKSPACE_TOOL_NAMES.length).optional(),
  read_only: z.boolean().optional(),
  context_mode: z.enum(['fresh', 'fork']).optional(),
  workspace_mode: z.enum(['inherit', 'worktree']).optional(),
});
const uiMemberSwitchModelArgs = z.strictObject({
  member_id: externalMemberId,
  expected_created_at: z.int().positive().optional(),
  model_alias: z.string().min(1).max(MAX_MODEL_ALIAS_LENGTH),
  reasoning_effort: z.enum(TURN_REASONING_EFFORTS).optional(),
});
const uiWorktreeCheckArgs = z.strictObject({
  member_id: externalMemberId.optional(),
  worktree_path: z.string().min(1).max(4096).optional(),
  task_id: uiTaskId.optional(),
  strategy: z.enum(['squash', 'merge']).optional(),
});
const uiWorktreeQueryArgs = uiWorktreeCheckArgs.extend({ path_only: z.boolean().optional() });
const uiWorktreeMergeArgs = uiWorktreeCheckArgs.extend({
  strategy: z.enum(['squash', 'merge']).default('squash'),
  confirmed: z.boolean(),
  commit_message: z.string().max(500).optional(),
  confirmation_id: z.string().min(1).max(128).optional(),
});
const uiWorktreeGcArgs = z.strictObject({
  dry_run: z.boolean().optional(),
});

export const controlTools = [
  deferTool('team_ui_member_action', 'Message, continue or stop a live member.', uiBoundArgs.extend(uiMemberActionArgs.shape)),
  deferTool('team_ui_task_reassign_retry', 'Hand the task to a new member on the requested model. Keep the previous owner if it still has other work.', uiBoundArgs.extend(uiReassignRetryArgs.shape)),
  deferTool('team_ui_member_switch_model', 'Switch a live member’s model for future turns.', uiBoundArgs.extend(uiMemberSwitchModelArgs.shape)),
  deferTool('team_ui_worktree_check', 'Check merge conflicts or show the runtime worktree for a member.', uiBoundArgs.extend(uiWorktreeQueryArgs.shape), true),
  deferTool('team_ui_worktree_merge', 'Merge a clean worktree after confirmation. Keeps branches.', uiBoundArgs.extend(uiWorktreeMergeArgs.shape)),
  deferTool('team_ui_worktree_gc', 'Remove only merged, clean, inactive plugin worktrees.', uiBoundArgs.extend(uiWorktreeGcArgs.shape)),
];

interface ControlResponse {
  body: Record<string, unknown>;
  textFallback?: Record<string, unknown>;
}

function privatePath(value: string, redact: Redactor): boolean {
  return value.includes(REDACTED) || /[\x00-\x1f\x7f]/u.test(value) || redact(value) !== value;
}

function worktreeMessage(result: Pick<WorktreeCheckResult, "message" | "message_i18n">, redact: Redactor, unavailable: string) {
  // Git diagnostics without a known display descriptor may embed arbitrary repository paths.
  return result.message_i18n === undefined ? { message: unavailable }
    : { message: redact(result.message), message_i18n: uiTextDescriptor(result.message_i18n, redact) };
}

function worktreeCheckText(result: WorktreeCheckResult, options: { workspaceRoot: string; worktreePath: string; redact: Redactor }) {
  const redact = uiTextRedactor(options.redact);
  const privateFile = (file: string) => privatePath(file, redact) || path.win32.isAbsolute(file)
    || /^[A-Za-z]:/u.test(file) || file.split(/[\\/]/u).includes('..');
  let withheld = privatePath(options.workspaceRoot, redact) || privatePath(options.worktreePath, redact);
  const displayPaths = (files: string[]) => files.map(file => {
    if (!privateFile(file)) return file;
    withheld = true;
    return REDACTED;
  });
  const conflict_files = displayPaths(result.conflict_files);
  const changed_files = displayPaths(result.changed_files);
  const out_of_scope_files = displayPaths(result.out_of_scope_files);
  withheld ||= result.historical_changed_files.some(privateFile) || result.committed_changed_files?.some(privateFile) === true;
  // Do not let a text-only host arm merge when the operator cannot inspect the original paths.
  const can_merge = !withheld && result.can_merge;
  return {
    ok: result.ok, can_merge, scoped: result.scoped, worktree_head: result.worktree_head,
    conflict_files, changed_files, out_of_scope_files,
    ...(can_merge && result.confirmation_id !== undefined && {
      confirmation_id: result.confirmation_id, confirmation_expires_at: result.confirmation_expires_at,
    }),
    ...(withheld ? { message: 'Automatic merge is unavailable because sensitive paths were withheld. Review the changes in the workspace before merging.' }
      : worktreeMessage(result, redact, 'Unable to check the Git worktree safely.')),
  };
}

function worktreeMergeText(result: WorktreeMergeResult, redact: Redactor) {
  const { merged, outcome, committed, staged } = result;
  const message = result.commit_failed === true
    ? { message: 'Changes were staged but Git commit failed. Check git status before committing manually.',
      message_i18n: uiI18n('backend.worktree.squashCommitFailed', { detail: REDACTED }) }
    : worktreeMessage(result, redact, 'Check git status to verify the worktree merge.');
  return { merged, outcome, committed, staged, ...message };
}

/** Same directory identity the merge preflight uses (case-folded on Windows). */
function canonicalPathKey(value: string): string {
  const resolved = path.resolve(value);
  let real = resolved;
  try {
    real = realpathSync(resolved);
  } catch {
    real = resolved;
  }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

/**
 * Completion is not acceptance (v0.6.3): a task may only be merged once its
 * current revision passed review. Legacy boards without review fields keep the
 * manual merge path so an existing operator flow is not removed.
 */
function assertTaskMergeAccepted(task: {
  readonly status: string;
  readonly revision: number;
  readonly accepted?: unknown;
  readonly review_status?: unknown;
  readonly review_accepted_revision?: unknown;
}): void {
  if (task.status !== 'completed') {
    throw new TeamError('TEAM_CONFLICT', '任务尚未完成，不能合入主工作区。', { message_i18n: uiI18n('backend.uiControl.error.taskIncomplete') });
  }
  // v0.6.3: the board acceptance predicate (accepted) is authoritative because it
  // covers the independent verdict, the accepted revision and the evidence digest.
  // A completed-but-unaccepted task must never reach the merge preflight.
  if (task.accepted === false) {
    throw new TeamError('TEAM_CONFLICT', '任务尚未通过验收（或验收后又发生了修改），请完成审阅后再合入主工作区。', { message_i18n: uiI18n('backend.uiControl.error.acceptanceMissing') });
  }
  if (task.accepted === true) return;
  // Legacy shape (no accepted flag): fall back to the review fields.
  const acceptedRevision = task.review_accepted_revision;
  if (typeof acceptedRevision === 'number' && Number.isInteger(acceptedRevision)) {
    if (acceptedRevision !== task.revision) {
      throw new TeamError('TEAM_CONFLICT', '任务在验收后又发生了修改，请重新验收后再合入。', { message_i18n: uiI18n('backend.uiControl.error.acceptanceStale') });
    }
    return;
  }
  if (typeof task.review_status === 'string'
    && task.review_status !== 'passed' && task.review_status !== 'caught_and_fixed') {
    throw new TeamError('TEAM_CONFLICT', '任务尚未通过审阅，不能合入主工作区。', { message_i18n: uiI18n('backend.uiControl.error.reviewMissing') });
  }
}

/** App and Sidecar authorize the board separately, then run the same validated action. */
export function registerUiControls(context: ToolContext, requireView: (token: string) => TaskBoard) {
  const { assertActive, boardFor, externalRuntime, verifyRedactorFor } = context;

  async function worktreeOptions(board: TaskBoard, args: z.infer<typeof uiWorktreeCheckArgs>) {
    const task = args.task_id ? await board.getTask({ taskId: args.task_id }) : undefined;
    if (task !== undefined) {
      // Task-scoped merges must be bound to the task's current owner and completion
      // state. A bare member id or an arbitrary path must not smuggle another tree in.
      if (task.owner === null || task.owner === undefined || task.owner === '') {
        throw new TeamError('TEAM_INVALID_ARGUMENT', '任务还没有归属成员，无法合入成员工作树。', { message_i18n: uiI18n('backend.uiControl.error.taskUnowned') });
      }
      if (args.member_id !== undefined && args.member_id !== task.owner) {
        throw new TeamError('TEAM_INVALID_ARGUMENT', 'member_id 与任务当前 owner 不一致，请刷新任务后重试。', { message_i18n: uiI18n('backend.uiControl.error.ownerMismatch') });
      }
      assertTaskMergeAccepted(task);
    }
    const ownerMemberId = task?.owner ?? args.member_id;
    const explicitPath = args.worktree_path?.trim() || undefined;
    let livePath: string | undefined;
    let leaseCreatedAt: number | undefined;
    if (ownerMemberId !== undefined && context.currentRuntime !== undefined) {
      const runtime = await context.currentRuntime;
      livePath = runtime.getWorktreePath(board, ownerMemberId) ?? undefined;
      if (task !== undefined && livePath !== undefined && livePath !== '') {
        // The member generation (created_at) is the runtime lease identity: a member
        // released and re-created under the same id gets a new generation, so the
        // frozen confirmation must not let the new incarnation merge the old tree.
        try {
          const snapshot = await runtime.status(board, ownerMemberId);
          const createdAt = (snapshot as { created_at?: unknown }).created_at;
          if (typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt) || createdAt < 1) {
            throw new TeamError('TEAM_CONFLICT', '无法确认任务成员工作树的运行实例身份，请刷新任务后重试。', { message_i18n: uiI18n('backend.uiControl.error.runtimeIdentity') });
          }
          leaseCreatedAt = createdAt;
        } catch (error) {
          if (error instanceof TeamError) throw error;
          throw new TeamError('TEAM_CONFLICT', '任务成员工作树已失效，无法确认运行实例身份，请刷新任务后重试。', { message_i18n: uiI18n('backend.uiControl.error.leaseExpired') });
        }
      }
    }
    if (task !== undefined) {
      // A task-level merge needs the lease holder, not just an operator-supplied path:
      // only the runtime can prove which tree belongs to the task's current owner.
      if (livePath === undefined || livePath === '') {
        throw new TeamError('TEAM_CONFLICT', '任务当前没有活动工作树，无法确认工作树归属，请先恢复成员工作树后再合入。', { message_i18n: uiI18n('backend.uiControl.error.noActiveWorktree') });
      }
      if (explicitPath !== undefined && canonicalPathKey(explicitPath) !== canonicalPathKey(livePath)) {
        throw new TeamError('TEAM_INVALID_ARGUMENT', 'worktree_path 与成员当前活动工作树不一致，请刷新后重试。', { message_i18n: uiI18n('backend.uiControl.error.worktreePathMismatch') });
      }
    }
    const worktreePath = task !== undefined ? livePath : (explicitPath ?? livePath);
    if (!worktreePath) {
      throw new TeamError('TEAM_INVALID_ARGUMENT', 'Provide worktree_path or an active member_id with a worktree.', { message_i18n: uiI18n('backend.uiControl.error.worktreeRequired') });
    }
    const redact = await verifyRedactorFor(board.workspaceRoot);
    const writeScopes = task ? [...task.write_scopes] : undefined;
    let binding: WorktreeTaskBinding | undefined;
    if (task !== undefined && task.owner) {
      if (leaseCreatedAt === undefined) {
        throw new TeamError('TEAM_CONFLICT', '无法确认任务成员工作树的运行实例身份，请刷新任务后重试。', { message_i18n: uiI18n('backend.uiControl.error.runtimeIdentity') });
      }
      // P1-06: freeze the complete board key (repository + state + board + task +
      // member generation) so a token issued for one board/instance cannot be
      // replayed against another repository, board or member incarnation.
      binding = {
        workspaceRoot: board.workspaceRoot,
        stateDir: board.stateDir,
        boardId: board.boardId, taskId: task.id, taskRevision: task.revision,
        owner: task.owner, memberId: task.owner, leaseCreatedAt,
      };
    }
    return {
      workspaceRoot: board.workspaceRoot,
      artifactBoardId: board.boardId,
      worktreePath,
      ...(writeScopes ? { writeScopes } : {}),
      ...(binding ? { task: binding } : {}),
      ...(args.strategy === undefined ? {} : { strategy: args.strategy }),
      redact,
    };
  }

  /**
   * Last-moment authority check for a task-level merge (P1-06/P2-16). It re-reads
   * the board task acceptance, owner and revision plus the runtime's live worktree
   * lease immediately before Git mutates the main worktree; any drift invalidates
   * the frozen confirmation instead of merging another task's tree.
   */
  async function assertTaskMergeStillCurrent(
    board: TaskBoard,
    options: { readonly task?: WorktreeTaskBinding; readonly worktreePath: string },
  ): Promise<void> {
    const binding = options.task;
    if (binding === undefined) return;
    const changed: string[] = [];
    if (board.boardId !== binding.boardId) changed.push('board_id');
    const fresh = await board.getTask({ taskId: binding.taskId });
    try {
      assertTaskMergeAccepted(fresh);
    } catch {
      changed.push('acceptance');
    }
    if (fresh.revision !== binding.taskRevision) changed.push('task_revision');
    if (fresh.owner !== binding.owner) changed.push('owner');
    let livePath: string | undefined;
    let liveCreatedAt: number | undefined;
    if (context.currentRuntime !== undefined) {
      const runtime = await context.currentRuntime;
      livePath = runtime.getWorktreePath(board, binding.owner) ?? undefined;
      if (livePath !== undefined) {
        try {
          const snapshot = await runtime.status(board, binding.owner);
          const createdAt = (snapshot as { created_at?: unknown }).created_at;
          if (typeof createdAt === 'number' && Number.isSafeInteger(createdAt) && createdAt > 0) {
            liveCreatedAt = createdAt;
          }
        } catch {
          // A vanished member lease is reported as a lease_generation drift below.
        }
      }
    }
    if (livePath === undefined || canonicalPathKey(livePath) !== canonicalPathKey(options.worktreePath)) {
      changed.push('worktree_path');
    }
    if (liveCreatedAt !== binding.leaseCreatedAt) changed.push('lease_generation');
    if (changed.length === 0) return;
    throw new TeamError(
      'TEAM_CONFLICT',
      '任务在预检后发生了变化（验收、归属、运行实例或工作树），请重新执行冲突预检后再合入。',
      { confirmation: 'stale', changed, message_i18n: uiI18n('backend.uiControl.error.preflightStale') },
    );
  }

  async function dispatch(name: string, board: TaskBoard, rawArgs: unknown, signal: AbortSignal, app: boolean): Promise<ControlResponse> {
    assertActive(signal);
    switch (name) {
      case 'team_ui_task_reassign_retry': {
        const args = validateExternal(uiReassignRetryArgs, rawArgs);
        assertActive(signal);
        const runtime = await externalRuntime();
        const retryOptions: Parameters<typeof runtime.retryTaskWithModel>[1] = {
          taskId: args.task_id,
          modelAlias: args.model_alias,
          ...(args.hint === undefined ? {} : { hint: args.hint }),
          ...(args.allowed_tools === undefined ? {} : { allowedTools: args.allowed_tools }),
          ...(args.read_only === undefined ? {} : { readOnly: args.read_only }),
          ...(args.context_mode === undefined ? {} : { contextMode: args.context_mode }),
        };
        // Carried through to the runtime retry so a swapped model keeps the original
        // workspace instead of silently falling back to the main workspace (P1-07).
        if (args.workspace_mode !== undefined) {
          (retryOptions as { workspaceMode?: 'inherit' | 'worktree' }).workspaceMode = args.workspace_mode;
        }
        // P1-07: the retry may only take over the task this request observed. The
        // runtime refuses a stale revision or a different owner instead of silently
        // reassigning work that was completed or moved meanwhile.
        if (args.expected_revision !== undefined) {
          (retryOptions as { expectedRevision?: number }).expectedRevision = args.expected_revision;
        }
        if (args.expected_owner !== undefined) {
          (retryOptions as { expectedOwner?: string }).expectedOwner = args.expected_owner;
        }
        const result = await runtime.retryTaskWithModel(board, retryOptions, signal);
        return { body: { ...result } };
      }
      case 'team_ui_member_switch_model': {
        const args = validateExternal(uiMemberSwitchModelArgs, rawArgs);
        if (context.currentRuntime === undefined) throw new TeamError('TEAM_EXTERNAL_MEMBER_NOT_FOUND', 'No live external teammate in this server.', { message_i18n: uiI18n('backend.uiControl.error.memberNotLive') });
        const runtime = await context.currentRuntime;
        assertActive(signal);
        if (args.expected_created_at !== undefined) runtime.assertMemberGeneration(board, args.member_id, args.expected_created_at);
        const result = await runtime.switchModel(board, args.member_id, args.model_alias,
          args.reasoning_effort === undefined ? undefined : { reasoningEffort: args.reasoning_effort });
        return { body: { ...result } };
      }
      case 'team_ui_member_action': {
        const args = validateExternal(uiMemberActionArgs, rawArgs);
        if (context.currentRuntime === undefined) throw new TeamError('TEAM_EXTERNAL_MEMBER_NOT_FOUND', 'No live external teammate in this server.', { message_i18n: uiI18n('backend.uiControl.error.memberNotLive') });
        if ((args.action === 'message') !== (args.message !== undefined)) {
          throw new TeamError('TEAM_INVALID_ARGUMENT', 'Supply a message only for the message action.', { message_i18n: uiI18n('backend.uiControl.error.messageOnly') });
        }
        if (args.action !== 'message' && args.delivery !== undefined) {
          throw new TeamError('TEAM_INVALID_ARGUMENT', 'Supply delivery only for the message action.', { message_i18n: uiI18n('backend.uiControl.error.deliveryOnly') });
        }
        if (args.action !== 'continue' && args.extra_turns !== undefined) {
          throw new TeamError('TEAM_INVALID_ARGUMENT', 'Supply extra_turns only for the continue action.', { message_i18n: uiI18n('backend.uiControl.error.turnsOnly') });
        }
        if (args.action !== 'continue' && (args.extra_tokens !== undefined || args.extra_cost_usd !== undefined)) {
          throw new TeamError('TEAM_INVALID_ARGUMENT', 'Supply extra_tokens or extra_cost_usd only for the continue action.', { message_i18n: uiI18n('backend.uiControl.error.budgetsOnly') });
        }
        if (args.extra_turns === undefined && (args.extra_tokens !== undefined || args.extra_cost_usd !== undefined)) {
          throw new TeamError('TEAM_INVALID_ARGUMENT', 'Supply extra_turns with extra_tokens or extra_cost_usd.', { message_i18n: uiI18n('backend.uiControl.error.budgetsRequireTurns') });
        }
        const runtime = await context.currentRuntime;
        assertActive(signal);
        if (args.expected_created_at !== undefined) runtime.assertMemberGeneration(board, args.member_id, args.expected_created_at);
        if (args.action === 'message' && args.message !== undefined) {
          if (!args.message.trim()) throw new TeamError('TEAM_INVALID_ARGUMENT', 'Supply a message for the message action.', { message_i18n: uiI18n('backend.uiControl.error.messageRequired') });
          const result = await runtime.message(board, {
            memberId: args.member_id,
            message: args.message,
            deliveryMode: args.delivery,
          });
          return { body: { member_id: result.member_id, delivery: result.delivery, status: result.status } };
        }
        if (args.action === 'continue') {
          const result = await runtime.continueMember(board, args.member_id, {
            ...(args.extra_turns === undefined ? {} : { extraTurns: args.extra_turns }),
            ...(args.extra_tokens === undefined ? {} : { extraTokens: args.extra_tokens }),
            ...(args.extra_cost_usd === undefined ? {} : { extraCostUsd: args.extra_cost_usd }),
            source: 'user',
          });
          return { body: { member_id: result.member_id, delivery: result.delivery, status: result.status } };
        }
        const result = await runtime.kill(board, args.member_id);
        return { body: {
          member_id: result.member_id, status: result.status, workspace_removed: result.workspace_removed,
          ...(!result.warning ? {} : { warning: 'Temporary workspace was retained; check team_external_status.' }),
        } };
      }
      case 'team_ui_worktree_check': {
        const args = validateExternal(uiWorktreeQueryArgs, rawArgs);
        if (args.path_only) {
          // Resolve from the current board, without probing Git or echoing caller-supplied paths.
          if (!args.member_id || args.worktree_path || args.task_id || args.strategy) {
            throw new TeamError('TEAM_INVALID_ARGUMENT', 'path_only requires only a member_id.', { message_i18n: uiI18n('backend.uiControl.error.pathOnly') });
          }
          const runtime = await context.currentRuntime;
          assertActive(signal);
          const path = runtime?.getWorktreePath(board, args.member_id);
          if (!path) return { body: { worktree_path: null } };
          const redact = await verifyRedactorFor(board.workspaceRoot);
          const worktree_path = redact(path);
          return { body: { worktree_path },
            ...(app && privatePath(path, uiTextRedactor(redact)) ? { textFallback: { worktree_path: null } } : {}),
          };
        }
        const { checkWorktreeMergeConflicts } = await import('../worktree-merge.js');
        assertActive(signal);
        const options = await worktreeOptions(board, args);
        const result = await checkWorktreeMergeConflicts(options);
        return { body: { ...result }, ...(app && { textFallback: worktreeCheckText(result, options) }) };
      }
      case 'team_ui_worktree_merge': {
        const args = validateExternal(uiWorktreeMergeArgs, rawArgs);
        const options = await worktreeOptions(board, args);
        const { mergeWorktreeIntoWorkspace } = await import('../worktree-merge.js');
        assertActive(signal);
        const result = await mergeWorktreeIntoWorkspace({
          ...options,
          strategy: args.strategy,
          confirmed: args.confirmed,
          ...(args.confirmation_id ? { confirmationId: args.confirmation_id } : {}),
          ...(args.commit_message ? { commitMessage: args.commit_message } : {}),
          ...(options.task === undefined ? {} : {
            revalidate: async () => { await assertTaskMergeStillCurrent(board, options); },
          }),
        });
        return { body: { ...result }, ...(app && { textFallback: worktreeMergeText(result, uiTextRedactor(options.redact)) }) };
      }
      case 'team_ui_task_diff': {
        const args = validateExternal(z.strictObject({
          task_id: uiTaskId,
          file_path: z.string().optional(),
          include_workspace_fallback: z.boolean().optional(),
        }), rawArgs);
        const redact = await verifyRedactorFor(board.workspaceRoot);
        const { getScopedTaskDiff } = await import('../ui/task-diff.js');
        assertActive(signal);
        const result = await getScopedTaskDiff(board, {
          taskId: args.task_id,
          file_path: args.file_path,
          includeDescription: true,
          includeWorkspaceFallback: args.include_workspace_fallback === true,
          ownerWorktree: async owner => (await context.currentRuntime)?.getWorktreePath(board, owner) ?? undefined,
          redact,
          signal,
        });
        return { body: { ...result } };
      }
      case 'team_ui_worktree_gc': {
        const args = validateExternal(uiWorktreeGcArgs, rawArgs);
        const redact = await verifyRedactorFor(board.workspaceRoot);
        const runtime = await context.currentRuntime;
        const { gcStaleWorktrees } = await import('../worktree-merge.js');
        assertActive(signal);
        const result = await gcStaleWorktrees({
          workspaceRoot: board.workspaceRoot,
          dryRun: args.dry_run === true,
          ...(runtime && { activeWorktreePaths: runtime.activeWorktreePaths(board.workspaceRoot) }),
          redact,
        });
        return { body: { ...result }, ...(app && { textFallback: {
          pruned: result.pruned,
          ...worktreeMessage(result, uiTextRedactor(redact), 'Unable to inspect Git worktrees safely.'),
        } }) };
      }
      default:
        throw new TeamError('TEAM_INVALID_ARGUMENT', 'Unsupported runtime control tool.', { message_i18n: uiI18n('backend.uiControl.error.unknownTool') });
    }
  }

  async function dispatchUiControl(name: string, rawArgs: unknown, signal: AbortSignal) {
    const { view_token, ...args } = validateExternal(uiBoundArgs.loose(), rawArgs);
    const { body, textFallback } = await dispatch(name, requireView(view_token), args, signal, true);
    return uiResult(body, { textFallback });
  }

  const handleRuntimeControlTool: RuntimeControlHandler = async (name, rawArgs, signal) => {
    assertActive(signal);
    const { workspace_root, board_id, ...args } = rawArgs;
    if (!workspace_root || typeof workspace_root !== 'string' || !board_id || typeof board_id !== 'string') {
      throw new TeamError('TEAM_INVALID_ARGUMENT', 'workspace_root and board_id are required.', { message_i18n: uiI18n('backend.uiControl.error.bindingRequired') });
    }
    const board = await boardFor({ workspace_root, board_id }, signal);
    return (await dispatch(name, board, args, signal, false)).body;
  };

  return { dispatchUiControl, handleRuntimeControlTool };
}
