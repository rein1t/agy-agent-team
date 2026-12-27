import type { MemberContinuationEvidence, MemberRuntimeEvidence } from "../external/member-capabilities.js";
import type { PlanDecisionSource, ReviewDecisionSource, ReviewEligibility } from "../types.js";

/** Shared plugin version used by the MCP server and App. */
export const PLUGIN_VERSION = "1.3.0";

/** The canonical and experimental names of this plugin, not arbitrary owner prefixes. */
export const AGENT_TEAM_PLUGIN_NAMES = ["agent-team", "rein1t--agent-team"] as const;
export type AgentTeamPluginName = typeof AGENT_TEAM_PLUGIN_NAMES[number];
export type TeamWakeSidecarId = `${AgentTeamPluginName}/team-wake`;

export function isTeamWakeSidecarId(value: unknown): value is TeamWakeSidecarId {
  return AGENT_TEAM_PLUGIN_NAMES.some((name) => value === `${name}/team-wake`);
}

/** Shared, transport-safe view model for the MCP Apps task board. */
export const ACTIVITY_STATES = [
  "idle", "thinking", "reading", "coding", "running_cmd", "messaging",
  "blocked", "completed", "error",
] as const;
export type ActivityState = typeof ACTIVITY_STATES[number];

export interface AvatarAsset {
  label: string;
  accent: string;
  mode: "single" | "spritesheet";
  /** A local PNG as a bounded data URI. */
  src: string;
  size: number;
  sprites?: Partial<Record<ActivityState, { src: string; frames: number; fps: number }>>;
  displayMode?: AvatarDisplayMode;
  rendering?: AvatarRendering;
  /** Safe PNG basename only; image data is fetched separately on demand. */
  portraitSrc?: string;
}

export type AvatarDisplayMode = "portrait" | "sprite";
export type AvatarRendering = "smooth" | "pixelated";
export type AvatarPackScope = "builtin" | "global" | "workspace";
export type AvatarConfigScope = Exclude<AvatarPackScope, "builtin">;
export type AvatarBindingRole = "lead" | "native" | "external" | "default";

export interface AvatarPackBindings {
  aliases?: Record<string, string>;
  patterns?: Record<string, string>;
  roles?: Partial<Record<AvatarBindingRole, string>>;
}

export interface AvatarPackSummary {
  id: string;
  name: string;
  scope: AvatarPackScope;
  author?: string;
}

export interface AvatarBindingSettings {
  activePackId?: string;
  bindings: Record<string, string>;
}

export interface AvatarSettings {
  packs: AvatarPackSummary[];
  workspace: AvatarBindingSettings;
  global: AvatarBindingSettings;
  effectivePackId: string;
  models: { alias: string; label: string }[];
  /** A broken model registry must not prevent editing avatar settings. */
  modelsUnavailable?: boolean;
  pixelationAvailable: boolean;
}

export interface AvatarAssetPage {
  avatars: Record<string, AvatarAsset>;
  /** Continue from this position when the next asset would exceed the response budget. */
  nextCursor?: number;
}

export interface AvatarPackAssets extends AvatarAssetPage {
  packBindings?: AvatarPackBindings;
}

export interface AvatarPlane extends AvatarPackAssets {
  bindings: Record<string, string>;
  activePackId: string;
}

/** The default built-in pack is also the fallback for stale activePackId values. */
export const DEFAULT_AVATAR_PACK_ID = "chibi-doll";
export const VENDOR_AVATAR_PACK_ID = "community-vendor-logos";
/** IDs never resolved from disk outside the bundle. Old chibi-doll overrides remain readable. */
export const AVATAR_RESERVED_PACK_IDS: readonly string[] = [VENDOR_AVATAR_PACK_ID, "builtin", "style1-bust", "style2-chibi-doll"];
export const AVATAR_PACK_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
export const AVATAR_KEY_PATTERN = /^[a-z0-9][a-z0-9:_-]{0,63}$/u;
export const AVATAR_BINDING_KEY_PATTERN = /^[a-z0-9][a-z0-9:._/-]*$/iu;
export const AVATAR_PACK_LIMITS = {
  pngBytes: 128 * 1024,
  pngBase64Chars: 174_764,
  uploadBytes: 352 * 1024,
  originalBytes: 320 * 1024,
  bindingKeyChars: 262,
  bindings: 128,
  bindingPatchEntries: 256,
  packIdChars: 64,
  dimension: 512,
  frameDimension: 256,
  originalDimension: 2048,
  resultBytes: 512 * 1024,
  pageCursorMax: 2048,
} as const;

