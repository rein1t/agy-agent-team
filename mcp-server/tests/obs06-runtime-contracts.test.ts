import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ActivityModelUsage } from '../src/activity.js';
import type { ExternalProtocol, ModelSummary, ReasoningEffort, TurnReasoningEffort, WorkspaceToolName } from '../src/external/config.js';
import * as runtimeEntry from '../src/external/runtime.js';
import { ExternalRuntime } from '../src/external/runtime.js';
import type {
  ContinueMemberOptions, ExternalMemberStatus, ExternalRuntimeOptions, KillResult, MemberListSnapshot, MemberNotice,
  MemberSnapshot, MessageMemberArgs, MessageResult, RecoverInterruptedResult, RecoverReviewResult,
  ResumeInterruptedMemberArgs, ResumeMemberResult, RetryTaskWithModelArgs, RetryTaskWithModelResult, SpawnMemberArgs,
  SpawnResult, SwitchModelOptions, SwitchModelResult, UsageSnapshot, WaitMembersArgs, WaitMembersResult, WakeDispatchFailure,
} from '../src/external/runtime.js';
import type { TranscriptPage } from '../src/external/transcripts.js';
import { TaskBoard } from '../src/task-board.js';
import type { WakeInput, WakeKind } from '../src/wake-queue.js';

// Compile-time contracts against v0.7.2, checked by tsc rather than Vitest transpilation.
// Map public properties to flatten interface inheritance without losing readonly or optional modifiers.
type Assert<T extends true> = T;
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Shape<T> = { [K in keyof T]: T[K] };
type ShapeEqual<A, B> = Equal<Shape<A>, Shape<B>>;

type WorkspaceMode = 'inherit' | 'worktree';
type ContextMode = 'fresh' | 'fork';
type BudgetDimension = 'turns' | 'tokens' | 'cost';
type BudgetDimensionSnapshot = { dimension: BudgetDimension; used: number; limit: number; exhausted: boolean; detail?: string };

