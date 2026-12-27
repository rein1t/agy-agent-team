import { isCliProtocol } from "./cli/protocol-metadata.js";
import type * as nodeFs from "node:fs";
import * as nodeFsp from "node:fs/promises";
import * as path from "node:path";
import type { Agent, AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import type { ActivityLog, ActivityState } from "../activity.js";
import type { RuntimePolicy } from "../runtime-policy.js";
import type { TaskBoard } from "../task-board.js";
import { TeamError } from "../types.js";
import { redactValue } from "./config.js";
import type { ExternalModelConfig, ExternalProtocol, ModelRegistry, Redactor, ReasoningEffort, TurnReasoningEffort, WorkspaceToolName } from "./config.js";
import type { KillResult, MemberNotice, WakeDispatchFailure } from "./runtime-contracts.js";
import { errorCodeOf, fsFailure, runtimeError, sanitizeUnexpected, unsafeStateError } from "./runtime-errors.js";
import type { reviewReply } from "./runtime-messages.js";
import type { ExternalMemberStatus } from "./runtime-projection.js";
import type { RunFile } from "./runtime-run-file.js";
import type { ModelUsageBucket, UsageTotals } from "./runtime-usage.js";
import type { validateSpawnArgs } from "./runtime-validation.js";
import { TranscriptStore } from "./transcripts.js";
import type { PreparedWorkspace } from "./workspace-tools.js";

// Cross-role state is shared by identity. Services own its transitions, not their own copies.
/** Prefix of every external member id. */
export const MEMBER_ID_PREFIX = "ext:";
/** Largest last_summary reported by status(). */
export const MAX_SUMMARY_LENGTH = 1000;
/** Largest last_error reported by status(). */
export const MAX_ERROR_LENGTH = 1000;
/** Largest summary or error copied into one JSONL line. */
export const MAX_JSONL_FIELD_LENGTH = 500;
/** Reason written when a member is terminated while it still owns in-progress tasks. */
export const MEMBER_KILLED_REASON = "member_killed";
/** Review recovery after a restart has no author handle: the author is represented by this marker. */
export const ORPHAN_REVIEW_WORKER_PREFIX = "orphan:";
export const EXTERNAL_DIR_NAME = "external";

export interface BoardState {
  readonly key: string;
  readonly board: TaskBoard;
  readonly workspaceRoot: string;
  readonly stateDir: string;
  readonly boardId: string;
  readonly boardDir: string;
  readonly externalDir: string;
  redact: Redactor;
  /** In-process identity of the rules used by the last successful registry load. */
  redactionRules?: string;
  readonly members: Map<string, MemberRecord>;
  /** Members whose activity entry must never survive, e.g. a spawn that failed. */
  readonly purged: Map<string, number>;
  activityChain: Promise<void>;
  activityWriteQueued: boolean;
  wakeChain: Promise<void>;
  wakeFailures: WakeDispatchFailure[];
  readonly waiters: Set<() => void>;
  notices: MemberNotice[];
  noticesDropped: number;
  relayTimes: number[];
  dirty: boolean;
}

/** A reviewer borrows the worker's prepared directory, not its model or transcript. */
export interface WorkspaceLease extends PreparedWorkspace {
  readonly mode: "inherit" | "worktree";
  references: number;
  /** No longer a private checkout once two independent task owners use it. */
  sharedWriters?: boolean;
}

/** Source-bound identity of a review-rework message waiting in a follow-up queue. */
export interface QueuedReworkOrigin {
  readonly taskId: string;
  readonly revision: number;
  readonly reviewOutput?: string;
}
type ReviewReply = ReturnType<typeof reviewReply>;

export class MemberTranscript extends TranscriptStore {
  private publishedReply?: object;
  private progressSaved?: Promise<boolean>;

  appendStep(message: unknown, progress = false): void {
    this.append([message]);
    if (progress) this.progressSaved = this.flush().then(() => true, () => false);
  }

  async markPublished(reply: object): Promise<void> {
    if (await this.progressSaved) this.publishedReply = reply;
  }

  override append(messages: readonly unknown[]): void {
    if (this.publishedReply && messages.length === 1 && messages[0] === this.publishedReply) {
      delete this.publishedReply;
      return;
    }
    super.append(messages);
  }
}

export interface MemberRecord {
  readonly state: BoardState;
  readonly board: TaskBoard;
  readonly name: string;
  readonly memberId: string;
  /** Current model alias; switchModel() replaces it in place. */
  modelAlias: string;
  protocol: ExternalProtocol;
  /** Provider model id of the current model; replaced in place by switchModel(). */
  modelId: string;
  /** Config entry of the current model, kept for an in-place model switch. */
  config: ExternalModelConfig;
  /** Provider stream bound to the current model's credential. */
  streamFn: StreamFn;
  cliSessionId?: string;
  readonly rolePrompt: string;
  readonly initialMessage: string;
  readonly renderedReview?: true;
  allowedTools: readonly WorkspaceToolName[];
  readonly workspaceMode: "inherit" | "worktree";
  readonly redact: Redactor;
  addRedactor(redact: Redactor, registry: ModelRegistry, fingerprint?: string): void;
  containsConfiguredCredential: ModelRegistry["containsConfiguredCredential"];
  readonly transcript: MemberTranscript;
  transcriptBase: number;
  transcriptDiverged?: boolean;
  /** Cumulative turn budget; continueMember() raises it in place. */
  maxTurns: number;
  /** Per-prompt / per-continuation turn allowance enforced against `turnsThisPrompt`. */
  promptTurnLimit: number;
  /** Resolved unified runtime policy for this member. */
  policy: RuntimePolicy;
  /** Count of Leader-initiated auto-continues used on this member. */
  autoContinueCount: number;
  /** Count of automatic context compactions performed on this member. */
  compactionCount: number;
  /** Latest structured compaction summary, carried forward into subsequent compactions. */
  lastCompactionSummary: string | null;
  /** Guards against infinite retry loops on repeated context-overflow errors. */
  overflowRetried: boolean;
  /** Owns the gap between the overflowed agent turn and its automatic continuation. */
  overflowRecovery?: AbortController;
  /** Set when inter-turn compaction failed (fail-closed pause). */
  compactionFailed: boolean;
  /** Workspace-relative file paths successfully modified by this member. */
  readonly modifiedFiles: Set<string>;
  /** Token ceiling of the CURRENT prompt window; disabled when undefined. */
  maxTotalTokens?: number;
  /** USD ceiling of the CURRENT prompt window; disabled when undefined. */
  maxCostUsd?: number;
  /** Spawn-time token ceiling; every new prompt window resets maxTotalTokens to it. */
  readonly configuredMaxTotalTokens?: number;
  /** Spawn-time USD ceiling; every new prompt window resets maxCostUsd to it. */
  readonly configuredMaxCostUsd?: number;
  /** Explicit spawn max_turns that keeps overriding model/policy defaults across switches. */
  readonly requestedMaxTurns?: number;
  /** True when the read-only role lock is mounted. */
  readonly readOnly: boolean;
  /** Opt-in Self-Claim flag (default false). */
  readonly autoClaim: boolean;
  /** Context initialization mode ("fresh" or "fork"). */
  readonly contextMode: "fresh" | "fork";
  /** Internal: task_id being reviewed if this member is an automated fresh-context reviewer. */
  readonly reviewTaskId?: string;
  /** Internal: worker member_id to route P0/P1 review feedback back to. */
  readonly reviewWorkerId?: string;
  /** Internal: task revision pinned when review started, rejecting stale late verdicts. */
  readonly reviewTaskRevision?: number;
  /** Optional real workspace root for tool execution on ephemeral scratch boards. */
  readonly toolWorkspaceRoot?: string;
  /** Default reasoning effort; recomputed by switchModel() for the new model. */
  defaultEffort: ReasoningEffort;
  initialEffort?: TurnReasoningEffort;
  /** Explicit live model switch override, unlike the spawn-only initial effort. */
  switchedEffort?: TurnReasoningEffort;
  turnEffort: ReasoningEffort;
  relayCount: number;
  readonly createdAt: number;
  workspacePath: string;
  workspaceLease: WorkspaceLease | null;
  agent: Agent | null;
  unsubscribe: (() => void) | null;
  runFile: RunFile | null;
  setupPromise: Promise<void> | null;
  runPromise: Promise<void> | null;
  killPromise: Promise<KillResult> | null;
  killResult: KillResult | null;
  killed: boolean;
  status: ExternalMemberStatus;
  turnCount: number;
  turnsThisPrompt: number;
  turnLimitNoted: boolean;
  /** Set when the budget circuit breaker fired for the current run. */
  budgetReached: boolean;
  /** Machine-readable reason while status is blocked. */
  blockReason: string | null;
  usage: UsageTotals;
  /** Usage spent inside the current prompt window; a continuation never resets it. */
  promptUsage: UsageTotals;
  /** Set once a response reported tokens whose USD cost cannot be measured. */
  costUnmeasurable: boolean;
  /** Per-model request accounting for the current prompt window. */
  readonly usageByModel: Map<string, ModelUsageBucket>;
  lastSummary: string | null;
  /** Dequeued does not mean delivered. Keep the handoff until the author responds. */
  pendingRework?: { message: Extract<Message, { role: "user" }>; origin: QueuedReworkOrigin; epoch: number };
  /** A superseded window may still be settling its revision while another prompt starts. */
  reworkSettlement?: Promise<void>;
  /** Only a normal agent_end can supply verdict evidence. Never use lastSummary. */
  reviewReply?: ReviewReply;
  /** A failed inspection cannot be superseded by an optimistic closing sentence. */
  reviewEvidenceFailed?: boolean;
  lastError: string | null;
  pendingSummary: string;
  updatedAt: number;
  activityState: ActivityState;
  activityStateAt: string;
  activityLogs: ActivityLog[];
  /** Test seam: the fake provider stream this member runs on, if any. */
  injectedStreamFn?: StreamFn;
}

export type NormalizedSpawnArgs = ReturnType<typeof validateSpawnArgs>;

export function nowIso(): string {
  return new Date().toISOString();
}

/** Creates a directory if needed and refuses a symbolic link or a non-directory. */
export async function ensureDirectory(directory: string, redact: Redactor): Promise<void> {
  let stats: nodeFs.Stats | null = null;
  try {
    stats = await nodeFsp.lstat(directory);
  } catch (error) {
    if (errorCodeOf(error) !== "ENOENT") throw fsFailure("inspect", directory, error, redact);
  }
  if (stats !== null) {
    if (stats.isSymbolicLink()) {
      throw unsafeStateError(redact, "the external teammate state directory is a symbolic link", {
        path: directory,
        reason: "unsafe-state-directory",
      });
    }
    if (!stats.isDirectory()) {
      throw unsafeStateError(redact, "the external teammate state directory is not a directory", {
        path: directory,
        reason: "unsafe-state-directory",
      });
    }
    return;
  }
  try {
    await nodeFsp.mkdir(directory, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw fsFailure("create", directory, error, redact);
  }
  const created = await nodeFsp.lstat(directory);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw unsafeStateError(redact, "the external teammate state directory resolved to an unsafe path", {
      path: directory,
      reason: "unsafe-state-directory",
    });
  }
}

export function canonicalPath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function combineSignals(primary: AbortSignal, secondary: AbortSignal | undefined): AbortSignal {
  return secondary === undefined ? primary : AbortSignal.any([primary, secondary]);
}

/** Reject clearly oversized user input before creating a run. Character counts
 * are not a tokenizer: allow a short control message even on a tiny test or
 * metered window, and leave exact settlement to the provider usage ledger. */
export function checkPromptSize(record: MemberRecord, text: string): void {
  if (text.length <= 128) return;
  const estimate = Math.ceil(text.length / 4);
  const rate = isCliProtocol(record.protocol) ? 0 : record.config.pricing?.input ?? 0;
  const dimension = record.configuredMaxTotalTokens !== undefined && estimate >= record.configuredMaxTotalTokens
    ? "tokens" : record.configuredMaxCostUsd !== undefined && estimate * rate / 1_000_000 >= record.configuredMaxCostUsd
      ? "cost" : null;
  if (dimension !== null) throw runtimeError("TEAM_INVALID_ARGUMENT",
    "The estimated input alone exceeds the prompt budget; shorten it or explicitly increase the limit.",
    { reason: "prompt-input-over-budget", dimension, estimated_input_tokens: estimate });
}

/** A real path compared the same way on every platform (Windows is case-insensitive). */
export function samePath(left: string, right: string): boolean {
  if (process.platform === "win32") return left.toLowerCase() === right.toLowerCase();
  return left === right;
}

export function userMessage(text: string): AgentMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

/** Do not echo a caller-supplied ID that has never passed registry validation. */
export function memberNotFound(): TeamError {
  return runtimeError(
    "TEAM_EXTERNAL_MEMBER_NOT_FOUND",
    "The requested external teammate is not registered on this board.",
    { reason: "not-found" },
  );
}

export function memberKilled(memberId: string, redact: Redactor): TeamError {
  return runtimeError("TEAM_EXTERNAL_MEMBER_KILLED", "external teammate " + redact(memberId) + " was killed", {
    member_id: redact(memberId),
    reason: "killed",
  });
}

export function toError(error: unknown, redact: Redactor): Error {
  if (!(error instanceof TeamError)) return sanitizeUnexpected(error, redact);
  // Keep the typed code, but never let an unexpected detail string (a path, a cause)
  // reach the model unredacted.
  const message = redact(error.message);
  const details = redactValue(error.details, redact);
  if (message === error.message && details === error.details) return error;
  return new TeamError(error.code, message, details as Readonly<Record<string, unknown>>);
}

/** Batch size for revision-pinned task scans. */
const TASK_REF_PAGE_SIZE = 100;

export async function collectTaskRefs(
  board: TaskBoard,
  filter: Omit<NonNullable<Parameters<TaskBoard["listTasks"]>[0]>, "cursor" | "afterTaskNumber" | "limit">,
): Promise<Array<{ readonly id: string; readonly owner: string | null; readonly revision: number }>> {
  // The revision is the one observed in the scan; recovery CAS transitions must
  // use it so a task that changed after the scan is left alone instead of being
  // overwritten through a fresher owner-only read.
  const seen = new Map<string, { readonly owner: string | null; readonly revision: number }>();
  let previousSignature = "";
  for (let round = 0; round < 8; round += 1) {
    let afterTaskNumber = 0;
    let added = 0;
    for (;;) {
      const page = await board.listTasks({ ...filter, afterTaskNumber, limit: TASK_REF_PAGE_SIZE });
      for (const task of page.tasks) {
        if (seen.has(task.id)) continue;
        seen.set(task.id, { owner: task.owner, revision: task.revision });
        added += 1;
      }
      const next = page.next_after_task_number;
      if (typeof next !== "number" || next <= afterTaskNumber) break;
      afterTaskNumber = next;
    }
    const signature = [...seen.keys()].sort().join("\n");
    if (added === 0 || signature === previousSignature) break;
    previousSignature = signature;
  }
  return [...seen.entries()].map(([id, entry]) => ({ id, owner: entry.owner, revision: entry.revision }));
}
