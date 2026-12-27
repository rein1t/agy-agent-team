import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { WakeInput, WakeKind } from "../wake-queue.js";
import type { ExternalProtocol, ReasoningEffort, TurnReasoningEffort, WorkspaceToolName } from "./config.js";
import type { ExternalMemberStatus, MemberListSnapshot } from "./runtime-projection.js";

/** Constructor options. */
export interface ExternalRuntimeOptions {
  /** External worker policy injected into every member system prompt. */
  readonly policyText: string;
  /** Overrides the global models.json path; mainly for tests and portable setups. */
  readonly globalConfigPath?: string;
  /** Overrides the home directory used for runtime-policy.json and approval.json. */
  readonly home?: string;
  /** Environment used for apiKeyEnv references; defaults to process.env. */
  readonly env?: NodeJS.ProcessEnv;
  /** Test seam: replaces the provider stream function while keeping the model path. */
  readonly streamFn?: StreamFn;
  /** Test seam for the durable wake queue writer. */
  readonly wakeWriter?: (input: WakeInput) => Promise<unknown>;
}

/** Arguments accepted by spawn. */
export interface SpawnMemberArgs {
  readonly name: string;
  readonly modelAlias: string;
  readonly rolePrompt: string;
  readonly initialMessage: string;
  readonly allowedTools?: readonly WorkspaceToolName[];
  readonly workspaceMode?: "inherit" | "worktree";
  readonly reasoningEffort?: TurnReasoningEffort;
  /**
   * Fake provider stream for tests: when set, the member runs on this stream
   * instead of the configured provider, so a test can script its tool calls.
   */
  readonly streamFn?: StreamFn;
  /** Read-only role lock: no write tools, and run_command is allowlisted. */
  readonly readOnly?: boolean;
  /** Overrides the configured per-prompt turn budget (1-1000). */
  readonly maxTurns?: number;
  /** Optional token budget cap for one prompt; disabled when omitted. */
  readonly maxTotalTokens?: number;
  /** Optional cost budget cap in USD for one prompt; disabled when omitted. */
  readonly maxCostUsd?: number;
  /** Optional real workspace root for tool execution when running on an ephemeral scratch board. */
  readonly toolWorkspaceRoot?: string;
  /** Opt-in Self-Claim: automatically claim the next ready unowned task upon completing the current one (default false). */
  readonly autoClaim?: boolean;
  /** Context initialization mode: "fresh" (default) or "fork" (inherit structured summary + modified files from another member). */
  readonly contextMode?: "fresh" | "fork";
  /** Source member_id to fork summary/files from when contextMode === "fork". */
  readonly forkFromMemberId?: string;
  /** Internal: task_id being automatically reviewed by this fresh-context reviewer. */
  readonly reviewTaskId?: string;
  /** Internal: worker member_id to route P0/P1 review feedback back to. */
  readonly reviewWorkerId?: string;
  /** Internal: task revision pinned when review started, rejecting stale late verdicts. */
  readonly reviewTaskRevision?: number;
}

/** Result of a successful spawn. */
export interface SpawnResult {
  member_id: string;
  status: "running";
  model_alias: string;
  protocol: ExternalProtocol;
  workspace_path: string;
}

/** Arguments accepted by message. */
export interface MessageMemberArgs {
  readonly memberId: string;
  readonly message: string;
  readonly reasoningEffort?: TurnReasoningEffort;
  /**
   * How a message reaches a streaming member: "steering" (default) injects it
   * after the current assistant turn; "follow_up" queues it until the member
   * would otherwise stop.
   */
  readonly deliveryMode?: "steering" | "follow_up";
}

export interface WaitMembersArgs {
  readonly memberIds?: readonly string[];
  readonly mode?: "any" | "all";
  readonly timeoutSeconds?: number;
}

export interface MemberNotice {
  member_id: string;
  at: string;
  summary: string;
}

/** A wake that could not be written to the Sidecar queue (surfaced by the next wait). */
export interface WakeDispatchFailure {
  member_id: string;
  kind: WakeKind;
  at: string;
  message: string;
}

export interface WaitMembersResult extends MemberListSnapshot {
  reason: "ready" | "message" | "timeout";
  messages: MemberNotice[];
  /** Wake writes that failed since the previous wait; a failed write means no automatic wakeup arrived. */
  wake_failures?: WakeDispatchFailure[];
  /** Notices trimmed by the bounded buffer since the previous wait. */
  notices_dropped?: number;
}

