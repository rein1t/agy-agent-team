import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync, utimesSync } from "node:fs";
import type { BigIntStats, Stats } from "node:fs";
import { lstat, open, opendir, realpath, rename, unlink } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { classifyExecution, executionDirectory, scanExecutionSnapshots } from "../external/execution-registry.js";
import type { FileHandle } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { ACTIVITY_FILE_NAME, ACTIVE_ACTIVITY_STATES, ACTIVITY_STALE_MS, isActivityState, MAX_ACTIVITY_BYTES, type ActivityMember } from "../activity.js";
import { acquireTaskJournalLock, TASK_JOURNAL_FILE_NAME } from "../journal.js";
import { TaskProjection } from "../projection.js";
import { probeRuntimeCapabilities, sameStateDir } from "../runtime-control.js";
import { isTaskAccepted } from "../task-completion.js";
import { ConfigFiles, isJsonObject } from "../state-files.js";
import { DEFAULT_STATE_DIR, normalizeBoardId, TeamError } from "../types.js";
import { isTempWorkspacePath, rememberActiveWorkspace, sameWorkspace } from "./active-workspace.js";

export { isTempWorkspacePath, readActiveWorkspace, rememberActiveWorkspace, sameWorkspace } from "./active-workspace.js";
export type { ActiveWorkspace } from "./active-workspace.js";

export interface RecentBoard {
  workspace_root: string;
  board_id: string;
  updated_at: string;
}

export interface AvailableBoard extends RecentBoard {
  task_count: number;
  /** Number of in_progress tasks; omitted when 0 for compact backward-compatible payloads. */
  active_task_count?: number;
  /** Number of currently active/running members; omitted when 0. */
  running_member_count?: number;
  /** Bound Lead conversation UUID when available in activity.json. */
  lead_conversation_id?: string;
  /** True when the board carries a valid archive marker. */
  archived?: boolean;
  /** ISO-8601 moment the board was archived. */
  archived_at?: string;
}

export interface ScanWorkspaceBoardsOptions {
  /** Includes archived boards in the result; the default hides them. */
  includeArchived?: boolean;
}

export interface BoardArchiveState {
  archived: boolean;
  archivedAt?: string;
}

export interface BoardArchiveReceipt {
  board_id: string;
  archived: boolean;
  archived_at?: string;
}

export interface BoardCleanupResult {
  /** Boards whose archive marker rename committed in this call. */
  archived: string[];
  /** Boards skipped without committing a marker in this call. */
  skipped: string[];
}

/** Safe marker file inside a board directory; the only archive state there is. */
export const BOARD_ARCHIVE_FILE = "archive.json";

const RECENT_FILE = "recent-boards.json";
const RECENT_LIMIT = 10;
const MAX_BOARD_OPTIONS = 256;
const BOARD_SCAN_CONCURRENCY = 4;
const MAX_JOURNAL_BYTES = 32 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 4 * 1024;
const FILE_FLAGS = constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);

function readEntries(input: unknown): RecentBoard[] {
  if (!Array.isArray(input)) return [];
  const entries: RecentBoard[] = [];
  for (const item of input.slice(0, RECENT_LIMIT)) {
    if (!isJsonObject(item) || typeof item.workspace_root !== "string"
      || typeof item.board_id !== "string" || typeof item.updated_at !== "string") continue;
    const at = Date.parse(item.updated_at);
    if (!Number.isFinite(at) || item.workspace_root.length > 4096) continue;
    try {
      entries.push({
        workspace_root: item.workspace_root,
        board_id: normalizeBoardId(item.board_id),
        updated_at: new Date(at).toISOString(),
      });
    } catch { /* A damaged entry need only be skipped. */ }
  }
  return entries.sort((left, right) => right.updated_at.localeCompare(left.updated_at));
}

export function recentBoards(home?: string): RecentBoard[] {
  try {
    return readEntries(new ConfigFiles("global", undefined, home).read(RECENT_FILE)?.boards);
  } catch {
    return [];
  }
}

export async function rememberBoard(board: { workspaceRoot: string; boardId: string }, home?: string): Promise<void> {
  try {
    await new ConfigFiles("global", undefined, home).update(RECENT_FILE, (value) => {
      const boards = readEntries(value.boards).filter((item) =>
        !sameWorkspace(item.board_id, board.boardId) || !sameWorkspace(item.workspace_root, board.workspaceRoot));
      return { boards: [{
        workspace_root: board.workspaceRoot,
        board_id: board.boardId,
        updated_at: new Date().toISOString(),
      }, ...boards.slice(0, RECENT_LIMIT - 1)] };
    });
  } catch { /* A preference file failure must not undo a committed task or plan. */ }
  await rememberActiveWorkspace(board.workspaceRoot, { home });
}

/** Forget only this workspace/board pair, without selecting another workspace. */
export async function forgetBoard(board: { workspaceRoot: string; boardId: string }, home?: string): Promise<void> {
  try {
    await new ConfigFiles("global", undefined, home).update(RECENT_FILE, (value) => {
      if (!Array.isArray(value.boards)) return value;
      return { ...value, boards: value.boards.filter((item: unknown) =>
        !isJsonObject(item) || typeof item.workspace_root !== "string" || typeof item.board_id !== "string"
        || !sameWorkspace(item.workspace_root, board.workspaceRoot) || !sameWorkspace(item.board_id, board.boardId)) };
    });
  } catch { /* Preference cleanup cannot undo a committed deletion. */ }
}

function missingPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function invalidArgument(message: string, details: Record<string, unknown> = {}): TeamError {
  return new TeamError("TEAM_INVALID_ARGUMENT", message, details);
}

function persistenceFailure(action: string, target: string, cause?: unknown): TeamError {
  const causeCode = (cause as NodeJS.ErrnoException | null)?.code ?? "unknown";
  const code = causeCode === "EACCES" || causeCode === "EPERM"
    ? "TEAM_UNAUTHORIZED"
    : "TEAM_TASK_PERSISTENCE_UNCONFIRMED";
  return new TeamError(code, "could not " + action + " the board archive marker", {
    path: target,
    cause: causeCode,
  });
}