export interface UiLog {
  at: string;
  state: ActivityState;
  label: string;
  tool?: string;
  scope_conflict_task_ids?: string[];
}

export interface UiUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
}

/** Live budget grant, prompt-window usage and effort are inherited from MemberRuntimeEvidence. */
export interface UiNode extends MemberContinuationEvidence, MemberRuntimeEvidence {
  id: string;
  label: string;
  kind: "lead" | "native" | "external";
  /** Role from the native conversation binding, if available. */
  native_role?: "worker" | "reviewer";
  state: ActivityState;
  avatar_key: string;
  task_ids: string[];
  logs: UiLog[];
  /** First creation time, when available in the activity record. */
  created_at?: string;
  updated_at?: string;
  /** Native model id reported by the hook, e.g. "deepseek-v4". */
  model_name?: string;
  /** Accent derived from the model-derived avatar; absent when the key is explicit. */
  accent?: string;
  model_alias?: string;
  protocol?: string;
  usage?: UiUsage;
  /** Accumulated provider cost of this member, when the runtime reported it. */
  cost_usd?: number;
  /** Some requests had no price; a reported cost is only the known subtotal. */
  cost_partial?: boolean;
  /** Machine-readable reason while the member is blocked (for example "budget_limit_reached"). */
  block_reason?: string;
  /** True when the member is locked to read-only work and cannot write files. */
  read_only?: boolean;
  /** True when the runtime can continue this member's last turn. */
  can_continue?: boolean;
  /** A frozen member policy may differ from the current board default. */
  continue_turn_increment?: number;
  /** Live prompt window, not the member’s cumulative turn count. */
  turns_used?: number;
  max_turns?: number;
  budget_exhausted?: ("turns" | "tokens" | "cost")[];
  /** True when the member's model may be switched in place. */
  can_switch_model?: boolean;
  /** True when an interrupted or blocked member can be resumed. */
  can_resume?: boolean;
  /** Bound native conversation UUID, used only to build a safe deep link. */
  conversation_id?: string;
  /** True only when server management can address the actual runtime. */
  can_message?: boolean;
  can_kill?: boolean;
}

/**
 * One entry of the board activity timeline: a task claim or completion, a tool
 * call, a teammate message or an audited out-of-scope write. Metadata only, so the
 * payload never carries a raw path, credential or prompt. Ordered by `at`, ascending.
 */
export interface UiEvent {
  kind?: "claim" | "complete" | "tool" | "message" | "conflict" | "plan";
  id: string;
  /** ISO-8601 timestamp of the source record. */
  at: string;
  /** Bounded, redacted human-readable summary. */
  label: string;
  /** Author/actor of the entry; the Lead for plan decisions and message sources. */
  member_id?: string;
  /** Task the entry belongs to; absent for non-task activity and messages. */
  task_id?: string;
}

export interface UiEdge {
  id: string;
  from: string;
  to: string;
  kind: "team" | "message" | "conflict";
  at?: string;
}

export interface UiTask {
  id: string;
  subject: string;
  status: "pending" | "in_progress" | "completed" | "blocked" | "interrupted";
  revision: number;
  owner: string | null;
  ready: boolean;
  blocked_by: string[];
  write_scopes: string[];
  /** Present when the payload budget reduces the preview. */
  blocked_by_total?: number;
  write_scopes_total?: number;
  artifact_paths?: string[];
  has_overlap: boolean;
  has_scope_conflict?: boolean;
  output?: string;
  /** Machine-readable reason when the task is blocked or interrupted. */
  status_reason?: string;
  /** Deterministic verification command, when the task declares one. */
  verify_cmd?: string;
  /** Consecutive verify_cmd failures recorded for this task. */
  verify_failures?: number;
  /** Automated review model alias (v0.5.0 M2). */
  review_model?: string;
  /** Projected by the board, never inferred from the presence of output. */
  accepted?: boolean;
  /** Only manual_required is actionable. Active/unknown are always read-only. */
  review_eligibility?: ReviewEligibility;
  review_source?: ReviewDecisionSource;
  review_output?: string;
  /** Per-round text is available on demand; older attempts may only have metadata. */
  review_history?: { round: number; status: string; verdict: string; source?: ReviewDecisionSource; model?: string; at: string; text?: string }[];
  verify_summary?: string;
  review_verdict?: "approved" | "changes_requested" | "invalid";
  review_attempts?: number;
  review_rework_count?: number;
  verify_attempts?: number;
  verify_total_failures?: number;
  /** Automated review gate status badge (v0.5.0 M2). */
  review_status?: "pending" | "in_review" | "changes_requested" | "passed" | "caught_and_fixed";
  /** Automated review rework rounds triggered so far. */
  review_rounds?: number;
  /** Max automated review rounds configured on this task. */
  max_review_rounds?: number;
}

