/**
 * Lead wake queue (SPEC 3.2).
 *
 * The MCP server and the team-wake Sidecar never share memory, so they share one
 * bounded JSONL file:
 *
 *   ~/.gemini/config/agent-team/wake-queue.jsonl
 *
 * One line is one wake event. `<home>` is the config home (`~/.gemini/config`),
 * the same per-user root the global models and approval files use; tests pass it
 * explicitly instead of reading the real home directory.
 *
 * Memory-safety rules pinned by this module:
 *
 *   - every write is atomic and cross-process: a proper-lockfile lock guards one
 *     read-modify-write of the whole file, and the replacement is a tmp file that
 *     is fsynced and renamed, so a concurrent writer never loses an event and a
 *     reader never sees half a line (same pattern as the activity store);
 *   - the queue is bounded: at most MAX_QUEUE_EVENTS records and MAX_QUEUE_BYTES
 *     bytes, and an append that would overflow drops the oldest records first;
 *   - the queue file and its lock stay private regular files: a symbolic link, a
 *     junction or a hardlinked file is refused, never followed, so an event can
 *     never be written outside the per-user wake directory;
 *   - one record keeps a short, sanitized display summary only: control
 *     characters are stripped, whitespace is folded, credential shapes and
 *     configured secrets are redacted and the text is cut to MAX_SUMMARY_LENGTH;
 *   - this module never runs a command: it writes data and reads one flag, and
 *     the Sidecar is the only layer that spawns agentapi.
 */
import { createHash, randomBytes } from "node:crypto";
import * as nodeFs from "node:fs";
import * as nodeFsp from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";

import lockfile from "proper-lockfile";

import { installedPluginName } from "./installed-plugin.js";
import { TeamError } from "./types.js";
import type { TeamWakeSidecarId } from "./ui/contract.js";

/** File name of the wake queue inside the per-user agent-team directory. */
export const WAKE_QUEUE_FILE_NAME = "wake-queue.jsonl";
/** File name of the Sidecar enablement configuration, relative to the config home. */
export const SIDECAR_CONFIG_FILE_NAME = "config.json";
/** The Sidecar id Antigravity derives from the plugin name and the sidecar directory. */
export const TEAM_WAKE_SIDECAR_ID: TeamWakeSidecarId | null =
  installedPluginName === null ? null : `${installedPluginName}/team-wake`;
/** Maximum number of records kept in the wake queue. */
export const MAX_QUEUE_EVENTS = 256;
/** Maximum serialized size of the wake queue. */
export const MAX_QUEUE_BYTES = 128 * 1024;
/** Maximum length of one persisted summary. */
export const MAX_SUMMARY_LENGTH = 800;
/** Maximum length of a conversation id, board id or member id. */
export const MAX_WAKE_ID_LENGTH = 128;
/** Maximum serialized size of the Sidecar configuration that is inspected. */
const MAX_SIDECAR_CONFIG_BYTES = 256 * 1024;

/** Why a teammate produced a wake event. */
export type WakeKind = "completed" | "error" | "message";
const WAKE_KINDS: readonly WakeKind[] = ["completed", "error", "message"];

/** Credential-free input of one wake event; the queue stamps id and time. */
export interface WakeInput {
  conversationId: string;
  boardId: string;
  memberId: string;
  kind: WakeKind;
  summary: string;
}

/** One persisted line of the wake queue. */
export interface WakeEvent {
  eventId: string;
  conversationId: string;
  boardId: string;
  memberId: string;
  kind: WakeKind;
  summary: string;
  createdAt: string;
}

/** Test seam: the clock used to stamp createdAt. */
export interface WakeClock {
  now(): Date;
}

const UUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/u;
const EVENT_ID_PATTERN = /^evt_[0-9A-HJKMNP-TV-Z]{25,26}$/u;
const BOARD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const MEMBER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu;
/** Control characters never travel to the Lead prompt. */
const CONTROL_PATTERN = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u2028\u2029]/gu;
const WHITESPACE_PATTERN = /\s+/gu;
/** Common credential shapes, mirrored from the external registry redactor. */
const SHAPE_OPENAI_KEY = /\bsk-[A-Za-z0-9_-]{8,}/gu;
const SHAPE_BEARER = /\b(bearer\s+)([A-Za-z0-9._~+/-]{6,}=*)/giu;
const SHAPE_HEADER =
  /\b(authorization|cookie|x-api-key|api[-_]key|x-goog-api-key|proxy-authorization)\b(\s*[:=]\s*)(["']?)([^\s"',;]{4,})/giu;
const CREDENTIAL_SCHEMES: ReadonlySet<string> = new Set([
  "bearer",
  "basic",
  "token",
  "apikey",
  "none",
  "null",
  "undefined",
]);
/** Replacement text of the redactor; no pattern matches it, so redacting twice is a no-op. */
const REDACTED = "[redacted]";

const LOCK_OPTIONS = {
  realpath: false,
  stale: 10_000,
  retries: { retries: 8, factor: 1.2, minTimeout: 20, maxTimeout: 200 },
} as const;

const systemClock: WakeClock = Object.freeze({ now: () => new Date() });

/**
 * Returns the Sidecar config home: `~/.gemini/config`, or null when the home
 * directory is unknown or is not an absolute real directory.
 */
export function defaultWakeHome(home: string | undefined = systemHome()): string | null {
  if (typeof home !== "string" || !path.isAbsolute(home)) return null;
  const config = path.join(home, ".gemini", "config");
  try {
    const stats = nodeFs.lstatSync(config);
    if (stats.isSymbolicLink() || !stats.isDirectory()) return null;
    if (path.relative(nodeFs.realpathSync(config), config) !== "") return null;
  } catch {
    return null;
  }
  return config;
}

/**
 * Appends one wake event to the per-user queue. The event id and the creation
 * time are stamped here, the summary is sanitized and the file stays bounded and
 * atomic under a cross-process lock. Invalid input fails with
 * TEAM_INVALID_ARGUMENT before anything is written.
 */
export async function enqueueWake(
  event: WakeInput,
  home?: string,
  clock: WakeClock = systemClock,
): Promise<WakeEvent> {
  const normalized = normalizeWakeInput(event);
  // Validate the home before the write, so an invalid one never stamps an event.
  const resolvedHome = home === undefined ? resolveWakeHome(home) : requireWakeHome(home);
  const directory = await ensureWakeDirectory(resolvedHome);
  const target = path.join(directory, WAKE_QUEUE_FILE_NAME);
  const now = clock.now();
  const createdAt = Number.isFinite(now.getTime()) ? now.toISOString() : new Date().toISOString();
  const record: WakeEvent = {
    eventId: createEventId(),
    conversationId: normalized.conversationId,
    boardId: normalized.boardId,
    memberId: normalized.memberId,
    kind: normalized.kind,
    summary: sanitizeWakeSummary(normalized.summary),
    createdAt,
  };
  await withLock(target, async () => {
    const previous = await readQueue(target);
    const next = appendBounded(previous, record);
    await replaceFile(target, serializeQueue(next));
  });
  return record;
}

/**
 * Reports whether this install's team-wake Sidecar is enabled in the host configuration.
 *
 * An unknown install, missing/malformed file, link or unreadable directory all
 * mean "not enabled"; this function never throws.
 */
export function sidecarEnabled(home?: string): boolean {
  if (TEAM_WAKE_SIDECAR_ID === null) return false;
  try {
    const configHome = defaultWakeHome(home);
    if (configHome === null) return false;
    const text = readPrivateFile(path.join(configHome, SIDECAR_CONFIG_FILE_NAME));
    return text !== null && parseSidecarConfigState(text) === "enabled";
  } catch {
    return false;
  }
}

type SidecarConfigState = "enabled" | "disabled" | "unconfigured";

function parseSidecarConfigState(text: string): SidecarConfigState {
  if (TEAM_WAKE_SIDECAR_ID === null) return "unconfigured";
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "unconfigured";
  }
  if (!isRecord(parsed) || !isRecord(parsed.sidecars)) return "unconfigured";
  const entry = parsed.sidecars[TEAM_WAKE_SIDECAR_ID];
  if (!isRecord(entry)) return "unconfigured";
  if (entry.enabled === false) return "disabled";
  if (entry.enabled === true) return "enabled";
  // Newer hosts register running sidecars with metadata rather than an enabled flag.
  if (entry.enabled === undefined && (entry.schemaVersion === 1 ||
      (typeof entry.projectId === "string" && entry.projectId.trim().length > 0))) return "enabled";
  return "unconfigured";
}

async function sidecarConfigStateAsync(home = systemHome()): Promise<SidecarConfigState> {
  if (TEAM_WAKE_SIDECAR_ID === null) return "disabled";
  if (typeof home !== "string" || !path.isAbsolute(home)) return "unconfigured";
  try {
    const config = path.join(home, ".gemini", "config");
    const stats = await nodeFsp.lstat(config);
    if (stats.isSymbolicLink() || !stats.isDirectory()) return "unconfigured";
    if (path.relative(await nodeFsp.realpath(config), config) !== "") return "unconfigured";
    const file = await readPrivateBytes(path.join(config, SIDECAR_CONFIG_FILE_NAME), MAX_SIDECAR_CONFIG_BYTES);
    return file === null ? "unconfigured" : parseSidecarConfigState(file.bytes.toString("utf8"));
  } catch {
    return "unconfigured";
  }
}

/** Supplies both UI transports with the same status and exact manual configuration key. */
export function wakeSidecarSettings(home?: string): { sidecar_enabled: boolean; sidecar_id: TeamWakeSidecarId | null } {
  return { sidecar_enabled: sidecarEnabled(home), sidecar_id: TEAM_WAKE_SIDECAR_ID };
}

/** Rejects an unknown installation before any host settings are accessed. */
export function requireWakeSidecarId(): TeamWakeSidecarId {
  if (TEAM_WAKE_SIDECAR_ID !== null) return TEAM_WAKE_SIDECAR_ID;
  throw new TeamError("TEAM_UNAUTHORIZED", "Cannot identify the installed Agent Team Sidecar. Verify the plugin installation before enabling it.");
}

/** File name of the Sidecar consumer heartbeat, cursor and failure record. */
export const WAKE_CONSUMER_STATE_FILE_NAME = "wake-sidecar-state.json";
/** A consumer heartbeat older than this cannot prove that wakes are being consumed. */
export const WAKE_CONSUMER_STALE_MS = 5_000;
/** Maximum number of unconfirmed wake events returned to the Lead in one wait. */
export const MAX_UNCONFIRMED_WAKES = 32;
/** Maximum length of one persisted delivery failure category. */
const MAX_FAILURE_CATEGORY_LENGTH = 64;

/**
 * Health of the team-wake consumer, derived only from files on disk. Being
 * enabled in the host configuration proves nothing: the Lead may short-circuit
 * its wait only while a live consumer heartbeat is inside
 * WAKE_CONSUMER_STALE_MS. Everything else is degraded and falls back to the
 * blocking wait, with the unconfirmed events as an explicit gap report.
 */
export type WakeConsumerStatus =
  | "disabled"
  | "ready"
  | "degraded"
  | "starting"
  | "stopped"
  | "stale"
  | "corrupt";

/** Why a live consumer still cannot be trusted to have consumed every wake. */
export type WakeConsumerDegradedReason = "delivery_failed" | "backlog" | "clock_skew";

/** One wake delivery failure recorded by the consumer; contains no prompt text. */
export interface WakeConsumerFailure {
  at: string;
  category: string;
  event_ids: string[];
}

/** Credential-free consumer health plus the unconfirmed wake events of one board. */
export interface WakeConsumerHealth {
  enabled: boolean;
  status: WakeConsumerStatus;
  ready: boolean;
  degraded: boolean;
  stale_after_ms: number;
  /** Queue records without a delivery record, across every board, including failures. */
  pending: number;
  /** Unconfirmed records of the requested board and conversation, before truncation. */
  unconfirmed_total: number;
  unconfirmed: WakeEvent[];
  /** Records the consumer tried and failed to deliver; they are not delivered. */
  failed: number;
  /** Reasons a fresh heartbeat is still not enough to short-circuit the Lead wait. */
  degraded_reasons: WakeConsumerDegradedReason[];
  delivered: number;
  /** Newest event id present in the queue, for Lead-side de-duplication. */
  cursor?: string;
  heartbeat_at?: string;
  started_at?: string;
  stopped_at?: string;
  last_ack_at?: string;
  pid?: number;
  last_failure?: WakeConsumerFailure;
}

interface WakeConsumerStateFile {
  delivered: string[];
  /** Dead-lettered events: attempted and failed, deliberately not in delivered. */
  failed: string[];
  heartbeatAt: string | null;
  startedAt: string | null;
  stoppedAt: string | null;
  lastAckAt: string | null;
  pid: number | null;
  lastFailure: WakeConsumerFailure | null;
}

type WakeConsumerState = { state: WakeConsumerStateFile | null; corrupt: boolean };
const consumerStateCache = new Map<string, WakeCacheEntry<WakeConsumerState>>();

async function readWakeConsumerStateFile(directory: string): Promise<WakeConsumerState> {
  const target = path.join(directory, WAKE_CONSUMER_STATE_FILE_NAME);
  try {
    const file = await readCacheableWakeFile(target, MAX_SIDECAR_CONFIG_BYTES);
    if (file !== null) return structuredClone(parseCachedWakeFile(consumerStateCache, file, parseWakeConsumerState));
  } catch {
    // An unreadable or unsafe state file has never proven the consumer is live.
  }
  return { state: null, corrupt: false };
}

function parseWakeConsumerState(text: string): WakeConsumerState {
  try {
    const value: unknown = JSON.parse(text);
    if (!isRecord(value)) return { state: null, corrupt: true };
    const isoTime = (input: unknown): string | null =>
      typeof input === "string" && Number.isFinite(Date.parse(input)) ? input : null;
    const eventIds = (input: unknown): string[] =>
      Array.isArray(input)
        ? input
            .filter((id): id is string => typeof id === "string" && EVENT_ID_PATTERN.test(id))
            .slice(-(MAX_QUEUE_EVENTS * 2))
        : [];
    const delivered = eventIds(value.delivered);
    const failed = eventIds(value.failed);
    let lastFailure: WakeConsumerFailure | null = null;
    if (isRecord(value.lastFailure)) {
      const at = isoTime(value.lastFailure.at);
      const category = value.lastFailure.category;
      if (at !== null && typeof category === "string" && category.length > 0) {
        lastFailure = {
          at,
          category: category.slice(0, MAX_FAILURE_CATEGORY_LENGTH),
          event_ids: Array.isArray(value.lastFailure.eventIds)
            ? value.lastFailure.eventIds
                .filter((id): id is string => typeof id === "string" && EVENT_ID_PATTERN.test(id))
                .slice(0, MAX_UNCONFIRMED_WAKES)
            : [],
        };
      }
    }
    return {
      state: {
        delivered,
        failed,
        heartbeatAt: isoTime(value.heartbeatAt),
        startedAt: isoTime(value.startedAt),
        stoppedAt: isoTime(value.stoppedAt),
        lastAckAt: isoTime(value.lastAckAt),
        pid: typeof value.pid === "number" && Number.isInteger(value.pid) && value.pid > 0 ? value.pid : null,
        lastFailure,
      },
      corrupt: false,
    };
  } catch {
    return { state: null, corrupt: true };
  }
}

/**
 * Reads the consumer heartbeat, delivery cursor and the unconfirmed wake
 * events. Never throws: an unreadable home, queue or state file degrades the
 * health instead of failing the caller.
 */
export async function readWakeConsumerHealth(
  options: {
    home?: string;
    boardId?: string;
    /** When set, only unconfirmed events of this Lead conversation are reported. */
    conversationId?: string;
    clock?: WakeClock;
    staleMs?: number;
  } = {},
): Promise<WakeConsumerHealth> {
  const staleMs =
    options.staleMs !== undefined && Number.isFinite(options.staleMs) && options.staleMs > 0
      ? options.staleMs
      : WAKE_CONSUMER_STALE_MS;
  const clock = options.clock ?? systemClock;
  const empty = (enabled: boolean, status: WakeConsumerStatus): WakeConsumerHealth => ({
    enabled,
    status,
    ready: false,
    degraded: true,
    stale_after_ms: staleMs,
    pending: 0,
    unconfirmed_total: 0,
    unconfirmed: [],
    failed: 0,
    degraded_reasons: [],
    delivered: 0,
  });
  if (TEAM_WAKE_SIDECAR_ID === null) return empty(false, "disabled");
  const configState = await sidecarConfigStateAsync(options.home);
  if (configState === "disabled") return empty(false, "disabled");
  let directory: string;
  try {
    directory = options.home === undefined ? resolveWakeHome(undefined) : requireWakeHome(options.home);
    // A heartbeat may replace missing configuration, but never trust one read
    // through a symlinked wake directory or config ancestor.
    if (configState === "unconfigured") await assertDirectoryChain(directory, false);
  } catch {
    return empty(false, "disabled");
  }
  const [queue, { state, corrupt }] = await Promise.all([
    readQueue(path.join(directory, WAKE_QUEUE_FILE_NAME)).catch(() => []),
    readWakeConsumerStateFile(directory),
  ]);
  const deliveredIds = new Set(state?.delivered ?? []);
  const failedIds = new Set(state?.failed ?? []);
  const queueIds = new Set(queue.map((event) => event.eventId));
  // A dead-lettered id the bounded queue has already pruned is stale bookkeeping:
  // it must not degrade a healthy consumer forever.
  const failedOutstanding = [...failedIds].filter((id) => queueIds.has(id)).length;
  const pending = queue.filter((event) => !deliveredIds.has(event.eventId)).length;
  const latest = queue.length > 0 ? (queue[queue.length - 1] as WakeEvent) : undefined;
  const boardId = options.boardId;
  const conversationId = options.conversationId?.toLowerCase();
  // Filter to this Lead's board and conversation before truncation, so one busy
  // board can never hide the events this Lead still needs to act on.
  const unconfirmedAll = queue.filter(
    (event) =>
      !deliveredIds.has(event.eventId) &&
      (boardId === undefined || event.boardId === boardId) &&
      (conversationId === undefined || event.conversationId.toLowerCase() === conversationId),
  );
  let status: WakeConsumerStatus;
  const degradedReasons: WakeConsumerDegradedReason[] = [];
  if (state === null) {
    if (configState === "unconfigured") return empty(false, "disabled");
    status = corrupt ? "corrupt" : "starting";
  } else {
    const nowMs = clock.now().getTime();
    const heartbeatMs = state.heartbeatAt === null ? null : Date.parse(state.heartbeatAt);
    const stoppedMs = state.stoppedAt === null ? null : Date.parse(state.stoppedAt);
    const stopped = stoppedMs !== null && (heartbeatMs === null || stoppedMs >= heartbeatMs);
    if (configState === "unconfigured" && (stopped || heartbeatMs === null ||
        !(nowMs - heartbeatMs <= staleMs && heartbeatMs - nowMs <= staleMs))) {
      return empty(false, "disabled");
    }
    if (stopped) {
      status = "stopped";
    } else if (heartbeatMs === null) {
      status = "starting";
    } else if (nowMs - heartbeatMs > staleMs) {
      status = "stale";
    } else {
      // A heartbeat from the future is as untrustworthy as an old one: the two
      // clocks disagree, so "recent" proves nothing about consumption.
      if (heartbeatMs - nowMs > staleMs) degradedReasons.push("clock_skew");
      if (failedOutstanding > 0) degradedReasons.push("delivery_failed");
      if (pending > MAX_UNCONFIRMED_WAKES) degradedReasons.push("backlog");
      status = degradedReasons.length > 0 ? "degraded" : "ready";
    }
  }
  const ready = status === "ready";
  return {
    enabled: true,
    status,
    ready,
    degraded: !ready,
    stale_after_ms: staleMs,
    pending,
    unconfirmed_total: unconfirmedAll.length,
    unconfirmed: unconfirmedAll.slice(-MAX_UNCONFIRMED_WAKES),
    failed: failedOutstanding,
    degraded_reasons: degradedReasons,
    delivered: deliveredIds.size,
    ...(latest === undefined ? {} : { cursor: latest.eventId }),
    ...(state?.heartbeatAt ? { heartbeat_at: state.heartbeatAt } : {}),
    ...(state?.startedAt ? { started_at: state.startedAt } : {}),
    ...(state?.stoppedAt ? { stopped_at: state.stoppedAt } : {}),
    ...(state?.lastAckAt ? { last_ack_at: state.lastAckAt } : {}),
    ...(state?.pid !== null && state?.pid !== undefined ? { pid: state.pid } : {}),
    ...(state?.lastFailure ? { last_failure: state.lastFailure } : {}),
  };
}

/** Result of enabling the team-wake Sidecar in the host configuration. */
export interface SidecarEnableResult {
  enabled: true;
  sidecar_id: TeamWakeSidecarId;
  /** True when config.json was created from scratch. */
  created: boolean;
  /** Absolute path of the host config.json that was written. */
  path: string;
}

/**
 * Enables only this install's team-wake Sidecar in the Antigravity host configuration.
 *
 * Every other key in `config.json` is preserved verbatim, because that file
 * belongs to the host and may hold unrelated Sidecar settings. The rules are:
 *
 *   - the config directory (`<home>/.gemini/config`) is created with mode 0700
 *     when missing, and every existing component must be a real directory, never
 *     a link, so a swapped-in directory cannot redirect the write;
 *   - a missing file is created atomically (tmp + fsync + rename);
 *   - an existing file must be a private regular file of bounded size, and its
 *     JSON must already be a plain object with compatible `sidecars` shapes —
 *     otherwise this REFUSES to overwrite it and the operator fixes it manually.
 */
export async function enableSidecarConfig(home?: string): Promise<SidecarEnableResult> {
  const sidecarId = requireWakeSidecarId();
  const directory = await ensureConfigDirectory(home);
  const target = path.join(directory, SIDECAR_CONFIG_FILE_NAME);
  let created = false;
  await withLock(target, async () => {
    const existing = await readExistingSidecarConfig(target);
    if (existing === null) {
      await replaceSidecarConfig(target, serializeSidecarConfig({
        sidecars: { [sidecarId]: { enabled: true } },
      }));
      created = true;
      return;
    }
    const document = parseSidecarConfig(existing, sidecarId);
    const sidecars: Record<string, unknown> = isRecord(document.sidecars) ? document.sidecars : {};
    const current = sidecars[sidecarId];
    const entry = isRecord(current) ? current : {};
    entry.enabled = true;
    sidecars[sidecarId] = entry;
    document.sidecars = sidecars;
    await replaceSidecarConfig(target, serializeSidecarConfig(document));
  });
  return { enabled: true, sidecar_id: sidecarId, created, path: target };
}

/** Validates and normalizes the public input without stamping it. */
export function normalizeWakeInput(value: unknown): WakeInput {
  if (!isRecord(value)) throw invalidArgument("the wake event is invalid");
  const conversationId = value.conversationId;
  if (typeof conversationId !== "string" || !UUID_PATTERN.test(conversationId)) {
    throw invalidArgument("the wake conversation must be an Antigravity UUID", {
      field: "conversationId",
    });
  }
  const boardId = value.boardId;
  if (
    typeof boardId !== "string" ||
    !BOARD_ID_PATTERN.test(boardId) ||
    boardId.endsWith(".") ||
    WINDOWS_RESERVED_NAME.test(boardId)
  ) {
    throw invalidArgument("the wake board id contains unsafe path characters", { field: "boardId" });
  }
  const memberId = value.memberId;
  if (
    typeof memberId !== "string" ||
    memberId.length === 0 ||
    memberId.length > MAX_WAKE_ID_LENGTH ||
    !MEMBER_ID_PATTERN.test(memberId)
  ) {
    throw invalidArgument("the wake member id is invalid", { field: "memberId" });
  }
  const kind = value.kind;
  if (typeof kind !== "string" || !(WAKE_KINDS as readonly string[]).includes(kind)) {
    throw invalidArgument("the wake kind must be completed, error or message", { field: "kind" });
  }
  const summary = value.summary;
  if (summary !== undefined && (typeof summary !== "string" || summary.length === 0)) {
    throw invalidArgument("the wake summary must be a non-empty string", { field: "summary" });
  }
  return {
    conversationId,
    boardId,
    memberId,
    kind: kind as WakeKind,
    summary: typeof summary === "string" ? summary : kind,
  };
}

export interface SanitizeOptions {
  /** Replaces every configured credential before the shape rules run. */
  readonly redact?: (text: string) => string;
  /** Upper bound of the returned text; defaults to MAX_SUMMARY_LENGTH. */
  readonly limit?: number;
}

/**
 * Turns arbitrary teammate text into one bounded, credential-free summary line:
 * a caller redactor runs first, then control characters are dropped, whitespace
 * is folded, credential shapes are redacted and the text is cut to the limit.
 */
export function sanitizeWakeSummary(text: string, options: SanitizeOptions = {}): string {
  if (typeof text !== "string") return "";
  const limit = typeof options.limit === "number" && options.limit > 0 ? options.limit : MAX_SUMMARY_LENGTH;
  let output = options.redact === undefined ? text : options.redact(text);
  output = output.replace(CONTROL_PATTERN, " ");
  output = output.replace(WHITESPACE_PATTERN, " ").trim();
  output = output.replace(SHAPE_OPENAI_KEY, REDACTED);
  output = output.replace(SHAPE_BEARER, `$1${REDACTED}`);
  output = output.replace(
    SHAPE_HEADER,
    (match: string, name: string, separator: string, quote: string, value: string): string => {
      if (CREDENTIAL_SCHEMES.has(value.toLowerCase())) return match;
      return `${name}${separator}${quote}${REDACTED}`;
    },
  );
  return output.length > limit ? output.slice(0, limit - 1) + "\u2026" : output;
}

function createEventId(): string {
  return `evt_${encodeCrockford(process.hrtime.bigint() / 1_000_000n, 13)}${randomCrockford()}${randomCrockford()}`;
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function encodeCrockford(value: bigint, length: number): string {
  let remaining = value;
  let output = "";
  for (let index = 0; index < length; index += 1) {
    output = CROCKFORD[Number(remaining % 32n)] + output;
    remaining /= 32n;
  }
  return output;
}

function randomCrockford(): string {
  const bytes = randomBytes(8);
  let output = "";
  let buffer = 0;
  let bits = 0;
  for (let index = 0; index < bytes.length && output.length < 6; index += 1) {
    buffer = (buffer << 8) | bytes[index]!;
    bits += 8;
    while (bits >= 5 && output.length < 6) {
      bits -= 5;
      output += CROCKFORD[(buffer >>> bits) & 31];
    }
  }
  return output;
}

/** Validates an explicit home the way resolveWakeHome() does, before any work. */
function requireWakeHome(home: string): string {
  if (typeof home !== "string" || home.length === 0 || !path.isAbsolute(home)) {
    throw invalidArgument("the wake home must be an absolute path", { field: "home" });
  }
  return resolveWakeHome(home);
}

function resolveWakeHome(home: string | undefined): string {
  const fallback = home === undefined ? systemHome() : home;
  if (typeof fallback !== "string" || fallback.length === 0 || !path.isAbsolute(fallback)) {
    throw invalidArgument("the wake home must be an absolute path", { field: "home" });
  }
  if (path.basename(fallback) === "agent-team") return fallback;
  return path.join(fallback, ".gemini", "config", "agent-team");
}

/** Forgets the resolved machine home; tests call it so "no home" stays hermetic. */
export function flushWakeHome(): void {
  machineHome = undefined;
}

function systemHome(): string | undefined {
  if (machineHome !== undefined) return machineHome;
  try {
    machineHome = homedir();
    return machineHome;
  } catch {
    return undefined;
  }
}
let machineHome: string | undefined;

async function ensureWakeDirectory(directory: string): Promise<string> {
  const resolved = path.resolve(directory);
  await assertDirectoryChain(resolved, true);
  let stats: nodeFs.Stats | null = null;
  try {
    stats = await nodeFsp.lstat(resolved);
  } catch (error) {
    if (errorCodeOf(error) !== "ENOENT") throw persistenceFailure("inspect", resolved, error);
  }
  if (stats === null) {
    try {
      await nodeFsp.mkdir(resolved, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw persistenceFailure("create", resolved, error);
    }
    try {
      if (path.relative(await nodeFsp.realpath(resolved), resolved) !== "") {
        throw invalidArgument("the wake directory is unsafe", { path: resolved });
      }
    } catch (error) {
      if (error instanceof TeamError) throw error;
      throw persistenceFailure("inspect", resolved, error);
    }
  }
  await assertDirectoryChain(resolved, false);
  return resolved;
}

/**
 * Verifies that the directory itself (and every existing ancestor) is a real
 * directory and never a link. With alsoMissing the check stops at the first
 * missing component, which is created later.
 */
async function assertDirectoryChain(
  directory: string,
  alsoMissing: boolean,
): Promise<void> {
  let current = directory;
  for (;;) {
    let stats: nodeFs.Stats;
    try {
      stats = await nodeFsp.lstat(current);
    } catch (error) {
      if (alsoMissing && errorCodeOf(error) === "ENOENT") {
        const parent = path.dirname(current);
        if (parent === current) return;
        current = parent;
        continue;
      }
      throw persistenceFailure("inspect", current, error);
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw invalidArgument("the wake directory is unsafe", { path: current });
    }
    try {
      if (path.relative(await nodeFsp.realpath(current), current) !== "") {
        throw invalidArgument("the wake directory is unsafe", { path: current });
      }
    } catch (error) {
      if (error instanceof TeamError) throw error;
      throw invalidArgument("the wake directory is unsafe", { path: current });
    }
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

interface PrivateWakeFile {
  bytes: Buffer;
  stats: nodeFs.BigIntStats;
}

/** Validate the leaf and bound the descriptor read, even if the file grows. */
async function readPrivateBytes(target: string, maxBytes: number): Promise<PrivateWakeFile | null> {
  try {
    const stats = await nodeFsp.lstat(target, { bigint: true });
    if (stats.isSymbolicLink() || !stats.isFile() || stats.nlink !== 1n) {
      throw invalidArgument("the wake file is not a private regular file", { path: target });
    }
    if (stats.size < 0n || stats.size > BigInt(maxBytes)) return null;
    const flags = nodeFs.constants.O_RDONLY | (process.platform === "win32" ? 0 :
      nodeFs.constants.O_NOFOLLOW | nodeFs.constants.O_NONBLOCK);
    const handle = await nodeFsp.open(target, flags);
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || opened.nlink !== 1n || !sameWakeFileVersion(stats, opened)) return null;
      const size = Number(opened.size);
      const bytes = Buffer.allocUnsafe(size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      const final = await handle.stat({ bigint: true });
      if (offset !== size || final.nlink !== 1n || !sameWakeFileVersion(opened, final)) return null;
      return { bytes: bytes.subarray(0, size), stats: opened };
    } finally {
      await handle.close().catch(() => undefined);
    }
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") return null;
    throw error;
  }
}

function sameWakeFileVersion(a: nodeFs.BigIntStats, b: nodeFs.BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

interface CacheableWakeFile extends PrivateWakeFile {
  canonical: string;
}

async function readCacheableWakeFile(target: string, maxBytes: number): Promise<CacheableWakeFile | null> {
  const file = await readPrivateBytes(target, maxBytes);
  if (file === null) return null;
  const canonical = await nodeFsp.realpath(target);
  const current = await nodeFsp.lstat(target, { bigint: true });
  if (!current.isFile() || current.nlink !== 1n || !sameWakeFileVersion(file.stats, current)) return null;
  return { ...file, canonical };
}

const MAX_WAKE_CACHE_ENTRIES = 64;
interface WakeCacheEntry<T> {
  stats: nodeFs.BigIntStats;
  digest: string;
  value: T;
}

function parseCachedWakeFile<T>(cache: Map<string, WakeCacheEntry<T>>, file: CacheableWakeFile, parse: (text: string) => T): T {
  // File metadata only selects a candidate: even restored/coarse timestamps
  // must never let an in-place rewrite reuse a stale parse.
  const digest = createHash("sha256").update(file.bytes).digest("hex");
  const key = process.platform === "win32" ? file.canonical.toLowerCase() : file.canonical;
  const candidate = cache.get(key);
  const entry = candidate !== undefined && sameWakeFileVersion(candidate.stats, file.stats) && candidate.digest === digest
    ? candidate
    : { stats: file.stats, digest, value: parse(file.bytes.toString("utf8")) };
  cache.delete(key);
  cache.set(key, entry);
  if (cache.size > MAX_WAKE_CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
  return entry.value;
}

// Preserve the fallback for older/malformed records: an invalid id gets a new
// id on each read, rather than making that generated id part of the cache.
type ParsedWakeEvent = Omit<WakeEvent, "eventId"> & { eventId: string | null };
const queueCache = new Map<string, WakeCacheEntry<ParsedWakeEvent[]>>();

/** Reads back the queue; a missing file reads as empty. */
async function readQueue(target: string): Promise<WakeEvent[]> {
  try {
    const file = await readCacheableWakeFile(target, MAX_QUEUE_BYTES + 4096);
    if (file === null) return [];
    const events = parseCachedWakeFile(queueCache, file, parseQueue);
    return events.map((event) => ({ ...event, eventId: event.eventId ?? createEventId() }));
  } catch (error) {
    if (error instanceof TeamError) throw error;
    if (errorCodeOf(error) === "ENOENT") return [];
    throw persistenceFailure("read", target, error);
  }
}

function parseQueue(text: string): ParsedWakeEvent[] {
  const events: ParsedWakeEvent[] = [];
  for (const line of text.split("\n")) {
    const parsed = parseLine(line);
    if (parsed !== null) events.push(parsed);
  }
  return events;
}

function parseLine(line: string): ParsedWakeEvent | null {
  if (line.trim().length === 0) return null;
  try {
    const value: unknown = JSON.parse(line);
    if (!isRecord(value)) return null;
    const createdAt = value.createdAt;
    if (typeof createdAt !== "string" || !Number.isFinite(Date.parse(createdAt))) return null;
    if (typeof value.summary !== "string") return null;
    const normalized = normalizeWakeInput(value);
    return {
      eventId:
        typeof value.eventId === "string" && EVENT_ID_PATTERN.test(value.eventId)
          ? value.eventId
          : null,
      conversationId: normalized.conversationId,
      boardId: normalized.boardId,
      memberId: normalized.memberId,
      kind: normalized.kind,
      summary: sanitizeWakeSummary(normalized.summary),
      createdAt,
    };
  } catch {
    return null;
  }
}

/** Appends one record and drops the oldest ones until the queue fits its bounds. */
export function appendBounded(previous: readonly WakeEvent[], record: WakeEvent): WakeEvent[] {
  const newestFirst = [record];
  const seen = new Set<string>([record.eventId]);
  let bytes = Buffer.byteLength(JSON.stringify(record), "utf8") + 1;
  // The old count pass kept the most recent copy of each id, then removed
  // records from the front to fit the byte cap. Walk that same suffix backwards
  // and stop at the first overflow; an older record cannot survive that cut.
  for (let index = previous.length - 1; index >= 0 && newestFirst.length < MAX_QUEUE_EVENTS; index -= 1) {
    if (bytes >= MAX_QUEUE_BYTES) break;
    const event = previous[index] as WakeEvent;
    if (seen.has(event.eventId)) continue;
    seen.add(event.eventId);
    bytes += Buffer.byteLength(JSON.stringify(event), "utf8") + 1;
    if (bytes > MAX_QUEUE_BYTES) break;
    newestFirst.push(event);
  }
  // Keep the newest record even when it alone exceeds the byte bound.
  return newestFirst.reverse();
}

function serializeQueue(events: readonly WakeEvent[]): string {
  return events.map((event) => JSON.stringify(event)).join("\n") + "\n";
}

async function withLock<T>(target: string, run: () => Promise<T>): Promise<T> {
  await assertLockPath(target + ".lock", true);
  let release: (() => Promise<void>) | null = null;
  try {
    release = await lockfile.lock(target, LOCK_OPTIONS);
  } catch (error) {
    throw persistenceFailure("lock", target, error);
  }
  try {
    await assertLockPath(target + ".lock");
    await assertPrivateOrMissing(target);
    return await run();
  } finally {
    if (release !== null) await release().catch(() => undefined);
  }
}

async function assertLockPath(lockPath: string, allowMissing = false): Promise<void> {
  // Before acquisition a concurrent unlock can race realpath: on Windows the
  // open handle can report a deleted name or EBADF instead of ENOENT. Recheck
  // from lstat once. A lock we already hold must pass on the first attempt.
  const attempts = allowMissing ? 2 : 1;
  for (let i = 0; i < attempts; i++) {
    let stats: nodeFs.Stats;
    try {
      stats = await nodeFsp.lstat(lockPath);
    } catch (error) {
      if (allowMissing && errorCodeOf(error) === "ENOENT") return;
      throw persistenceFailure("inspect", lockPath, error);
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) break;
    try {
      if (path.relative(await nodeFsp.realpath(lockPath), lockPath) === "") return;
    } catch (error) {
      const code = errorCodeOf(error);
      if (allowMissing && code === "ENOENT") return;
      if (code !== "EBADF") break;
    }
  }
  throw corruptFailure("the wake queue lock path is unsafe", { path: lockPath });
}

async function assertPrivateOrMissing(target: string): Promise<void> {
  let stats: nodeFs.Stats;
  try {
    stats = await nodeFsp.lstat(target);
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") return;
    throw persistenceFailure("inspect", target, error);
  }
  if (stats.isSymbolicLink() || !stats.isFile() || stats.nlink > 1) {
    throw corruptFailure("the wake queue is not a private regular file", { path: target });
  }
}

async function replaceFile(target: string, body: string): Promise<void> {
  const temporary = `${target}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  let handle: nodeFsp.FileHandle | null = null;
  try {
    handle = await nodeFsp.open(temporary, "wx", 0o600);
    await handle.write(body);
    await handle.sync();
    await handle.close();
    handle = null;
    await nodeFsp.rename(temporary, target);
  } catch (error) {
    if (handle !== null) await handle.close().catch(() => undefined);
    await nodeFsp.unlink(temporary).catch(() => undefined);
    throw persistenceFailure("replace", target, error);
  }
}

/** Reads a small regular file without following a link; null when it is absent or unsafe. */
function readPrivateFile(target: string): string | null {
  let stats: nodeFs.Stats;
  try {
    stats = nodeFs.lstatSync(target);
  } catch {
    return null;
  }
  if (stats.isSymbolicLink() || !stats.isFile() || stats.nlink > 1 || stats.size > MAX_SIDECAR_CONFIG_BYTES) {
    return null;
  }
  const flags = nodeFs.constants.O_RDONLY | (process.platform === "win32" ? 0 : nodeFs.constants.O_NOFOLLOW);
  let fd: number;
  try {
    fd = nodeFs.openSync(target, flags);
  } catch {
    return null;
  }
  try {
    const opened = nodeFs.fstatSync(fd);
    if (!opened.isFile() || opened.nlink > 1 || opened.size !== stats.size) return null;
    return nodeFs.readFileSync(fd, "utf8");
  } catch {
    return null;
  } finally {
    try {
      nodeFs.closeSync(fd);
    } catch {
      // The descriptor is gone with the file handle anyway.
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const INVALID_SIDECAR_CONFIG =
  "Existing config.json contains invalid JSON; refusing to overwrite. Fix it manually or copy the JSON snippet.";

/**
 * Resolves the host config directory (`<home>/.gemini/config`). A path that
 * already ends in `.gemini` or `.gemini/config` is accepted as well, so a caller
 * that already resolved the config home is not silently double-nested.
 */
function resolveConfigHome(home: string | undefined): string {
  const fallback = home === undefined ? systemHome() : home;
  if (typeof fallback !== "string" || fallback.length === 0 || !path.isAbsolute(fallback)) {
    throw invalidArgument("the wake home must be an absolute path", { field: "home" });
  }
  const base = path.resolve(fallback);
  if (path.basename(base) === ".gemini") return path.join(base, "config");
  if (path.basename(base) === "config" && path.basename(path.dirname(base)) === ".gemini") return base;
  return path.join(base, ".gemini", "config");
}

/** Creates the config directory (mode 0700) when missing and re-verifies the chain. */
async function ensureConfigDirectory(home: string | undefined): Promise<string> {
  const directory = resolveConfigHome(home);
  await assertDirectoryChain(directory, true);
  let stats: nodeFs.Stats | null = null;
  try {
    stats = await nodeFsp.lstat(directory);
  } catch (error) {
    if (errorCodeOf(error) !== "ENOENT") throw sidecarConfigFailure("inspect", directory, error);
  }
  if (stats === null) {
    try {
      await nodeFsp.mkdir(directory, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw sidecarConfigFailure("create", directory, error);
    }
  }
  await assertDirectoryChain(directory, false);
  return directory;
}

/**
 * Reads the existing host config, or returns null when it does not exist. An
 * unsafe file (link, hardlink, directory, oversized) is a hard error: the caller
 * must never overwrite something it could not inspect safely.
 */
async function readExistingSidecarConfig(target: string): Promise<string | null> {
  let stats: nodeFs.Stats;
  try {
    stats = await nodeFsp.lstat(target);
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") return null;
    throw sidecarConfigFailure("inspect", target, error);
  }
  if (stats.isSymbolicLink() || !stats.isFile() || stats.nlink !== 1) {
    throw corruptFailure("the sidecar config is not a private regular file", { path: target });
  }
  if (stats.size > MAX_SIDECAR_CONFIG_BYTES) {
    throw corruptFailure("the sidecar config is larger than the inspected limit", {
      path: target,
      size: stats.size,
    });
  }
  const text = readPrivateFile(target);
  if (text === null) {
    throw corruptFailure("the sidecar config changed while it was being read", { path: target });
  }
  return text;
}

/**
 * Strictly parses an existing config.json. Malformed JSON, a non-object top
 * level or an incompatible `sidecars` shape is refused with one fixed message so
 * the operator can fix the file by hand instead of losing host settings.
 */
function parseSidecarConfig(text: string, sidecarId: TeamWakeSidecarId): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw invalidArgument(INVALID_SIDECAR_CONFIG);
  }
  if (!isRecord(parsed)) throw invalidArgument(INVALID_SIDECAR_CONFIG);
  if (parsed.sidecars !== undefined && !isRecord(parsed.sidecars)) {
    throw invalidArgument(INVALID_SIDECAR_CONFIG);
  }
  if (isRecord(parsed.sidecars)) {
    const entry = parsed.sidecars[sidecarId];
    if (entry !== undefined && !isRecord(entry)) throw invalidArgument(INVALID_SIDECAR_CONFIG);
  }
  return parsed;
}

function serializeSidecarConfig(document: Record<string, unknown>): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}

/** Writes config.json atomically: a private tmp file is fsynced and renamed. */
async function replaceSidecarConfig(target: string, body: string): Promise<void> {
  const temporary = `${target}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  let handle: nodeFsp.FileHandle | null = null;
  try {
    handle = await nodeFsp.open(temporary, "wx", 0o600);
    await handle.write(body);
    await handle.sync();
    await handle.close();
    handle = null;
    await nodeFsp.rename(temporary, target);
  } catch (error) {
    if (handle !== null) await handle.close().catch(() => undefined);
    await nodeFsp.unlink(temporary).catch(() => undefined);
    throw sidecarConfigFailure("replace", target, error);
  }
}

function sidecarConfigFailure(action: string, target: string, cause?: unknown): TeamError {
  const causeCode = errorCodeOf(cause) ?? "unknown";
  const code = causeCode === "EACCES" || causeCode === "EPERM"
    ? "TEAM_UNAUTHORIZED"
    : "TEAM_TASK_PERSISTENCE_UNCONFIRMED";
  return new TeamError(code, "could not " + action + " the sidecar configuration", {
    path: target,
    cause: causeCode,
  });
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function invalidArgument(message: string, details: Record<string, unknown> = {}): TeamError {
  return new TeamError("TEAM_INVALID_ARGUMENT", message, details);
}

function persistenceFailure(action: string, target: string, cause?: unknown): TeamError {
  const causeCode = errorCodeOf(cause) ?? "unknown";
  const code = causeCode === "EACCES" || causeCode === "EPERM"
    ? "TEAM_UNAUTHORIZED"
    : "TEAM_TASK_PERSISTENCE_UNCONFIRMED";
  return new TeamError(code, "could not " + action + " the lead wake queue", {
    path: target,
    cause: causeCode,
  });
}

function corruptFailure(message: string, details: Record<string, unknown>): TeamError {
  return new TeamError("TEAM_STATE_CORRUPT", message, details);
}