/** Result of message: how the text was delivered. */
export interface MessageResult {
  member_id: string;
  delivery: "queued_steering" | "queued_follow_up" | "woken";
  status: ExternalMemberStatus;
  turn_count: number;
}

/** Extra budget granted by continueMember(); every field is additive. */
export interface ContinueMemberOptions {
  readonly extraTurns?: number;
  readonly extraTokens?: number;
  readonly extraCostUsd?: number;
  /** Explicitly retry a failed summary; a turn grant alone is not that decision. */
  readonly retryCompaction?: boolean;
  /** "leader" enforces auto-continue guardrails (allowLeaderAutoContinue, maxAutoContinues, cumulative cap, non-strict mode). */
  readonly source?: "leader" | "user";
}

/** Arguments accepted by resumeInterruptedMember. */
export interface ResumeInterruptedMemberArgs {
  readonly memberId: string;
  readonly modelAlias: string;
  readonly rolePrompt: string;
  readonly allowedTools?: readonly WorkspaceToolName[];
  readonly workspaceMode?: "inherit" | "worktree";
  readonly reasoningEffort?: TurnReasoningEffort;
  readonly readOnly?: boolean;
  /** Optional tighter ceilings for the resumed prompt window. */
  readonly maxTurns?: number;
  readonly maxTotalTokens?: number;
  readonly maxCostUsd?: number;
  readonly streamFn?: StreamFn;
}

/** Result of resumeInterruptedMember: a live member continuing a saved transcript. */
export interface ResumeMemberResult extends SpawnResult {
  resumed_tasks: string[];
  resumed_messages: number;
}

/** Result of recoverInterruptedTasks. */
export interface RecoverInterruptedResult {
  recovered: string[];
}

/**
 * Result of recoverReviewTasks: tasks handed to a fresh reviewer now, plus tasks
 * that still need a manual decision because no reviewer could be started.
 */
export interface RecoverReviewResult {
  redispatched: string[];
  pending_reviews: string[];
}

export interface SwitchModelOptions {
  readonly reasoningEffort?: TurnReasoningEffort;
}

/** Result of switching a member’s model or reasoning effort without replacing its transcript. */
export interface SwitchModelResult {
  member_id: string;
  previous_model_alias: string;
  model_alias: string;
  protocol: ExternalProtocol;
  status: ExternalMemberStatus;
  /** Effective per-prompt turn limit after the switch (policy may differ per model). */
  max_turns: number;
  /** Effective default reasoning effort after the switch. */
  default_effort: ReasoningEffort;
  previous_reasoning_effort?: ReasoningEffort;
  reasoning_effort?: ReasoningEffort;
}

/** Arguments accepted by retryTaskWithModel. */
export interface RetryTaskWithModelArgs {
  readonly taskId: string;
  readonly modelAlias: string;
  /** Optional operator note appended to the retry prompt. */
  readonly hint?: string;
  readonly allowedTools?: readonly WorkspaceToolName[];
  readonly readOnly?: boolean;
  readonly contextMode?: "fresh" | "fork";
  /** Workspace for the retry: carry over the previous owner's workspace or start fresh. */
  readonly workspaceMode?: "inherit" | "worktree";
  /** The revision the operator saw; a stale retry is refused instead of overwriting newer work. */
  readonly expectedRevision?: number;
  /** The owner the operator saw; an ownership change since then refuses the retry. */
  readonly expectedOwner?: string;
  /** Test seam forwarded to the new member. */
  readonly streamFn?: StreamFn;
}

/** Result of retryTaskWithModel: the same task id, now owned by a fresh member. */
export interface RetryTaskWithModelResult {
  task_id: string;
  revision: number;
  member_id: string;
  model_alias: string;
  status: "running";
  previous_owner: string | null;
  /** Workspace mode the retry actually runs in. */
  workspace_mode: "inherit" | "worktree";
  /** Directory the new member executes in (the adopted worktree when handed over). */
  workspace_path: string;
  /** Previous worktree that survived the retry, when one was handed over. */
  previous_worktree_path?: string;
  /** Whether the previous owner was stopped; false when it keeps its other tasks. */
  previous_owner_stopped: boolean;
  /** The previous owner's other unfinished tasks, left with it untouched. */
  sibling_tasks: string[];
}

/** Result of kill(). */
export interface KillResult {
  member_id: string;
  status: "killed";
  turn_count: number;
  workspace_path: string;
  workspace_removed: boolean;
  warning?: string;
}