type PublicTypes = [
  Assert<ShapeEqual<ExternalRuntimeOptions, Readonly<{
    policyText: string;
    globalConfigPath?: string;
    home?: string;
    env?: NodeJS.ProcessEnv;
    streamFn?: StreamFn;
    wakeWriter?: (input: WakeInput) => Promise<unknown>;
  }>>>,
  Assert<ShapeEqual<SpawnMemberArgs, Readonly<{
    name: string;
    modelAlias: string;
    rolePrompt: string;
    initialMessage: string;
    allowedTools?: readonly WorkspaceToolName[];
    workspaceMode?: WorkspaceMode;
    reasoningEffort?: TurnReasoningEffort;
    streamFn?: StreamFn;
    readOnly?: boolean;
    maxTurns?: number;
    maxTotalTokens?: number;
    maxCostUsd?: number;
    toolWorkspaceRoot?: string;
    autoClaim?: boolean;
    contextMode?: ContextMode;
    forkFromMemberId?: string;
    reviewTaskId?: string;
    reviewWorkerId?: string;
    reviewTaskRevision?: number;
  }>>>,
  Assert<ShapeEqual<SpawnResult, {
    member_id: string; status: 'running'; model_alias: string; protocol: ExternalProtocol; workspace_path: string;
  }>>,
  Assert<ShapeEqual<MessageMemberArgs, Readonly<{
    memberId: string;
    message: string;
    reasoningEffort?: TurnReasoningEffort;
    deliveryMode?: 'steering' | 'follow_up';
  }>>>,
  Assert<ShapeEqual<WaitMembersArgs, Readonly<{
    memberIds?: readonly string[]; mode?: 'any' | 'all'; timeoutSeconds?: number;
  }>>>,
  Assert<ShapeEqual<MemberNotice, { member_id: string; at: string; summary: string }>>,
  Assert<ShapeEqual<WakeDispatchFailure, { member_id: string; kind: WakeKind; at: string; message: string }>>,
  Assert<ShapeEqual<WaitMembersResult, MemberListSnapshot & {
    reason: 'ready' | 'message' | 'timeout';
    messages: MemberNotice[];
    wake_failures?: WakeDispatchFailure[];
    notices_dropped?: number;
  }>>,
  Assert<ShapeEqual<MessageResult, {
    member_id: string;
    delivery: 'queued_steering' | 'queued_follow_up' | 'woken';
    status: ExternalMemberStatus;
    turn_count: number;
  }>>,
  Assert<ShapeEqual<ContinueMemberOptions, Readonly<{
    extraTurns?: number;
    extraTokens?: number;
    extraCostUsd?: number;
    retryCompaction?: boolean;
    source?: 'leader' | 'user';
  }>>>,
  Assert<ShapeEqual<ResumeInterruptedMemberArgs, Readonly<{
    memberId: string;
    modelAlias: string;
    rolePrompt: string;
    allowedTools?: readonly WorkspaceToolName[];
    workspaceMode?: WorkspaceMode;
    reasoningEffort?: TurnReasoningEffort;
    readOnly?: boolean;
    maxTurns?: number;
    maxTotalTokens?: number;
    maxCostUsd?: number;
    streamFn?: StreamFn;
  }>>>,
  Assert<ShapeEqual<ResumeMemberResult, SpawnResult & { resumed_tasks: string[]; resumed_messages: number }>>,
  Assert<ShapeEqual<RecoverInterruptedResult, { recovered: string[] }>>,
  Assert<ShapeEqual<RecoverReviewResult, { redispatched: string[]; pending_reviews: string[] }>>,
  Assert<ShapeEqual<SwitchModelOptions, Readonly<{ reasoningEffort?: TurnReasoningEffort }>>>,
  Assert<ShapeEqual<SwitchModelResult, {
    member_id: string;
    previous_model_alias: string;
    model_alias: string;
    protocol: ExternalProtocol;
    status: ExternalMemberStatus;
    max_turns: number;
    default_effort: ReasoningEffort;
    previous_reasoning_effort?: ReasoningEffort;
    reasoning_effort?: ReasoningEffort;
  }>>,
  Assert<ShapeEqual<RetryTaskWithModelArgs, Readonly<{
    taskId: string;
    modelAlias: string;
    hint?: string;
    allowedTools?: readonly WorkspaceToolName[];
    readOnly?: boolean;
    contextMode?: ContextMode;
    workspaceMode?: WorkspaceMode;
    expectedRevision?: number;
    expectedOwner?: string;
    streamFn?: StreamFn;
  }>>>,
  Assert<ShapeEqual<RetryTaskWithModelResult, {
    task_id: string;
    revision: number;
    member_id: string;
    model_alias: string;
    status: 'running';
    previous_owner: string | null;
    workspace_mode: WorkspaceMode;
    workspace_path: string;
    previous_worktree_path?: string;
    previous_owner_stopped: boolean;
    sibling_tasks: string[];
  }>>,
  Assert<ShapeEqual<KillResult, {
    member_id: string; status: 'killed'; turn_count: number; workspace_path: string; workspace_removed: boolean; warning?: string;
  }>>,
  Assert<Equal<ExternalMemberStatus, 'running' | 'idle' | 'blocked' | 'interrupted' | 'failed' | 'killed'>>,
  Assert<ShapeEqual<MemberListSnapshot, { members: MemberSnapshot[] }>>,
  Assert<ShapeEqual<MemberSnapshot, {
    readonly reasoning_effort?: ReasoningEffort;
    readonly prompt_tokens_used?: number;
    readonly prompt_tokens_limit?: number;
    readonly prompt_cost_used?: number;
    readonly prompt_cost_limit?: number;
    member_id: string;
    model_alias: string;
    protocol: ExternalProtocol;
    workspace_path: string;
    workspace_mode: WorkspaceMode;
    status: ExternalMemberStatus;
    turn_count: number;
    allowed_tools: WorkspaceToolName[];
    usage: UsageSnapshot;
    last_summary?: string;
    last_error?: string;
    read_only?: boolean;
    block_reason?: string;
    max_turns?: number;
    continue_turn_increment?: number;
    auto_continue_count?: number;
    max_auto_continues?: number;
    auto_continue_max_total_turns?: number;
    allow_leader_auto_continue?: boolean;
    compaction_count?: number;
    created_at: number;
    prompt_usage: UsageSnapshot;
    budget: {
      turns: BudgetDimensionSnapshot;
      tokens?: BudgetDimensionSnapshot;
      cost?: BudgetDimensionSnapshot;
      exhausted: BudgetDimension[];
      exceeded: boolean;
      hints?: string[];
      can_continue: boolean;
    };
    cost_estimable: boolean;
    usage_by_model?: ActivityModelUsage[];
  }>>,
  Assert<ShapeEqual<UsageSnapshot, {
    input: number; output: number; cache_read: number; cache_write: number; total_tokens: number;
    cost: { input: number; output: number; cache_read: number; cache_write: number; total: number };
  }>>,
];