interface DirectoryIdentity {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

interface CheckedDirectory {
  readonly workspace: string;
  readonly path: string;
  readonly canonical: string;
  readonly chain: readonly DirectoryIdentity[];
  invalid?: true;
}

function isAtOrBelow(parent: string, candidate: string): boolean {
  const rel = relative(parent, candidate);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Inspect the named directory chain, not just the final path's referent. */
async function inspectDirectoryChain(workspaceRoot: string, directory: string): Promise<CheckedDirectory | null> {
  const workspace = resolve(workspaceRoot);
  const path = resolve(directory);
  if (!isAtOrBelow(workspace, path)) throw invalidArgument("the board directory must stay inside workspace_root", { path });
  const chain: DirectoryIdentity[] = [];
  let current = workspace;
  let canonical: string;
  const rel = relative(workspace, path);
  try {
    for (const segment of ["", ...(rel === "" ? [] : rel.split(sep))]) {
      current = join(current, segment);
      const stat = await lstat(current, { bigint: true });
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw invalidArgument("board paths must traverse real directories", { path: current });
      }
      if (stat.dev < 0n || stat.ino <= 0n) {
        throw invalidArgument("board directory identity is unavailable", { path: current });
      }
      canonical = await realpath(current);
      if (relative(current, canonical) !== "") {
        throw invalidArgument("board paths must not be redirected", { path: current });
      }
      chain.push({ path: canonical, dev: stat.dev, ino: stat.ino });
    }
  } catch (error) {
    invalidateSummaryDirectory(current);
    if (error instanceof TeamError) throw error;
    if (missingPath(error)) return null;
    throw persistenceFailure("inspect", current, error);
  }
  return { workspace, path, canonical: chain[chain.length - 1]!.path, chain };
}

function matchesDirectoryPrefix(expected: CheckedDirectory, actual: CheckedDirectory): boolean {
  for (const [index, before] of expected.chain.entries()) {
    const after = actual.chain[index];
    if (after === undefined || before.dev !== after.dev || before.ino !== after.ino || relative(before.path, after.path) !== "") {
      invalidateSummaryDirectory(before.path);
      return false;
    }
  }
  return true;
}

async function directoryStillMatches(directory: CheckedDirectory): Promise<boolean> {
  if (directory.invalid) return false;
  const current = await inspectDirectoryChain(directory.workspace, directory.path).catch(() => null);
  if (current === null || !matchesDirectoryPrefix(directory, current)) directory.invalid = true;
  return !directory.invalid;
}

async function requireSameDirectory(directory: CheckedDirectory): Promise<void> {
  if (!await directoryStillMatches(directory)) {
    throw invalidArgument("the board directory changed after validation", { path: directory.path });
  }
}

function assertSameDirectorySync(directory: CheckedDirectory): void {
  for (const before of directory.chain) {
    const current = lstatSync(before.path, { bigint: true });
    if (current.isSymbolicLink() || !current.isDirectory() || current.dev !== before.dev || current.ino !== before.ino
      || relative(before.path, realpathSync(before.path)) !== "") {
      throw invalidArgument("the board directory changed after validation", { path: before.path });
    }
  }
}

/** Reads the archive marker of one board directory; null means no valid marker. */
async function readArchiveMarker(directory: CheckedDirectory, onUncertain?: () => void): Promise<{ archivedAt?: string } | null> {
  const marker = await readCheckedBoardFile(directory, BOARD_ARCHIVE_FILE, MAX_ARCHIVE_BYTES, async (handle, opened) => {
    const buffer = await readSizedBytes(handle, Number(opened.size));
    if (buffer === null) return null;
    const parsed: unknown = JSON.parse(buffer.toString("utf8"));
    if (!isJsonObject(parsed) || parsed.archived !== true) return null;
    const at = typeof parsed.archived_at === "string" ? Date.parse(parsed.archived_at) : Number.NaN;
    return Number.isFinite(at) ? { archivedAt: new Date(at).toISOString() } : {};
  });
  if (marker === null) onUncertain?.();
  return marker ?? null;
}

interface BoardTaskCounts {
  total: number;
  active: number;
  completed: number;
  updatedAt: string;
}

const ACTIVE_MEMBER_STATES = new Set(["thinking", "reading", "coding", "running_cmd", "messaging"]);
const ACTIVITY_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const MAX_ACTIVITY_SUMMARY_BYTES = 256 * 1024;

interface BoardActivitySummary {
  leadConversationId?: string;
  runningMembers: number;
  updatedAt?: string;
}

const MAX_BOARD_SUMMARY_CACHE_ENTRIES = 128; // Per file type.
const JOURNAL_READ_CHUNK_BYTES = 64 * 1024;

function isPrivateBoundedFile(stat: BigIntStats, maxBytes: number): boolean {
  return !stat.isSymbolicLink() && stat.isFile() && stat.nlink === 1n && stat.size <= BigInt(maxBytes);
}

function sameBoardFileVersion(left: BigIntStats, right: BigIntStats): boolean {
  // Compare at the filesystem's available resolution without rounding to JS milliseconds.
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size
    && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs
    && left.mode === right.mode && left.nlink === right.nlink;
}

/** Returns undefined only when the leaf is initially absent in a still-validated directory. */
async function readCheckedBoardFile<T>(
  directory: CheckedDirectory,
  filename: string,
  maxBytes: number,
  read: (handle: FileHandle, opened: BigIntStats) => Promise<T | null>,
): Promise<T | null | undefined> {
  if (!await directoryStillMatches(directory)) return null;
  const result = await readCheckedLeaf(directory, join(directory.canonical, filename), maxBytes, read);
  // Also invalidate sibling summaries if the chain changed on a failed read.
  // Portable Node does not provide directory-relative opens; these are snapshot
  // checks, not a lock against an unobservable swap-and-restore.
  return await directoryStillMatches(directory) ? result : null;
}

async function readCheckedLeaf<T>(
  directory: CheckedDirectory,
  file: string,
  maxBytes: number,
  read: (handle: FileHandle, opened: BigIntStats) => Promise<T | null>,
): Promise<T | null | undefined> {
  let before: BigIntStats;
  try {
    before = await lstat(file, { bigint: true });
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === "ENOENT" ? undefined : null;
  }
  if (!isPrivateBoundedFile(before, maxBytes)) return null;
  try {
    const handle = await open(file, FILE_FLAGS);
    try {
      const opened = await handle.stat({ bigint: true });
      if (!isPrivateBoundedFile(opened, maxBytes) || !sameBoardFileVersion(before, opened)
        || !await directoryStillMatches(directory)) return null;
      const result = await read(handle, opened);
      if (result === null) return null;
      const after = await handle.stat({ bigint: true });
      if (!isPrivateBoundedFile(after, maxBytes) || !sameBoardFileVersion(opened, after)) return null;
      // A renamed-away descriptor can still have nlink === 1. Recheck the name too.
      const named = await lstat(file, { bigint: true });
      if (!isPrivateBoundedFile(named, maxBytes) || !sameBoardFileVersion(opened, named)) return null;
      return result;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

interface SummaryEntry<T> {
  readonly directory: CheckedDirectory;
  readonly version: BigIntStats;
  readonly digest: string;
  readonly value: T;
}

interface SummaryRead<T> {
  readonly value: T;
  readonly digest?: string;
  readonly hit?: true;
}

class BoardSummaryCache<T extends object> {
  private readonly entries = new Map<string, SummaryEntry<T>>();
  private hits = 0;

  constructor(private readonly filename: string, private readonly maxBytes: number) {}

  stats() {
    return { entries: this.entries.size, hits: this.hits };
  }

  clear(): void {
    this.entries.clear();
    this.hits = 0;
  }

  invalidate(directory: string): void {
    for (const [key, entry] of this.entries) {
      if (isAtOrBelow(directory, entry.directory.canonical)) this.entries.delete(key);
    }
  }

  async read(
    directory: CheckedDirectory,
    boardId: string,
    read: (handle: FileHandle, opened: BigIntStats, candidate: SummaryEntry<T> | undefined) => Promise<SummaryRead<T> | null>,
    useCache = true,
  ): Promise<T | null> {
    const key = `${directory.canonical}\0${boardId}`;
    const result = await readCheckedBoardFile(directory, this.filename, this.maxBytes, async (handle, opened) => {
      const entry = this.entries.get(key);
      const matches = entry !== undefined && matchesDirectoryPrefix(entry.directory, directory)
        && sameBoardFileVersion(entry.version, opened);
      if (!matches) this.entries.delete(key);
      const candidate = useCache && matches ? entry : undefined;
      const summary = await read(handle, opened, candidate);
      return summary === null ? null : { ...summary, version: opened };
    });
    if (!result || directory.invalid) {
      this.entries.delete(key);
      return null;
    }
    if (useCache) {
      this.entries.delete(key);
      if (result.digest !== undefined) {
        this.entries.set(key, { directory, version: result.version, digest: result.digest, value: result.value });
        if (this.entries.size > MAX_BOARD_SUMMARY_CACHE_ENTRIES) this.entries.delete(this.entries.keys().next().value!);
      }
      if (result.hit) this.hits += 1;
    }
    return { ...result.value }; // Both summary types contain only primitive fields.
  }
}

const taskSummaryCache = new BoardSummaryCache<BoardTaskCounts>(TASK_JOURNAL_FILE_NAME, MAX_JOURNAL_BYTES);
const activitySummaryCache = new BoardSummaryCache<BoardActivitySummary>(ACTIVITY_FILE_NAME, MAX_ACTIVITY_SUMMARY_BYTES);

function invalidateSummaryDirectory(directory: string): void {
  taskSummaryCache.invalidate(directory);
  activitySummaryCache.invalidate(directory);
}

/** Summary-cache counters only; no paths, file metadata or contents. */
export function boardSummaryCacheStats() {
  return { limit: MAX_BOARD_SUMMARY_CACHE_ENTRIES, journal: taskSummaryCache.stats(), activity: activitySummaryCache.stats() };
}

/** @internal Resets the process-local summary caches and counters for tests. */
export function resetBoardSummaryCachesForTest(): void {
  taskSummaryCache.clear();
  activitySummaryCache.clear();
}

async function readSizedBytes(handle: FileHandle, size: number): Promise<Buffer | null> {
  // Read one extra byte to detect growth, without exceeding the cap by more than one byte.
  const buffer = Buffer.alloc(size + 1);
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return offset === size ? buffer.subarray(0, size) : null;
}

/** Returns undefined only for an initially absent file, and null for an unsafe or failed read. */
async function readBoundedActivityFile(directory: CheckedDirectory, maxBytes: number): Promise<{ text: string; mtime: Date } | null | undefined> {
  return readCheckedBoardFile(directory, ACTIVITY_FILE_NAME, maxBytes, async (handle, opened) => {
    const bytes = await readSizedBytes(handle, Number(opened.size));
    return bytes === null ? null : { text: bytes.toString("utf8"), mtime: opened.mtime };
  });
}

/**
 * Metadata is a candidate filter, not a content version: even nanosecond-shaped
 * NTFS/POSIX stats can alias (coarse clocks, deferred update, restored mtime).
 * Hash the checked descriptor on hits too. This avoids replay/parse and retains
 * only a digest and summary per file, not the journal bytes. The checks do not
 * lock out concurrent writers; a result represents the bytes observed during
 * this read and cannot promise the path stays unchanged after validation.
 */
async function readBoardActivitySummary(directory: CheckedDirectory, boardId: string): Promise<BoardActivitySummary> {
  return (await activitySummaryCache.read(directory, boardId, async (handle, opened, candidate) => {
    const bytes = await readSizedBytes(handle, Number(opened.size));
    if (bytes === null) return null;
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (digest === candidate?.digest) return { value: candidate.value, digest, hit: true };
    const value = parseBoardActivitySummary(bytes.toString("utf8"), opened.mtime);
    return value === null ? null : { value, digest };
  })) ?? { runningMembers: 0 };
}

function parseBoardActivitySummary(text: string, mtime: Date): BoardActivitySummary | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isJsonObject(parsed)) return null;
    const leadConversationId = typeof parsed.lead_conversation_id === "string"
      && ACTIVITY_UUID_PATTERN.test(parsed.lead_conversation_id)
      ? parsed.lead_conversation_id.toLowerCase()
      : undefined;
    let runningMembers = 0;
    let latestMs = typeof parsed.updated_at === "string" ? Date.parse(parsed.updated_at) : Number.NaN;
    const considerTimestamp = (raw: unknown): void => {
      if (typeof raw !== "string") return;
      const ms = Date.parse(raw);
      if (Number.isFinite(ms) && (!Number.isFinite(latestMs) || ms > latestMs)) latestMs = ms;
    };
    if (Array.isArray(parsed.members)) {
      for (const item of parsed.members) {
        if (!isJsonObject(item)) continue;
        if (typeof item.state === "string" && ACTIVE_MEMBER_STATES.has(item.state)) {
          runningMembers += 1;
        }
        considerTimestamp(item.updated_at);
        considerTimestamp(item.state_at);
      }
    }
    if (Array.isArray(parsed.messages)) {
      for (const item of parsed.messages) {
        if (!isJsonObject(item)) continue;
        considerTimestamp(item.at);
      }
    }
    const updatedAt = Number.isFinite(latestMs)
      ? new Date(latestMs).toISOString()
      : mtime.toISOString();
    return {
      ...(leadConversationId === undefined ? {} : { leadConversationId }),
      runningMembers,
      updatedAt,
    };
  } catch {
    return null;
  }
}

async function readJournalChunks(
  handle: FileHandle, size: number, consume: (bytes: Buffer) => void, signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (size === 0) return;
  const buffer = Buffer.allocUnsafe(Math.min(JOURNAL_READ_CHUNK_BYTES, size));
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
    signal?.throwIfAborted();
    if (bytesRead === 0) throw new Error("Board journal was truncated during read");
    consume(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
}

/** Replays one board journal and counts its non-deleted tasks. Cleanup always replays. */
async function readBoardTaskCounts(
  directory: CheckedDirectory, boardId: string, useCache = true, signal?: AbortSignal,
): Promise<BoardTaskCounts | null> {
  if (signal?.aborted) return null;
  return taskSummaryCache.read(directory, boardId, async (handle, opened, candidate) => {
    const size = Number(opened.size);
    let checkedDigest: string | undefined;
    if (candidate !== undefined) {
      const hash = createHash("sha256");
      await readJournalChunks(handle, size, (chunk) => { hash.update(chunk); }, signal);
      checkedDigest = hash.digest("hex");
      if (checkedDigest === candidate.digest) return { value: candidate.value, digest: checkedDigest, hit: true };
    }

    const projection = new TaskProjection(boardId);
    const decoder = new StringDecoder("utf8");
    const hash = useCache && size > 0 ? createHash("sha256") : undefined;
    let pending = "";
    await readJournalChunks(handle, size, (chunk) => {
      hash?.update(chunk);
      const lines = decoder.write(chunk).split("\n");
      if (lines.length === 1) {
        pending += lines[0]!;
        return;
      }
      projection.applyLine(pending + lines[0]!);
      for (let i = 1; i < lines.length - 1; i += 1) projection.applyLine(lines[i]!);
      pending = lines[lines.length - 1]!;
    }, signal);
    if (decoder.end() !== "" || pending !== "") return null;
    const digest = hash?.digest("hex");
    if (checkedDigest !== undefined && checkedDigest !== digest) return null;

    let total = 0;
    let active = 0;
    let completed = 0;
    for (const task of projection.tasks.values()) {
      if (task.status === "deleted") continue;
      total += 1;
      if (task.status === "in_progress") active += 1;
      if (isTaskAccepted(task)) completed += 1;
    }
    return { value: { total, active, completed, updatedAt: opened.mtime.toISOString() }, digest };
  }, useCache);
}

async function summarizeBoard(
  workspaceRoot: string,
  directory: CheckedDirectory,
  boardId: string,
  includeArchived: boolean,
  signal: AbortSignal,
): Promise<AvailableBoard | null> {
  try {
    // Hidden archived boards don't need their journal replayed or activity read.
    if (!includeArchived && (await readArchiveMarker(directory)) !== null) return null;
    if (signal.aborted) return null;
    const [counts, activitySummary, marker] = await Promise.all([
      readBoardTaskCounts(directory, boardId, true, signal),
      readBoardActivitySummary(directory, boardId),
      includeArchived ? readArchiveMarker(directory) : null,
    ]);
    if (signal.aborted || counts === null || !await directoryStillMatches(directory)) return null;
    const updatedAt = activitySummary.updatedAt && activitySummary.updatedAt > counts.updatedAt
      ? activitySummary.updatedAt
      : counts.updatedAt;
    const board: AvailableBoard = {
      workspace_root: workspaceRoot,
      board_id: boardId,
      task_count: counts.total,
      updated_at: updatedAt,
      ...(counts.active > 0 ? { active_task_count: counts.active } : {}),
      ...(activitySummary.runningMembers > 0 ? { running_member_count: activitySummary.runningMembers } : {}),
      ...(activitySummary.leadConversationId === undefined ? {} : { lead_conversation_id: activitySummary.leadConversationId }),
    };
    if (marker !== null) {
      board.archived = true;
      if (marker.archivedAt !== undefined) board.archived_at = marker.archivedAt;
    }
    return board;
  } catch {
    return null;
  }
}

async function openCheckedState(state: CheckedDirectory): Promise<Awaited<ReturnType<typeof opendir>> | null> {
  let directory: Awaited<ReturnType<typeof opendir>>;
  try {
    directory = await opendir(state.canonical);
  } catch {
    invalidateSummaryDirectory(state.path);
    return null;
  }
  if (await directoryStillMatches(state)) return directory;
  await directory.close().catch(() => undefined);
  return null;
}

export async function scanWorkspaceBoards(
  workspaceRoot: string,
  stateDir: string,
  signal: AbortSignal,
  options: ScanWorkspaceBoardsOptions = {},
): Promise<AvailableBoard[]> {
  if (options === null || typeof options !== "object") {
    throw invalidArgument("options must be an object", { field: "options" });
  }
  const includeArchived = options.includeArchived === true;
  if (signal.aborted) return [];
  const state = await inspectBoardState(workspaceRoot, stateDir).catch(() => null);
  if (state === null || signal.aborted) return [];
  const directory = await openCheckedState(state);
  if (directory === null) return [];
  const boards: AvailableBoard[] = [];
  const pending: Promise<AvailableBoard | null>[] = [];
  const collectBatch = async (): Promise<void> => {
    // Consume in enumeration order, not completion order, to preserve which
    // entries count toward the limit and the stable tie order of the final sort.
    for (const board of await Promise.all(pending.splice(0))) {
      if (board !== null) boards.push(board);
    }
  };
  const inspect = async (boardId: string): Promise<AvailableBoard | null> => {
    const checked = await inspectBoardInState(state, boardId).catch(() => null);
    if (checked === null || state.invalid || signal.aborted) return null;
    return summarizeBoard(workspaceRoot, checked, boardId, includeArchived, signal);
  };
  try {
    for await (const entry of directory) {
      if (signal.aborted || state.invalid || boards.length >= MAX_BOARD_OPTIONS) break;
      if (!entry.isDirectory()) {
        invalidateSummaryDirectory(join(state.path, entry.name));
        continue;
      }
      let boardId: string;
      try {
        boardId = normalizeBoardId(entry.name);
      } catch (error) {
        if (!(error instanceof TeamError)) throw error;
        continue;
      }
      pending.push(inspect(boardId));
      if (pending.length >= Math.min(BOARD_SCAN_CONCURRENCY, MAX_BOARD_OPTIONS - boards.length)) await collectBatch();
    }
  } catch { /* Return the valid boards discovered before a directory error. */ }
  if (pending.length > 0) await collectBatch();
  if (!await directoryStillMatches(state)) return [];
  return boards.sort((left, right) => right.updated_at.localeCompare(left.updated_at) || left.board_id.localeCompare(right.board_id));
}

async function inspectBoardState(workspaceRoot: string, stateDir: string): Promise<CheckedDirectory | null> {
  // Keep the same lexical containment/default as resolveStateDir, but inspect
  // asynchronously here so a rejected component can invalidate its cache subtree.
  const value = stateDir === undefined ? DEFAULT_STATE_DIR : stateDir;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalidArgument("state_dir must be a non-empty string", { field: "state_dir" });
  }
  const state = resolve(workspaceRoot, value);
  if (relative(workspaceRoot, state) === "" || !isAtOrBelow(workspaceRoot, state)) {
    throw invalidArgument("state_dir must stay inside workspace_root", { field: "state_dir" });
  }
  return inspectDirectoryChain(workspaceRoot, state);
}

async function inspectBoardInState(state: CheckedDirectory, boardId: string): Promise<CheckedDirectory | null> {
  if (state.invalid) return null;
  try {
    const board = await inspectDirectoryChain(state.workspace, join(state.path, boardId));
    if (board === null) {
      await directoryStillMatches(state);
      return null;
    }
    if (!matchesDirectoryPrefix(state, board)) {
      state.invalid = true;
      return null;
    }
    return board;
  } catch (error) {
    await directoryStillMatches(state);
    throw error;
  }
}

/** Resolves an existing board without traversing a redirected directory. */
async function resolveBoardDirectory(
  workspaceRoot: string,
  stateDir: string,
  boardId: string,
): Promise<CheckedDirectory | null> {
  const board = normalizeBoardId(boardId);
  const state = await inspectBoardState(workspaceRoot, stateDir);
  return state === null ? null : inspectBoardInState(state, board);
}

/** Reports whether one board has a valid archive marker; never throws. */
export async function isBoardArchived(
  workspaceRoot: string,
  stateDir: string,
  boardId: string,
  onUncertain?: () => void,
): Promise<BoardArchiveState> {
  const directory = await resolveBoardDirectory(workspaceRoot, stateDir, boardId);
  if (directory === null) { onUncertain?.(); return { archived: false }; }
  const marker = await readArchiveMarker(directory, onUncertain);
  if (marker === null) return { archived: false };
  return marker.archivedAt === undefined
    ? { archived: true }
    : { archived: true, archivedAt: marker.archivedAt };
}

type ArchiveMarkerCommit = "committed" | "committed-unverified";

function reportArchiveDiagnostic(message: string): void {
  // Diagnostics are best-effort and must not change an archive receipt.
  try { process.stderr.write(`${message}\n`); } catch { /* Do not write to protocol stdout. */ }
}

async function writeArchiveMarker(
  directory: CheckedDirectory, archivedAt: string, assertCanCommit?: () => void,
): Promise<ArchiveMarkerCommit> {
  const target = join(directory.canonical, BOARD_ARCHIVE_FILE);
  await requireSameDirectory(directory);
  let existing: Stats | null;
  try {
    existing = await lstat(target);
  } catch (error) {
    if (!missingPath(error)) throw persistenceFailure("inspect", target, error);
    existing = null;
  }
  // Never write through a link or over an unexpected object.
  if (existing !== null && (existing.isSymbolicLink() || !existing.isFile() || existing.nlink > 1)) {
    throw invalidArgument("the board archive marker is not a private regular file", { path: target });
  }
  const body = `${JSON.stringify({ archived: true, archived_at: archivedAt }, null, 2)}\n`;
  const temporary = `${target}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  let handle: FileHandle | null = null;
  let created = false;
  try {
    await requireSameDirectory(directory);
    assertCanCommit?.();
    handle = await open(temporary, "wx", 0o600);
    created = true;
    await requireSameDirectory(directory);
    await handle.writeFile(body);
    await handle.sync();
    await handle.close();
    handle = null;
    await requireSameDirectory(directory);
    assertCanCommit?.();
    await rename(temporary, target);
  } catch (error) {
    if (handle !== null) await handle.close().catch(() => undefined);
    // Do not attempt cleanup via a path whose parent has changed.
    if (created && await directoryStillMatches(directory)) await unlink(temporary).catch(() => undefined);
    if (error instanceof TeamError) throw error;
    throw persistenceFailure("replace", target, error);
  }

  // Rename is the commit point. Recheck for directory/cache invalidation,
  // but a failed check cannot turn a committed write into a pre-commit error.
  return await directoryStillMatches(directory).catch(() => false) ? "committed" : "committed-unverified";
}

function reportArchiveMarkerCommit(boardId: string, commit: ArchiveMarkerCommit): void {
  if (commit === "committed-unverified") {
    reportArchiveDiagnostic(`Could not verify the board directory for ${boardId} after its archive marker was committed.`);
  }
}

async function removeArchiveMarker(directory: CheckedDirectory): Promise<void> {
  const target = join(directory.canonical, BOARD_ARCHIVE_FILE);
  await requireSameDirectory(directory);
  let existing: Stats;
  try {
    existing = await lstat(target);
  } catch (error) {
    if (missingPath(error)) {
      await requireSameDirectory(directory);
      return;
    }
    throw persistenceFailure("inspect", target, error);
  }
  if (existing.isSymbolicLink() || !existing.isFile()) {
    throw invalidArgument("the board archive marker is not a regular file", { path: target });
  }
  await requireSameDirectory(directory);
  try {
    await unlink(target);
  } catch (error) {
    if (!missingPath(error)) throw persistenceFailure("remove", target, error);
  }
  await requireSameDirectory(directory);
}

/**
 * Marks one board archived or active. An archived board keeps its journal and
 * activity intact; only a small private `archive.json` marker is written, so the
 * decision is reversible and never destroys task history. An archive receipt
 * confirms the rename, even if the directory cannot be rechecked afterwards.
 */
export async function archiveBoard(
  workspaceRoot: string,
  stateDir: string,
  boardId: string,
  archived: boolean,
): Promise<BoardArchiveReceipt> {
  if (typeof archived !== "boolean") {
    throw invalidArgument("archived must be a boolean", { field: "archived" });
  }
  const board = normalizeBoardId(boardId);
  const directory = await resolveBoardDirectory(workspaceRoot, stateDir, board);
  if (directory === null) {
    throw invalidArgument("the board directory does not exist", { board_id: board });
  }
  if (!archived) {
    await removeArchiveMarker(directory);
    return { board_id: board, archived: false };
  }
  const archivedAt = new Date().toISOString();
  reportArchiveMarkerCommit(board, await writeArchiveMarker(directory, archivedAt));
  return { board_id: board, archived: true, archived_at: archivedAt };
}

/**
 * Best-effort unarchive when new team work starts on a previously archived board.
 * Never throws so a marker failure cannot block a committed task, plan or spawn.
 */
export async function unarchiveBoardIfArchived(
  board: { workspaceRoot: string; stateDir: string; boardId: string },
): Promise<void> {
  try {
    const state = await isBoardArchived(board.workspaceRoot, board.stateDir, board.boardId);
    if (state.archived) {
      await archiveBoard(board.workspaceRoot, board.stateDir, board.boardId, false);
    }
  } catch { /* Best-effort; never undo committed work. */ }
}

// Match the persisted member ID and timestamp bounds in activity.ts without normalizing them.
const ACTIVITY_MEMBER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

function isActivityTimestamp(value: unknown): boolean {
  return typeof value === "string" && value.length <= 64 && Number.isFinite(Date.parse(value));
}

function isPersistedActivityMember(member: unknown): member is Pick<ActivityMember, "member_id" | "kind" | "state" | "state_at" | "updated_at"> {
  return isJsonObject(member)
    && typeof member.member_id === "string" && ACTIVITY_MEMBER_ID_PATTERN.test(member.member_id)
    && typeof member.label === "string" && member.label.length > 0 && member.label.length <= 128
    && (member.kind === "lead" || member.kind === "native" || member.kind === "external")
    && (member.role === "lead" || member.role === "worker" || member.role === "reviewer")
    && isActivityState(member.state) && isActivityTimestamp(member.state_at)
    && isActivityTimestamp(member.updated_at) && Array.isArray(member.logs);
}

/** Checks persisted members, not their refreshed or truncated display projection. */
function activityBlocksCleanup(text: string, boardId: string, strict = false): boolean {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return true;
  }
  if (!isJsonObject(document) || ((strict || Object.hasOwn(document, "board_id")) && document.board_id !== boardId)) return true;
  if (!Object.hasOwn(document, "members")) return strict;
  if (!Array.isArray(document.members)) return true;
  for (const member of document.members) {
    if (!isPersistedActivityMember(member)) return true;
    // A genuine idle or blocked member has not exited; only terminal states allow cleanup.
    if (member.state !== "completed" && member.state !== "error") return true;
  }
  return false;
}

/** Protects blocked lead/native members and recent work without a verified dead execution. */
function activityBlocksDeletion(text: string, boardId: string, deadExternalIds: ReadonlySet<string>): boolean {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return true;
  }
  if (!isJsonObject(document) || document.board_id !== boardId
    || !Object.hasOwn(document, "members") || !Array.isArray(document.members)) return true;
  const now = Date.now();
  for (const member of document.members) {
    if (!isPersistedActivityMember(member)) return true;
    // A lead or native member can wait indefinitely for user approval; blocked does not expire.
    if (member.state === "blocked" && member.kind !== "external") return true;
    if (member.state !== "blocked" && !ACTIVE_ACTIVITY_STATES.includes(member.state)) continue;
    const age = now - Math.max(Date.parse(member.updated_at), Date.parse(member.state_at));
    if (age > ACTIVITY_STALE_MS || (member.kind === "external" && deadExternalIds.has(member.member_id))) continue;
    // Future timestamps are not stale: clock skew alone cannot prove inactivity.
    return true;
  }
  return false;
}

interface PeerRuntimeCleanupOptions {
  workspaceRoot: string;
  stateDir: string;
  boardId: string;
  home?: string;
  signal: AbortSignal;
  strict?: boolean;
}

/** Protects a finished board unless its activity and peer runtimes allow cleanup. */
export async function shouldSkipBoardCleanup(options: PeerRuntimeCleanupOptions & { boardDir: string }): Promise<boolean> {
  const { workspaceRoot, stateDir, boardId, boardDir, strict = false } = options;
  // Keep the directory checks independent of the leaf-file safety checks.
  const directory = await resolveBoardDirectory(workspaceRoot, stateDir, boardId).catch(() => null);
  if (directory === null || relative(directory.canonical, boardDir) !== "") return true;
  const activity = await readBoundedActivityFile(directory, MAX_ACTIVITY_BYTES);
  if (activity === null || (activity !== undefined && activityBlocksCleanup(activity.text, boardId, strict))) return true;

  return peerRuntimeBlocksCleanup(directory, options);
}

async function peerRuntimeBlocksCleanup(directory: CheckedDirectory, options: PeerRuntimeCleanupOptions): Promise<boolean> {
  const { workspaceRoot, stateDir, boardId, home, signal, strict = false } = options;
  const live = await probeRuntimeCapabilities({
    workspaceRoot, boardId, stateDir, signal, ...(home === undefined ? {} : { home }),
  });
  if (!await directoryStillMatches(directory) || live.reason === "ambiguous" || live.reason === "capability_mismatch") return true;
  // An in-scope live descriptor that couldn't report capabilities isn't proof
  // of inactivity. Ignore out-of-scope peers and allow the normal no-peer case.
  if (live.candidates?.some(candidate => candidate.capabilitySupported === false
    && (candidate.workspaceRoot === undefined || sameWorkspace(resolve(candidate.workspaceRoot), resolve(workspaceRoot)))
    && (candidate.stateDir === undefined
      || sameStateDir(candidate.workspaceRoot ?? workspaceRoot, candidate.stateDir, workspaceRoot, stateDir)))) return true;
  if (strict && live.reason === "capability_unsupported" && !live.candidates?.length) return true;
  return live.board?.members.some(member => strict ? member.status !== "killed"
    : member.status === "running" || member.status === "idle" || member.status === "blocked") === true;
}

const RESERVED_STATE_ENTRIES = new Set(["artifacts", "avatars", "config.json", "native-bindings.json", "verify-leases"]);

function deletionConflict(boardId: string, reason: string): TeamError {
  return new TeamError("TEAM_CONFLICT", `Cannot delete this board: ${reason}.`, { board_id: boardId });
}

function statIfPresent(path: string): BigIntStats | undefined {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw error;
    return undefined;
  }
}

function assertNoDeletionLocks(state: CheckedDirectory, board: CheckedDirectory, boardId: string): void {
  for (const filename of [TASK_JOURNAL_FILE_NAME, "tasks.jsonl"]) {
    if (statIfPresent(join(board.canonical, `${filename}.lock`)) !== undefined) {
      throw deletionConflict(boardId, "the task journal is locked");
    }
  }
  let current = state.canonical;
  for (const name of ["verify-leases", boardId]) {
    current = join(current, name);
    const directory = statIfPresent(current);
    if (directory === undefined) return;
    if (directory.isSymbolicLink() || !directory.isDirectory() || relative(current, realpathSync(current)) !== "") {
      throw deletionConflict(boardId, "the verification lease directory is unsafe");
    }
  }
  // Do not guess staleness from mtime. Both legacy files and proper-lockfile
  // directories can represent a live command. The verify owner can reap them.
  if (readdirSync(current).some(name => /\.lock(?:\.reap-\d+)?$/iu.test(name))) {
    throw deletionConflict(boardId, "a verification lease may still be held");
  }
}

function assertUnchangedFile(path: string, before: BigIntStats | undefined, boardId: string): void {
  const current = statIfPresent(path);
  if (before === undefined ? current !== undefined : current === undefined || !sameBoardFileVersion(before, current)) {
    throw deletionConflict(boardId, "on-disk deletion evidence changed during inspection");
  }
}

/** The scan distinguishes absent first-run state from an unreadable or invalid snapshot. */
async function executionDeletionEvidence(board: CheckedDirectory, boardId: string, state: CheckedDirectory): Promise<{
  check: () => void;
  deadExternalIds: Set<string>;
}> {
  const deadExternalIds = new Set<string>();
  const path = executionDirectory(board.canonical);
  const directory = await inspectDirectoryChain(board.workspace, path);
  if (directory === null) return { check: () => assertUnchangedFile(path, undefined, boardId), deadExternalIds };
  if (!matchesDirectoryPrefix(board, directory)) throw deletionConflict(boardId, "the execution directory changed");
  const before = statIfPresent(path);
  if (before === undefined) throw deletionConflict(boardId, "the execution directory changed");
  const files = new Map<string, BigIntStats>();
  for (const name of readdirSync(path)) {
    if (/\.lock$/iu.test(name)) throw deletionConflict(boardId, "an execution snapshot is locked");
    if (!/\.json$/iu.test(name)) continue;
    const file = join(path, name);
    const stat = statIfPresent(file);
    if (!/^[0-9a-f]{32}\.json$/u.test(name) || stat === undefined || !isPrivateBoundedFile(stat, 64 * 1024)) {
      throw deletionConflict(boardId, "an execution snapshot is unsafe");
    }
    files.set(file, stat);
  }
  // The scan also verifies that each snapshot matches its member's hashed filename.
  const scan = await scanExecutionSnapshots(path);
  if (scan.degraded || scan.snapshots.length !== files.size) {
    throw deletionConflict(boardId, "execution snapshots could not be verified");
  }
  for (const snapshot of scan.snapshots) {
    if (snapshot.board_id !== boardId || !sameWorkspace(snapshot.workspace_root, board.workspace)
      || !sameWorkspace(snapshot.state_root, state.canonical) || !Number.isFinite(Date.parse(snapshot.started_at))
      || !Number.isFinite(Date.parse(snapshot.heartbeat_at)) || classifyExecution(snapshot) !== "dead") {
      throw deletionConflict(boardId, "execution evidence is active or uncertain");
    }
    deadExternalIds.add(snapshot.member_id);
  }
  return {
    check: () => {
      assertSameDirectorySync(directory);
      assertUnchangedFile(path, before, boardId);
      for (const [file, stat] of files) assertUnchangedFile(file, stat, boardId);
    },
    deadExternalIds,
  };
}

async function diskDeletionEvidence(state: CheckedDirectory, board: CheckedDirectory, id: string, signal: AbortSignal): Promise<() => void> {
  const journalPath = join(board.canonical, TASK_JOURNAL_FILE_NAME);
  const markerPath = join(board.canonical, BOARD_ARCHIVE_FILE);
  const activityPath = join(board.canonical, ACTIVITY_FILE_NAME);
  const journal = statIfPresent(journalPath);
  const marker = statIfPresent(markerPath);
  const activityVersion = statIfPresent(activityPath);
  if (await readArchiveMarker(board) === null) throw deletionConflict(id, "a valid archive marker is required");
  if (journal === undefined || await readBoardTaskCounts(board, id, false, signal) === null) {
    throw deletionConflict(id, "the board journal could not be verified");
  }
  const { check: checkExecutions, deadExternalIds } = await executionDeletionEvidence(board, id, state);
  const activity = await readBoundedActivityFile(board, MAX_ACTIVITY_BYTES);
  if (activity === null || (activity !== undefined && activityBlocksDeletion(activity.text, id, deadExternalIds))) {
    throw deletionConflict(id, "member activity is active or could not be verified");
  }
  return () => {
    assertSameDirectorySync(state);
    assertSameDirectorySync(board);
    assertUnchangedFile(journalPath, journal, id);
    assertUnchangedFile(markerPath, marker, id);
    assertUnchangedFile(activityPath, activityVersion, id);
    checkExecutions();
    assertNoDeletionLocks(state, board, id);
  };
}

function quarantineChanged(path: string): TeamError {
  return new TeamError("TEAM_TASK_PERSISTENCE_UNCONFIRMED",
    "Could not verify the deletion quarantine. No further removal was attempted.", { path });
}

function assertQuarantineDirectorySync(expected: DirectoryIdentity, current: BigIntStats | undefined): void {
  if (current === undefined || current.isSymbolicLink() || !current.isDirectory()
    || current.dev < 0n || current.ino <= 0n || current.dev !== expected.dev || current.ino !== expected.ino
    || relative(expected.path, realpathSync(expected.path)) !== "") {
    throw quarantineChanged(expected.path);
  }
}

function assertQuarantineChainSync(chain: readonly DirectoryIdentity[]): void {
  for (const directory of chain) assertQuarantineDirectorySync(directory, statIfPresent(directory.path));
}

function removeVerifiedDirectorySync(
  parentChain: readonly DirectoryIdentity[],
  targetIdentity: DirectoryIdentity,
  observed: Map<string, DirectoryIdentity | null>,
): void {
  const targetPath = targetIdentity.path;
  const chain = [...parentChain, targetIdentity];
  assertQuarantineChainSync(chain);
  for (const name of readdirSync(targetPath)) {
    const childPath = join(targetPath, name);
    assertQuarantineChainSync(chain);
    const child = lstatSync(childPath, { bigint: true });
    // Keep directory pins (and record completed removals) across retry delays.
    const previous = observed.get(childPath);
    if (previous === null) throw quarantineChanged(childPath);
    if (previous !== undefined || (!child.isSymbolicLink() && child.isDirectory())) {
      // realpath doesn't expose POSIX mount points; also refuse device crossings.
      if (child.dev !== targetIdentity.dev) throw quarantineChanged(childPath);
      const identity = previous ?? { path: childPath, dev: child.dev, ino: child.ino };
      assertQuarantineDirectorySync(identity, child);
      observed.set(childPath, identity);
      removeVerifiedDirectorySync(chain, identity, observed);
      observed.set(childPath, null);
      continue;
    }
    assertQuarantineChainSync(chain);
    try {
      unlinkSync(childPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (process.platform !== "win32" || !child.isSymbolicLink() || (code !== "EPERM" && code !== "EISDIR")) throw error;
      // Windows may require rmdir for a junction; remove only the link itself.
      assertQuarantineChainSync(chain);
      const link = lstatSync(childPath, { bigint: true });
      if (!link.isSymbolicLink() || link.dev !== child.dev || link.ino !== child.ino) throw quarantineChanged(childPath);
      try {
        rmdirSync(childPath);
      } catch (fallbackError) {
        // lstat does not distinguish file links from directory links. Keep
        // the original (possibly transient) unlink error for a file link.
        if ((fallbackError as NodeJS.ErrnoException | null)?.code === "ENOTDIR") throw error;
        throw fallbackError;
      }
    }
  }
  assertQuarantineChainSync(chain);
  rmdirSync(targetPath);
}

/** Irreversible removal, only for a validated, archived board with no live evidence. */
export async function deleteArchivedBoard(options: {
  workspaceRoot: string;
  stateDir: string;
  boardId: string;
  signal: AbortSignal;
  protectedBoardIds?: ReadonlySet<string>;
  home?: string;
  beforeRemove?: () => void | Promise<void>;
}): Promise<{ board_id: string; deleted: true }> {
  const { workspaceRoot, stateDir, signal, home, beforeRemove } = options;
  const id = normalizeBoardId(options.boardId);
  if (RESERVED_STATE_ENTRIES.has(id.toLowerCase())) throw invalidArgument("the target is not a board", { board_id: id });
  signal.throwIfAborted();
  const state = await inspectBoardState(workspaceRoot, stateDir);
  const board = state === null ? null : await inspectBoardInState(state, id);
  if (state === null || board === null) throw invalidArgument("the board directory does not exist", { board_id: id });
  if ([...options.protectedBoardIds ?? []].some(protectedId => protectedId.toLowerCase() === id.toLowerCase())) {
    throw deletionConflict(id, "an external member or a workspace lease is still active");
  }
  const checkDisk = await diskDeletionEvidence(state, board, id, signal);
  checkDisk();
  if (await peerRuntimeBlocksCleanup(board, { workspaceRoot, stateDir, boardId: id, signal, home, strict: true })) {
    throw deletionConflict(id, "member inactivity could not be verified");
  }
  checkDisk();
  signal.throwIfAborted();
  await beforeRemove?.();
  const quarantine = join(state.canonical, `.deleting-${randomBytes(12).toString("hex")}`);
  const staged = join(quarantine, id);
  const quarantineChain = [...state.chain];
  // Check named identities and both lock families in the same turn as rename.
  signal.throwIfAborted();
  checkDisk();
  try {
    assertSameDirectorySync(state);
    mkdirSync(quarantine, { mode: 0o700 });
    const stat = lstatSync(quarantine, { bigint: true });
    const identity = { path: quarantine, dev: stat.dev, ino: stat.ino };
    assertQuarantineDirectorySync(identity, stat);
    quarantineChain.push(identity);
    try {
      assertSameDirectorySync(board);
      renameSync(board.canonical, staged);
    } catch (error) {
      assertQuarantineChainSync(quarantineChain);
      rmdirSync(quarantine); // Only the verified, empty parent can be rolled back.
      throw error;
    }
  } catch (error) {
    if (error instanceof TeamError) throw error;
    throw new TeamError("TEAM_TASK_PERSISTENCE_UNCONFIRMED", "Could not move the board into deletion quarantine.", { board_id: id });
  }
  invalidateSummaryDirectory(board.canonical);
  const stagedIdentity: DirectoryIdentity = { ...board.chain.at(-1)!, path: staged };
  const observed = new Map<string, DirectoryIdentity | null>();
  let stagedRemoved = false;
  // Node has no portable openat/unlinkat(dirfd); same-privilege tampering is
  // outside the OS boundary (SEC-002B). Exclusive 0700 quarantine (inherited
  // ACLs on Windows) plus synchronous identity/realpath checks remove the async
  // window and avoid blind recursive deletion of replaced or redirected paths.
  for (let attempt = 0; ; attempt++) {
    try {
      assertQuarantineChainSync(quarantineChain);
      const stagedStat = statIfPresent(staged);
      if (!stagedRemoved) {
        assertQuarantineDirectorySync(stagedIdentity, stagedStat);
        removeVerifiedDirectorySync(quarantineChain, stagedIdentity, observed);
        stagedRemoved = true;
      } else if (stagedStat !== undefined) {
        throw quarantineChanged(staged);
      }
      assertQuarantineChainSync(quarantineChain);
      rmdirSync(quarantine);
      break;
    } catch (error) {
      if (error instanceof TeamError) throw error;
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (process.platform !== "win32" || attempt >= 3 || (code !== "EBUSY" && code !== "EPERM" && code !== "ENOTEMPTY")) {
        throw new TeamError("TEAM_TASK_PERSISTENCE_UNCONFIRMED", "Could not finish removing the quarantined board.", { board_id: id });
      }
      await delay(50 * (attempt + 1));
    }
  }
  await forgetBoard({ workspaceRoot, boardId: id }, home);
  return { board_id: id, deleted: true };
}

type LockFsCallback<T = void> = (error: NodeJS.ErrnoException | null, value?: T) => void;

function lockFsCall<T>(operation: () => T, callback: LockFsCallback<T>): void {
  queueMicrotask(() => {
    let result: T;
    try {
      result = operation();
    } catch (error) {
      // AbortSignal reasons can be null or another non-Error value; never
      // let a thrown value look like a successful filesystem callback.
      callback(error instanceof Error ? error : new Error("journal lock filesystem operation failed"));
      return;
    }
    callback(null, result);
  });
}

function guardCleanupLock(directory: CheckedDirectory, journalPath: string, signal?: AbortSignal) {
  let owned: BigIntStats | undefined;
  let compromised: Error | undefined;
  const lockPath = `${journalPath}.lock`;
  const assertSameDirectory = () => {
    // proper-lockfile can retry, heartbeat or release long after its original
    // call. Check the original chain on each use, without yielding between
    // that check and the filesystem operation. Never follow a replaced path.
    assertSameDirectorySync(directory);
  };
  const lockStat = (target: string): BigIntStats => {
    assertSameDirectory();
    const current = lstatSync(target, { bigint: true });
    if (current.isSymbolicLink() || !current.isDirectory() || current.ino <= 0n
      || (owned !== undefined && (current.dev !== owned.dev || current.ino !== owned.ino))) {
      throw invalidArgument("the journal lock is not the expected directory", { path: target });
    }
    return current;
  };
  const requireOwnership = () => {
    if (compromised !== undefined) throw compromised;
    if (owned === undefined) throw new Error("the journal lock is not owned by board cleanup");
  };
  const removeLock = (target: string): void => {
    // Leave stale recovery to task writers. In particular, a stale observation
    // does not authorize removing a writer lock installed after that probe.
    requireOwnership();
    lockStat(target);
    rmdirSync(target);
    owned = undefined;
  };
  const recordCreatedLock = (target: string): void => {
    // Capture the new directory via a descriptor before doing the fallible
    // path revalidation. Never infer what we owned from a stat after failure.
    const fd = openSync(target, FILE_FLAGS | (constants.O_DIRECTORY ?? 0));
    const record = () => {
      const identity = fstatSync(fd, { bigint: true });
      if (!identity.isDirectory() || identity.dev < 0n || identity.ino <= 0n) {
        throw invalidArgument("the created journal lock has no directory identity", { path: target });
      }
      owned = identity;
    };
    try {
      try {
        record();
      } catch (error) {
        // A transient stat failure may still allow rollback: the open
        // descriptor pins the same object even if its name is replaced.
        try { record(); } catch { /* Unknown identity: do not remove by name. */ }
        throw error;
      }
    } finally {
      closeSync(fd);
    }
  };
  return {
    fs: {
      mkdir(target: string, callback: LockFsCallback) {
        lockFsCall(() => {
          try {
            signal?.throwIfAborted();
            assertSameDirectory();
            if (!isPrivateBoundedFile(lstatSync(journalPath, { bigint: true }), MAX_JOURNAL_BYTES)) {
              throw invalidArgument("the journal is not a private bounded file", { path: journalPath });
            }
          } catch (error) {
            // Only a real mkdir collision may enter the EEXIST path, not an
            // arbitrary error from validation or AbortSignal.
            throw new Error("the journal lock path could not be validated", { cause: error });
          }
          mkdirSync(target);
          owned = undefined;
          try {
            recordCreatedLock(target);
            lockStat(target);
          } catch (error) {
            // proper-lockfile does not roll back a failed mkdir callback.
            // Remove only our confirmed directory at its original name.
            if (owned !== undefined) {
              try { removeLock(target); } catch { /* Leave a changed or inaccessible path untouched. */ }
            }
            throw new Error("journal lock creation could not be verified", { cause: error });
          }
        }, callback);
      },
      stat(target: string, callback: LockFsCallback<BigIntStats>) {
        lockFsCall(() => lockStat(target), callback);
      },
      utimes(target: string, atime: Date, mtime: Date, callback: LockFsCallback) {
        lockFsCall(() => {
          requireOwnership();
          lockStat(target);
          utimesSync(target, atime, mtime);
        }, callback);
      },
      rmdir(target: string, callback: LockFsCallback) {
        lockFsCall(() => removeLock(target), callback);
      },
      rmdirSync: removeLock,
    },
    onCompromised(error: Error) { compromised = error; },
    assertCanCommit() {
      signal?.throwIfAborted();
      requireOwnership();
      lockStat(lockPath);
    },
    retryRelease() { removeLock(lockPath); },
  };
}

function allTasksAccepted(counts: BoardTaskCounts | null): boolean {
  return counts !== null && counts.total > 0 && counts.completed === counts.total;
}

async function tryArchiveCompletedBoard(
  board: CheckedDirectory, boardId: string, signal: AbortSignal,
): Promise<"archived" | "already-archived" | "skipped"> {
  await requireSameDirectory(board);
  signal?.throwIfAborted();
  const journalPath = join(board.canonical, TASK_JOURNAL_FILE_NAME);
  const { fs, onCompromised, assertCanCommit, retryRelease } = guardCleanupLock(board, journalPath, signal);
  // A busy candidate can be left active. Do not wait on, or reap, writer locks.
  const release = await acquireTaskJournalLock(journalPath, { fs, onCompromised, retries: 0 });
  try {
    signal?.throwIfAborted();
    if (await readArchiveMarker(board) !== null) return "already-archived";
    // This is the authoritative replay, not the preliminary snapshot taken
    // before liveness probing. Use the bounded reader: TaskJournal.read could
    // reacquire this same lock. Keep writers locked out through the rename.
    if (!allTasksAccepted(await readBoardTaskCounts(board, boardId, false, signal))) return "skipped";
    reportArchiveMarkerCommit(boardId, await writeArchiveMarker(board, new Date().toISOString(), assertCanCommit));
    return "archived";
  } finally {
    try {
      await release();
    } catch {
      // The library drops its release handle even when rmdir fails. Retry
      // once through the same ownership checks, never against a foreign lock.
      try {
        retryRelease();
      } catch {
        reportArchiveDiagnostic(`Could not safely release the cleanup journal lock for board ${boardId}.`);
      }
    }
  }
}

/**
 * Archives every non-archived board whose tasks are all accepted. A board that
 * still has an interactive member (`activeBoardIds`) is never archived, and a
 * board with zero tasks is never archived either: an empty board is not "done".
 *
 * A pre-commit failure skips that board unless canceled. After a successful
 * rename, report it as archived even if rechecking or releasing the lock fails.
 */
export async function cleanupCompletedBoards(
  workspaceRoot: string,
  stateDir: string,
  signal: AbortSignal,
  activeBoardIds?: ReadonlySet<string>,
  hasLiveMembers?: (boardId: string, boardDir: string) => Promise<boolean>,
): Promise<BoardCleanupResult> {
  const result: BoardCleanupResult = { archived: [], skipped: [] };
  const active = new Set<string>();
  for (const id of activeBoardIds ?? []) active.add(id.toLowerCase());
  const state = await inspectBoardState(workspaceRoot, stateDir).catch(() => null);
  if (state === null) return result;
  const directory = await openCheckedState(state);
  if (directory === null) return result;
  try {
    for await (const entry of directory) {
      if (signal?.aborted === true || state.invalid) break;
      if (!entry.isDirectory()) {
        invalidateSummaryDirectory(join(state.path, entry.name));
        continue;
      }
      let boardId: string;
      try {
        boardId = normalizeBoardId(entry.name);
      } catch (error) {
        if (!(error instanceof TeamError)) throw error;
        continue;
      }
      const board = await inspectBoardInState(state, boardId).catch(() => null);
      if (board === null) {
        result.skipped.push(boardId);
        continue;
      }
      const marker = await readArchiveMarker(board);
      if (marker !== null) continue;
      const counts = await readBoardTaskCounts(board, boardId, false, signal).catch(() => null);
      if (signal?.aborted) break;
      if (!allTasksAccepted(counts) || active.has(boardId.toLowerCase())) {
        result.skipped.push(boardId);
        continue;
      }
      try {
        if (hasLiveMembers && await hasLiveMembers(boardId, board.canonical)) {
          result.skipped.push(boardId);
          continue;
        }
        if (signal?.aborted) break;
        const decision = await tryArchiveCompletedBoard(board, boardId, signal);
        if (decision === "archived") result.archived.push(boardId);
        else if (signal?.aborted) break;
        else if (decision === "skipped") result.skipped.push(boardId);
      } catch {
        if (signal?.aborted) break;
        result.skipped.push(boardId);
      }
    }
  } catch { /* Return the boards handled before a directory error. */ }
  await directoryStillMatches(state);
  return result;
}

/**
 * Selects the default active board when none was explicitly pinned:
 * 1) Non-archived board whose lead_conversation_id matches conversationId (most recently updated);
 * 2) Non-archived board with running members (most recently updated);
 * 3) Non-archived board with active in_progress tasks (most recently updated);
 * 4) Non-archived non-empty board (task_count > 0, most recently updated — avoids empty "default");
 * 5) Most recent remembered board or first board in list.
 */
export function pickPreferredBoard(
  choices: readonly AvailableBoard[],
  options: { conversationId?: string; recent?: readonly RecentBoard[] } = {},
): AvailableBoard | undefined {
  if (choices.length === 0) return undefined;
  const visible = choices.filter((choice) => choice.archived !== true);
  const nonTempVisible = visible.filter((choice) => !isTempWorkspacePath(choice.workspace_root));
  const pool = nonTempVisible.length > 0 ? nonTempVisible : (visible.length > 0 ? visible : choices);
  const byUpdated = (left: AvailableBoard, right: AvailableBoard) =>
    right.updated_at.localeCompare(left.updated_at) || left.board_id.localeCompare(right.board_id);

  const normalizedConv = typeof options.conversationId === "string" && ACTIVITY_UUID_PATTERN.test(options.conversationId.trim())
    ? options.conversationId.trim().toLowerCase()
    : undefined;
  if (normalizedConv !== undefined) {
    const matched = pool
      .filter((choice) => choice.lead_conversation_id?.toLowerCase() === normalizedConv)
      .sort(byUpdated)[0];
    if (matched !== undefined) return matched;
  }

  const withRunning = pool.filter((choice) => (choice.running_member_count ?? 0) > 0).sort(byUpdated)[0];
  if (withRunning !== undefined) return withRunning;

  const withActiveTasks = pool.filter((choice) => (choice.active_task_count ?? 0) > 0).sort(byUpdated)[0];
  if (options.recent && options.recent.length > 0) {
    const latestRecent = options.recent.find((item) =>
      pool.some((choice) =>
        sameWorkspace(choice.workspace_root, item.workspace_root)
        && sameWorkspace(choice.board_id, item.board_id)));
    if (latestRecent !== undefined) {
      const latestChoice = pool.find((choice) =>
        sameWorkspace(choice.workspace_root, latestRecent.workspace_root)
        && sameWorkspace(choice.board_id, latestRecent.board_id));
      if (latestChoice !== undefined && (latestChoice.task_count > 0 || latestChoice.lead_conversation_id !== undefined)) {
        const latestRecency = latestRecent.updated_at > latestChoice.updated_at
          ? latestRecent.updated_at
          : latestChoice.updated_at;
        if (withActiveTasks === undefined || latestRecency > withActiveTasks.updated_at) {
          return latestChoice;
        }
      }
    }
  }
  if (withActiveTasks !== undefined) return withActiveTasks;

  if (options.recent && options.recent.length > 0) {
    for (const item of options.recent) {
      const found = pool.find((choice) =>
        choice.task_count > 0
        && sameWorkspace(choice.workspace_root, item.workspace_root)
        && sameWorkspace(choice.board_id, item.board_id));
      if (found !== undefined) return found;
    }
  }

  const nonEmpty = pool.filter((choice) => choice.task_count > 0).sort(byUpdated)[0];
  if (nonEmpty !== undefined) return nonEmpty;

  if (options.recent && options.recent.length > 0) {
    for (const item of options.recent) {
      const found = pool.find((choice) =>
        sameWorkspace(choice.workspace_root, item.workspace_root) && sameWorkspace(choice.board_id, item.board_id));
      if (found !== undefined) return found;
    }
  }
  return [...pool].sort(byUpdated)[0];
}