export interface UiModelCostShare {
  alias: string;
  /** Some requests for this model had no price; cost_usd, when present, is only the known subtotal. */
  cost_partial?: boolean;
  total_tokens: number;
  /** Omitted when no member or usage row ever reported a cost for this model. */
  cost_usd?: number;
  share_pct: number;
}

/** Full, redacted plan task; null explicitly means an optional setting was absent. */
export interface UiPlanDetailTask {
  key: string;
  subject: string;
  description: string;
  blocked_by: string[];
  write_scopes: string[];
  verify_cmd: string | null;
  verify_timeout_seconds: number | null;
  review_model: string | null;
  max_review_rounds: number | null;
  task_id: string | null;
}

export interface UiPlanDetailPage {
  revision: number;
  offset: number;
  total: number;
  /** Null only on the last page; otherwise offset + draft_tasks.length. */
  next_offset: number | null;
  description?: string;
  draft_tasks: UiPlanDetailTask[];
}

export const SNAPSHOT_IDLE_MAX_MS = 5_000;

/** A selected App view already holds the exact payload for this opaque version. */
export interface UiSnapshotUnchanged {
  unchanged: true;
  version: string;
  nextRefreshMs: number;
}

export interface UiSnapshot {
  version?: string;
  nextRefreshMs?: number;
  board_id: string;
  nodes: UiNode[];
  edges: UiEdge[];
  tasks: UiTask[];
  /** Unfiltered count, including tasks omitted for the transport limit. */
  task_count?: number;
  plan?: {
    status: "draft" | "approved" | "rejected";
    revision: number;
    task_count: number;
    decision_source?: PlanDecisionSource;
    /** Draft bodies are loaded on demand, never in the polling snapshot. */
    description?: string;
    /** True when the draft preview omitted tasks or task fields under the payload budget. */
    draft_truncated?: boolean;
    draft_tasks?: {
      subject: string;
      description?: string;
      /** Plan-local key, so an approver can read a dependency by name. */
      key?: string;
      /** Plan keys this draft task waits for, bounded and redacted. */
      blocked_by?: string[];
      write_scopes?: string[];
      verify_cmd?: string;
      review_model?: string;
      max_review_rounds?: number;
    }[];
  };
  /** Chronological, bounded activity timeline; always present, possibly empty. */
  events: UiEvent[];
  /** Board-wide token, cost, per-model breakdown, duration, and rework totals. */
  totals?: {
    total_tokens: number;
    /** Omitted when no usable cost evidence exists, including when only positive row costs exist without a member total. */
    cost_usd?: number;
    cache_read_tokens?: number;
    cache_write_tokens?: number;
    /** Fraction of input served from cache, not an average of per-node rates. */
    cache_hit_rate?: number;
    by_model?: UiModelCostShare[];
    share_basis?: "cost" | "tokens";
    /** Some requests had no price; cost_usd, when present, is only the known subtotal. */
    cost_partial?: boolean;
    duration_ms?: number;
    rework_count?: number;
  };
  /** True when the board has at least one task and every task is completed. */
  all_completed?: boolean;
  /** Number of tasks currently interrupted. */
  interrupted_count?: number;
  /** Blocked tasks whose verify_cmd failed. */
  blocked_verify_count?: number;
  /** Blocked tasks or members that reached their budget limit. */
  blocked_budget_count?: number;
  /** True when a live MCP runtime control channel is reachable for interactive member actions. */
  runtime_connected?: boolean;
  /** Effective continue turn increment from runtimePolicy (default 30). */
  continue_turn_increment?: number;
  updatedAt: string;
}

export interface UiOpenResult {
  board_id?: string;
  needs_selection?: boolean;
  message?: string;
}

export const UI_RESOURCE_URI = "ui://task-board";
export const UI_NAME = "Agent Team";
export const UI_MIME_TYPE = "text/html;profile=mcp-app";
export const UI_REFRESH_MS = 800;