type PublicConstructor = Assert<Equal<ConstructorParameters<typeof ExternalRuntime>, [options: ExternalRuntimeOptions]>>;
type PublicMethods = Assert<ShapeEqual<ExternalRuntime, {
  listModels(board: TaskBoard): ModelSummary[];
  spawn(board: TaskBoard, args: SpawnMemberArgs, signal?: AbortSignal): Promise<SpawnResult>;
  message(board: TaskBoard, args: MessageMemberArgs): Promise<MessageResult>;
  status(board: TaskBoard, memberId?: string): Promise<MemberSnapshot | MemberListSnapshot>;
  wakeAlerts(board: TaskBoard): { wake_failures: WakeDispatchFailure[]; notices_dropped: number };
  memberTranscript(board: TaskBoard, memberId: string, afterIndex?: number, limit?: number): Promise<TranscriptPage>;
  memberTranscriptTail(board: TaskBoard, memberId: string, limit?: number): Promise<TranscriptPage>;
  memberTranscriptBefore(board: TaskBoard, memberId: string, beforeIndex: number, limit?: number): Promise<TranscriptPage>;
  wait(board: TaskBoard, args?: WaitMembersArgs, signal?: AbortSignal): Promise<WaitMembersResult>;
  assertMemberGeneration(board: TaskBoard, memberId: string, expectedCreatedAt: number): void;
  kill(board: TaskBoard, memberId: string): Promise<KillResult>;
  activeWorktreePaths(workspaceRoot: string): string[];
  activeBoardIdsForWorkspace(workspaceRoot: string): Set<string>;
  protectedBoardIdsForWorkspace(workspaceRoot: string): Set<string>;
  evictInactiveBoard(workspaceRoot: string, stateDir: string, boardId: string, cached?: TaskBoard): Promise<() => void>;
  switchModel(board: TaskBoard, memberId: string, newModelAlias: string, options?: SwitchModelOptions): Promise<SwitchModelResult>;
  retryTaskWithModel(board: TaskBoard, args: RetryTaskWithModelArgs, signal?: AbortSignal): Promise<RetryTaskWithModelResult>;
  close(): Promise<void>;
  getWorktreePath(board: TaskBoard, memberId: string): string | null;
  continueMember(board: TaskBoard, memberId: string, options?: ContinueMemberOptions): Promise<MessageResult>;
  recoverInterruptedTasks(board: TaskBoard): Promise<RecoverInterruptedResult>;
  recoverReviewTasks(board: TaskBoard, mode?: 'observe' | 'redispatch'): Promise<RecoverReviewResult>;
  resumeInterruptedMember(board: TaskBoard, args: ResumeInterruptedMemberArgs, signal?: AbortSignal): Promise<ResumeMemberResult>;
}>>;

// No v0.7.2 façade-private declarations may become importable, even as type-only exports.
// @ts-expect-error Queue provenance is internal to runtime.
type PrivateQueuedReworkOrigin = runtimeEntry.QueuedReworkOrigin;
// @ts-expect-error Normalized arguments are internal to validation.
type PrivateNormalizedSpawnArgs = runtimeEntry.NormalizedSpawnArgs;
// @ts-expect-error Mutable member records are not caller snapshots.
type PrivateMemberRecord = runtimeEntry.MemberRecord;
// @ts-expect-error Mutable board state is not the public TaskBoard.
type PrivateBoardState = runtimeEntry.BoardState;
// @ts-expect-error A workspace lease is runtime-owned.
type PrivateWorkspaceLease = runtimeEntry.WorkspaceLease;
// @ts-expect-error Handover staging state is not part of the façade.
type PrivatePendingHandover = runtimeEntry.PendingHandover;
// @ts-expect-error Provider message conversion details are private.
type PrivateAssistantBlock = runtimeEntry.AssistantBlock;
// @ts-expect-error Internal review parsing does not add an export.
type PrivateReviewReply = runtimeEntry.ReviewReply;
// @ts-expect-error The run-file owner is not a public type.
type PrivateRunFile = runtimeEntry.RunFile;

function isolatedRuntime(streamFn: StreamFn) {
  const root = mkdtempSync(join(tmpdir(), 'obs06-contracts-'));
  const home = join(root, 'home');
  const temporary = join(root, 'tmp');
  const workspace = join(root, 'workspace');
  const globalConfigPath = join(home, 'models.json');
  let board: TaskBoard | undefined;
  let runtime: ExternalRuntime | undefined;
  onTestFinished(async () => {
    try {
      await runtime?.close();
    } finally {
      try {
        await board?.close();
      } finally {
        vi.unstubAllEnvs();
        rmSync(root, { recursive: true, force: true });
      }
    }
  });
  for (const dir of [home, temporary, workspace]) mkdirSync(dir);
  for (const key of ['HOME', 'USERPROFILE']) vi.stubEnv(key, home);
  for (const key of ['TEMP', 'TMP', 'TMPDIR']) vi.stubEnv(key, temporary);
  expect(homedir()).toBe(home);
  expect(tmpdir()).toBe(temporary);
  writeFileSync(globalConfigPath, JSON.stringify({ models: {
    worker: {
      protocol: 'openai-completions', baseUrl: 'https://api.example.test/v1', apiKey: 'fixture-only-key-012345',
      modelId: 'obs06-contract-worker', reasoningEffort: 'off', contextWindow: 128_000, maxTokens: 4096, maxTurns: 3,
      allowedTools: ['read_file'], pricing: { input: 1, output: 1 },
    },
  } }), 'utf8');
  board = new TaskBoard({ workspaceRoot: workspace, stateDir: '.agent-team', boardId: 'contracts' });
  runtime = new ExternalRuntime({
    policyText: 'Synthetic fixture policy.', home, globalConfigPath, env: {}, streamFn, wakeWriter: async () => undefined,
  });
  return { board, runtime };
}

describe('OBS-06 R2: contracts at the original runtime entrypoint', () => {
  it('exports only the ExternalRuntime value', () => {
    expect(Object.keys(runtimeEntry)).toStrictEqual(['ExternalRuntime']);
  });

  it('preserves public results and both status shapes across a synthetic lifecycle', async () => {
    const replies = ['First synthetic reply.', 'Second synthetic reply.'];
    const modelCalls: string[] = [];
    const { board, runtime } = isolatedRuntime((model) => {
      const text = replies[modelCalls.length];
      if (text === undefined) throw new Error('Unexpected additional provider call');
      modelCalls.push(model.id);
      const stream = createAssistantMessageEventStream();
      stream.end({
        role: 'assistant', api: model.api, provider: model.provider, model: model.id, content: [{ type: 'text', text }],
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
          cost: { input: 0.00001, output: 0.000005, cacheRead: 0, cacheWrite: 0, total: 0.000015 } },
        stopReason: 'stop', timestamp: Date.now(),
      });
      return stream;
    });

    expect(runtime.listModels(board)).toStrictEqual([{
      model_alias: 'worker', protocol: 'openai-completions', model_id: 'obs06-contract-worker', source: 'global',
      endpoint_origin: 'https://api.example.test', reasoning_effort: 'off', context_window: 128_000, max_tokens: 4096,
      max_turns: 3, allowed_tools: ['read_file'],
    }]);
    expect(await runtime.status(board)).toStrictEqual({ members: [] });
    const spawned = await runtime.spawn(board, {
      name: 'member', modelAlias: 'worker', rolePrompt: 'Follow the fixture.', initialMessage: 'Begin.',
      allowedTools: [], workspaceMode: 'inherit',
    });
    expect(spawned).toStrictEqual({
      member_id: 'ext:member', status: 'running', model_alias: 'worker', protocol: 'openai-completions',
      workspace_path: board.workspaceRoot,
    });
    const memberId = spawned.member_id;
    const waitArgs: WaitMembersArgs = { memberIds: [memberId], mode: 'all' };
    const first = await runtime.wait(board, waitArgs);
    expect(first).toMatchObject({
      reason: 'ready', messages: [], members: [{
        member_id: memberId, status: 'idle', turn_count: 1, last_summary: 'First synthetic reply.',
        workspace_mode: 'inherit', allowed_tools: [], usage: { total_tokens: 15 }, prompt_usage: { total_tokens: 15 },
      }],
    });

    const listed = await runtime.status(board);
    if (!('members' in listed)) throw new Error('Expected status without an id to return a list');
    type ListBranch = Assert<Equal<typeof listed, MemberListSnapshot>>;
    expect(listed).toStrictEqual({ members: first.members });
    const selected = await runtime.status(board, memberId);
    if ('members' in selected) throw new Error('Expected status with an id to return one member');
    type MemberBranch = Assert<Equal<typeof selected, MemberSnapshot>>;
    expect(selected).toStrictEqual(listed.members[0]);

    const delivered = await runtime.message(board, { memberId, message: 'Continue.', deliveryMode: 'follow_up' });
    expect(delivered).toStrictEqual({ member_id: memberId, delivery: 'woken', status: 'running', turn_count: 1 });
    expect(await runtime.wait(board, waitArgs)).toMatchObject({
      reason: 'ready', messages: [], members: [{
        member_id: memberId, status: 'idle', turn_count: 2, last_summary: 'Second synthetic reply.',
        usage: { total_tokens: 30 }, prompt_usage: { total_tokens: 15 },
      }],
    });
    expect(await runtime.kill(board, memberId)).toStrictEqual({
      member_id: memberId, status: 'killed', turn_count: 2, workspace_path: board.workspaceRoot, workspace_removed: false,
    });
    expect(await runtime.status(board, memberId)).toMatchObject({ member_id: memberId, status: 'killed', turn_count: 2 });
    expect(modelCalls).toStrictEqual(['obs06-contract-worker', 'obs06-contract-worker']);
  });
});
