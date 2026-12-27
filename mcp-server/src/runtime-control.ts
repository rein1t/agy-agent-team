/**
 * MCP Server Local Control Channel.
 *
 * Exposes runtime health, ownership and control over an authenticated
 * loopback-only HTTP channel.
 *
 * Security invariants:
 * - Binds strictly to `127.0.0.1` on an ephemeral port (`0`).
 * - Authenticates every request with a per-process 256-bit random Bearer token
 *   verified via constant-time comparison (`timingSafeEqual`).
 * - Rejects non-loopback `Host` headers and any `Origin` header (server-to-server only).
 * - Writes descriptor files with `0600` permissions, atomic rename, no symlink following,
 *   and removes them on shutdown.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, unlinkSync } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { ReasoningEffort } from "./external/config.js";
import { memberContinuationEvidenceOf, promptTurnBudgetOf, promptUsageBudgetOf, reasoningEffortOf, type MemberContinuationEvidence, type MemberPromptTurnBudget, type MemberPromptUsageBudget } from "./external/member-capabilities.js";
import { TeamError } from "./types.js";
import { uiI18n, type UiI18nDescriptor } from "./ui/display-helpers.js";

export const RUNTIME_CONTROL_TOOLS: ReadonlySet<string> = new Set([
  "team_ui_member_action",
  "team_ui_member_switch_model",
  "team_ui_task_reassign_retry",
  "team_ui_worktree_check",
  "team_ui_worktree_merge",
  "team_ui_worktree_gc",
  "team_ui_task_diff",
]);

const CONTROL_DIR_SEGMENTS = [".gemini", "config", "agent-team", "runtime-control"] as const;
const MAX_DESCRIPTOR_BYTES = 8 * 1024;
const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_FORWARD_TIMEOUT_MS = 15_000;
const HEALTH_TIMEOUT_MS = 1_500;
const HEALTH_DESCRIBE_TIMEOUT_MS = 1_000;
const MAX_HEALTH_BOARD_ID_LENGTH = 64;
const MAX_HEALTH_WORKSPACE_LENGTH = 4_096;
const MAX_HEALTH_STATE_DIR_LENGTH = 4_096;
const LOOPBACK_HOST_HEADER = /^(?:127\.0\.0\.1|localhost)(?::[0-9]{1,5})?$/iu;
const FILE_FLAGS = constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);

export interface RuntimeControlDescriptor {
  readonly pid: number;
  readonly port: number;
  readonly token: string;
  readonly version: string;
  readonly workspaceRoot?: string;
  /** Board state directory the process was started with (`.agent-team` by default). */
  readonly stateDir?: string;
  readonly instanceId?: string;
  readonly startedAt: string;
  readonly filePath: string;
}

/** One live member as this MCP instance can see it right now (P2-10 capability evidence). */
/** The live prompt window evidence a member exposes for capability derivation. */
export interface RuntimeControlBudgetView {
  readonly exhausted?: readonly string[];
  readonly can_continue?: boolean;
  readonly grant_blocked?: true;
}
export interface RuntimeControlMemberView extends MemberPromptTurnBudget, MemberPromptUsageBudget, Readonly<MemberContinuationEvidence> {
  readonly reasoning_effort?: ReasoningEffort;
  readonly member_id: string;
  readonly status: string;
  readonly model_alias?: string;
  readonly created_at?: number;
  readonly block_reason?: string;
  readonly continue_turn_increment?: number;
  readonly read_only?: boolean;
  readonly budget?: RuntimeControlBudgetView;
}

/** The board and live members a specific MCP instance holds, not merely the fact that it is running. */
export interface RuntimeControlBoardView {
  readonly board_id: string;
  readonly workspace_root: string;
  readonly members: readonly RuntimeControlMemberView[];
}

export interface RuntimeControlHealth {
  readonly connected: boolean;
  readonly pid?: number;
  readonly port?: number;
  readonly version?: string;
  readonly instanceId?: string;
  /** State directory the probed process reported; distinguishes same-workspace instances. */
  readonly stateDir?: string;
  readonly capabilitySupported?: boolean;
  readonly board?: RuntimeControlBoardView;
}
/** Why a capability probe could not hand the caller exactly one live runtime. */
export type RuntimeControlCapabilityReason =
  | "offline"
  | "ambiguous"
  | "capability_mismatch"
  | "capability_unsupported"
  | "no_match";

/** Board/member binding a caller wants one specific MCP instance to prove it holds. */
export interface RuntimeControlCapabilityTarget {
  readonly workspaceRoot?: string;
  readonly boardId?: string;
  readonly memberId?: string;
  /** Match only the MCP instance configured with this board state directory. */
  readonly stateDir?: string;
  readonly home?: string;
  readonly signal?: AbortSignal;
}

/** One live MCP process as seen by a capability probe (diagnostics only). */
export interface RuntimeControlCapabilityInstance {
  readonly pid: number;
  readonly port: number;
  readonly version: string;
  readonly instanceId?: string;
  readonly workspaceRoot?: string;
  readonly stateDir?: string;
  readonly capabilitySupported?: boolean;
}

/** Result of an instance-and-board bound capability probe. */
export interface RuntimeControlCapabilities {
  readonly connected: boolean;
  readonly available: boolean;
  readonly reason?: RuntimeControlCapabilityReason;
  readonly reason_i18n?: UiI18nDescriptor;
  readonly instanceId?: string;
  readonly pid?: number;
  readonly port?: number;
  readonly version?: string;
  readonly board?: RuntimeControlBoardView;
  readonly member?: RuntimeControlMemberView;
  /** Number of live MCP descriptors found. */
  readonly instances?: number;
  /** Live processes that were probed (helps the UI explain an ambiguity). */
  readonly candidates?: readonly RuntimeControlCapabilityInstance[];
  /** Live processes that did not support the requested capability. */
  readonly incompatibleInstances?: readonly RuntimeControlCapabilityInstance[];
}

/** Per-call routing context for forwardRuntimeControlTool. */
export interface RuntimeControlForwardOptions {
  readonly workspaceRoot?: string;
  /** Bind the call to the MCP instance that actually holds this board. */
  readonly boardId?: string;
  /** Bind the call to the MCP instance that actually owns this live member. */
  readonly memberId?: string;
  /** Bind the call to the MCP instance started with this board state directory. */
  readonly stateDir?: string;
  readonly home?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}


/** Query sent with a health probe so the answer is bound to one board instead of the whole process. */
export interface RuntimeControlDescribeQuery {
  readonly workspaceRoot?: string;
  readonly boardId?: string;
  readonly stateDir?: string;
}

export type RuntimeControlDescribe = (
  query: RuntimeControlDescribeQuery,
) => RuntimeControlBoardView | null | undefined | Promise<RuntimeControlBoardView | null | undefined>;

export type RuntimeControlHandler = (
  toolName: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<Record<string, unknown>>;

export interface RuntimeControlServerOptions {
  readonly version: string;
  readonly workspaceRoot?: string;
  /** Board state directory this process serves; advertised so callers pick the right instance. */
  readonly stateDir?: string;
  readonly home?: string;
  readonly handler: RuntimeControlHandler;
  /** Optional live-board snapshot. Older MCP servers omit it and are reported as capability-unsupported. */
  readonly describe?: RuntimeControlDescribe;
}

export interface RuntimeControlServerHandle {
  readonly port: number;
  readonly descriptorPath: string;
  readonly token: string;
  readonly instanceId: string;
  close(): Promise<void>;
}

function sameWorkspacePath(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Compares two configured board state directories for the same workspace. A relative
 * value (the `.agent-team` default) resolves against the workspace root, so two processes
 * are the same instance only when their resolved board directories match.
 */
export function sameStateDir(leftRoot: string | undefined, leftDir: string, rightRoot: string | undefined, rightDir: string): boolean {
  const absolute = (root: string | undefined, value: string): string => {
    if (isAbsolute(value)) return resolve(value);
    return root === undefined ? resolve(value) : resolve(root, value);
  };
  const a = absolute(leftRoot, leftDir);
  const b = absolute(rightRoot, rightDir);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function controlDir(home = homedir()): string {
  return join(home, ...CONTROL_DIR_SEGMENTS);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    // EPERM means the process exists under another privilege level; ESRCH means dead.
    return code === "EPERM";
  }
}

function tokensEqual(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readDescriptorFile(filePath: string): RuntimeControlDescriptor | null {
  try {
    const before = lstatSync(filePath);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > MAX_DESCRIPTOR_BYTES) {
      return null;
    }
    const fd = openSync(filePath, FILE_FLAGS);
    let raw = "";
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_DESCRIPTOR_BYTES) return null;
      const buf = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < buf.length) {
        const read = readSync(fd, buf, offset, buf.length - offset, offset);
        if (read === 0) break;
        offset += read;
      }
      raw = buf.subarray(0, offset).toString("utf8");
    } finally {
      closeSync(fd);
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0 ||
      typeof parsed.port !== "number" || !Number.isInteger(parsed.port) || parsed.port < 1 || parsed.port > 65535 ||
      typeof parsed.token !== "string" || parsed.token.length < 32 ||
      typeof parsed.version !== "string" ||
      typeof parsed.startedAt !== "string"
    ) {
      return null;
    }
    return {
      pid: parsed.pid,
      port: parsed.port,
      token: parsed.token,
      version: parsed.version,
      ...(typeof parsed.workspaceRoot === "string" && parsed.workspaceRoot.length > 0
        ? { workspaceRoot: parsed.workspaceRoot }
        : {}),
      ...(typeof parsed.stateDir === "string" && parsed.stateDir.length > 0
        ? { stateDir: parsed.stateDir.slice(0, MAX_HEALTH_STATE_DIR_LENGTH) }
        : {}),
      ...(typeof parsed.instanceId === "string" && parsed.instanceId.length > 0
        ? { instanceId: parsed.instanceId.slice(0, 128) }
        : {}),
      startedAt: parsed.startedAt,
      filePath,
    };
  } catch {
    return null;
  }
}

async function ensureSafeControlDir(home: string): Promise<string> {
  const dir = controlDir(home);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await lstat(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error("Runtime control directory is not a regular directory.");
  }
  return dir;
}

async function writeDescriptorAtomic(filePath: string, payload: Record<string, unknown>): Promise<void> {
  const tempPath = `${filePath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  const body = `${JSON.stringify(payload, null, 2)}\n`;
  let handle = await open(tempPath, "wx", 0o600);
  try {
    await handle.writeFile(body, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined as unknown as typeof handle;
    await rename(tempPath, filePath);
  } catch (error) {
    if (handle !== undefined) await handle.close().catch(() => undefined);
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

async function readRequestBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > MAX_REQUEST_BYTES) {
      throw new TeamError("TEAM_INVALID_ARGUMENT", "Control request body too large.");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes).toString("utf8");
}

function sendJson(res: http.ServerResponse, status: number, body: Record<string, unknown>): void {
  if (res.destroyed || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": String(Buffer.byteLength(payload)),
  });
  res.end(payload);
}

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function optionalInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
const BUDGET_DIMENSIONS: ReadonlySet<string> = new Set(["turns", "tokens", "cost"]);

function budgetViewOf(value: unknown): RuntimeControlBudgetView | undefined {
  const record = objectOf(value);
  if (record === undefined) return undefined;
  const rawExhausted = Array.isArray(record.exhausted) ? record.exhausted : [];
  const exhausted: string[] = [];
  for (const entry of rawExhausted.slice(0, 8)) {
    if (typeof entry === "string" && BUDGET_DIMENSIONS.has(entry)) exhausted.push(entry);
  }
  const canContinue = typeof record.can_continue === "boolean" ? record.can_continue : undefined;
  const grantBlocked = record.grant_blocked === true;
  if (exhausted.length === 0 && canContinue === undefined && !grantBlocked) return undefined;
  return {
    ...(exhausted.length === 0 ? {} : { exhausted }),
    ...(canContinue === undefined ? {} : { can_continue: canContinue }),
    ...(grantBlocked ? { grant_blocked: true } : {}),
  };
}

/** Validates one untrusted member view from a loopback health answer. */
function memberViewOf(value: unknown): RuntimeControlMemberView | undefined {
  const record = objectOf(value);
  const memberId = optionalString(record?.member_id);
  const status = optionalString(record?.status);
  if (memberId === undefined || status === undefined) return undefined;
  const modelAlias = optionalString(record?.model_alias);
  const blockReason = optionalString(record?.block_reason);
  const createdAt = optionalInteger(record?.created_at);
  const continueIncrement = optionalInteger(record?.continue_turn_increment);
  const readOnly = typeof record?.read_only === "boolean" ? record.read_only : undefined;
  const budget = budgetViewOf(record?.budget);
  const effort = reasoningEffortOf(record?.reasoning_effort);
  return {
    member_id: memberId,
    status,
    ...(modelAlias === undefined ? {} : { model_alias: modelAlias }),
    ...(createdAt === undefined ? {} : { created_at: createdAt }),
    ...memberContinuationEvidenceOf(record),
    ...promptTurnBudgetOf({ turns_used: record?.turns_used, max_turns: record?.max_turns }),
    ...promptUsageBudgetOf({
      prompt_tokens_used: record?.prompt_tokens_used, prompt_tokens_limit: record?.prompt_tokens_limit,
      prompt_cost_used: record?.prompt_cost_used, prompt_cost_limit: record?.prompt_cost_limit,
    }),
    ...(effort === undefined ? {} : { reasoning_effort: effort }),
    ...(blockReason === undefined ? {} : { block_reason: blockReason }),
    ...(continueIncrement === undefined ? {} : { continue_turn_increment: continueIncrement }),
    ...(readOnly === undefined ? {} : { read_only: readOnly }),
    ...(budget === undefined ? {} : { budget }),
  };
}

function boardViewOf(value: unknown): RuntimeControlBoardView | undefined {
  const record = objectOf(value);
  const boardId = optionalString(record?.board_id);
  const workspaceRoot = optionalString(record?.workspace_root);
  if (boardId === undefined || workspaceRoot === undefined) return undefined;
  const rawMembers = Array.isArray(record?.members) ? record.members : [];
  const members: RuntimeControlMemberView[] = [];
  for (const raw of rawMembers.slice(0, 512)) {
    const member = memberViewOf(raw);
    if (member !== undefined) members.push(member);
  }
  return { board_id: boardId, workspace_root: workspaceRoot, members };
}

/** Runs an advisory callback without letting a slow board read block the health answer. */
function withDeadline<T>(work: Promise<T> | T, timeoutMs: number): Promise<T | undefined> {
  return new Promise((resolveWork) => {
    const timer = setTimeout(() => resolveWork(undefined), timeoutMs);
    timer.unref?.();
    void Promise.resolve(work).then(
      (value) => { clearTimeout(timer); resolveWork(value); },
      () => { clearTimeout(timer); resolveWork(undefined); },
    );
  });
}

function healthPath(query: RuntimeControlDescribeQuery): string {
  const params = new URLSearchParams();
  if (query.boardId !== undefined) params.set("board_id", query.boardId);
  if (query.workspaceRoot !== undefined) params.set("workspace_root", query.workspaceRoot);
  if (query.stateDir !== undefined) params.set("state_dir", query.stateDir);
  const text = params.toString();
  return text.length === 0 ? "/control/health" : `/control/health?${text}`;
}

async function probeDescriptor(
  descriptor: RuntimeControlDescriptor,
  query: RuntimeControlDescribeQuery,
  signal?: AbortSignal,
): Promise<RuntimeControlHealth> {
  try {
    const res = await loopbackRequest(descriptor, "GET", healthPath(query), undefined, HEALTH_TIMEOUT_MS, signal);
    if (res.status !== 200 || res.data.ok !== true) return { connected: false };
    const board = boardViewOf(res.data.board);
    const reportedInstance = optionalString(res.data.instance_id);
    const reportedStateDir = optionalString(res.data.state_dir);
    return {
      connected: true,
      pid: descriptor.pid,
      port: descriptor.port,
      version: typeof res.data.version === "string" ? res.data.version : descriptor.version,
      ...(reportedInstance !== undefined
        ? { instanceId: reportedInstance }
        : descriptor.instanceId === undefined ? {} : { instanceId: descriptor.instanceId }),
      ...(reportedStateDir !== undefined
        ? { stateDir: reportedStateDir }
        : descriptor.stateDir === undefined ? {} : { stateDir: descriptor.stateDir }),
      capabilitySupported: res.data.capability_supported === true,
      ...(board === undefined ? {} : { board }),
    };
  } catch {
    return { connected: false };
  }
}

/**
 * Starts the MCP Server's loopback control listener and publishes its `0600` descriptor.
 */
export async function startRuntimeControlServer(
  options: RuntimeControlServerOptions,
): Promise<RuntimeControlServerHandle> {
  const home = options.home ?? homedir();
  const dir = await ensureSafeControlDir(home);
  const token = randomBytes(32).toString("hex");
  const instanceId = randomBytes(6).toString("hex");
  const descriptorPath = join(dir, `mcp-${process.pid}-${instanceId}.json`);

  const server = http.createServer(async (req, res) => {
    const host = req.headers.host ?? "";
    if (!LOOPBACK_HOST_HEADER.test(host) || req.headers.origin !== undefined) {
      sendJson(res, 403, { error: { code: "TEAM_UNAUTHORIZED", message: "Forbidden host or origin." } });
      return;
    }

    const auth = req.headers.authorization ?? "";
    const provided = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!tokensEqual(token, provided)) {
      sendJson(res, 401, { error: { code: "TEAM_UNAUTHORIZED", message: "Invalid control token." } });
      return;
    }

    const url = req.url ?? "";
    let requestUrl: URL;
    try {
      requestUrl = new URL(url, "http://127.0.0.1");
    } catch {
      sendJson(res, 400, { error: { code: "TEAM_INVALID_ARGUMENT", message: "Invalid control route." } });
      return;
    }

    if (req.method === "GET" && requestUrl.pathname === "/control/health") {
      const boardId = (requestUrl.searchParams.get("board_id") ?? "").trim();
      const queryWorkspace = (requestUrl.searchParams.get("workspace_root") ?? "").trim();
      const queryStateDir = (requestUrl.searchParams.get("state_dir") ?? "").trim();
      if (boardId.length > MAX_HEALTH_BOARD_ID_LENGTH || queryWorkspace.length > MAX_HEALTH_WORKSPACE_LENGTH
        || queryStateDir.length > MAX_HEALTH_STATE_DIR_LENGTH) {
        sendJson(res, 400, { error: { code: "TEAM_INVALID_ARGUMENT", message: "Invalid control health query." } });
        return;
      }
      let board: RuntimeControlBoardView | undefined;
      if (options.describe !== undefined && boardId.length > 0) {
        const described = await withDeadline(
          options.describe({
            boardId,
            ...(queryWorkspace.length === 0 ? {} : { workspaceRoot: queryWorkspace }),
            ...(queryStateDir.length === 0 ? {} : { stateDir: queryStateDir }),
          }),
          HEALTH_DESCRIBE_TIMEOUT_MS,
        );
        board = boardViewOf(described);
      }
      sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        version: options.version,
        instance_id: instanceId,
        capability_supported: options.describe !== undefined,
        ...(options.workspaceRoot !== undefined ? { workspaceRoot: options.workspaceRoot } : {}),
        ...(options.stateDir !== undefined ? { state_dir: options.stateDir } : {}),
        ...(board === undefined ? {} : { board }),
      });
      return;
    }

    if (req.method === "POST" && requestUrl.pathname === "/control/tool") {
      const controller = new AbortController();
      // IncomingMessage.close also fires for a *complete* request on modern Node.
      req.once("close", () => {
        if (!req.complete) controller.abort();
      });
      res.once("close", () => {
        if (!res.writableEnded) controller.abort();
      });
      try {
        const raw = await readRequestBody(req);
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        const toolName = typeof parsed.name === "string" ? parsed.name : "";
        const args = parsed.args !== null && typeof parsed.args === "object" && !Array.isArray(parsed.args)
          ? (parsed.args as Record<string, unknown>)
          : {};
        if (!RUNTIME_CONTROL_TOOLS.has(toolName)) {
          sendJson(res, 400, { error: { code: "TEAM_INVALID_ARGUMENT", message: `Unsupported control tool: ${toolName}` } });
          return;
        }
        const result = await options.handler(toolName, args, controller.signal);
        sendJson(res, 200, { ok: true, result });
      } catch (error) {
        if (error instanceof TeamError) {
          sendJson(res, 400, {
            error: {
              code: error.code,
              message: error.message,
              ...(error.details !== undefined ? { details: error.details } : {}),
            },
          });
          return;
        }
        sendJson(res, 500, {
          error: {
            code: "TEAM_INTERNAL_ERROR",
            message: error instanceof Error ? error.message : "Runtime control call failed.",
          },
        });
      }
      return;
    }

    sendJson(res, 404, { error: { code: "TEAM_NOT_FOUND", message: "Unknown control route." } });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", rejectListen);
      resolveListen();
    });
  });

  const address = server.address() as AddressInfo;
  const port = address.port;

  await writeDescriptorAtomic(descriptorPath, {
    pid: process.pid,
    port,
    token,
    version: options.version,
    ...(options.workspaceRoot !== undefined ? { workspaceRoot: options.workspaceRoot } : {}),
    ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}),
    instanceId,
    startedAt: new Date().toISOString(),
  });

  let closed = false;
  const cleanupSync = () => {
    try {
      unlinkSync(descriptorPath);
    } catch {
      // Already removed.
    }
  };
  process.once("exit", cleanupSync);

  return {
    port,
    descriptorPath,
    token,
    instanceId,
    async close() {
      if (closed) return;
      closed = true;
      process.removeListener("exit", cleanupSync);
      await unlink(descriptorPath).catch(() => undefined);
      await new Promise<void>((done) => {
        server.closeAllConnections?.();
        server.close(() => done());
      });
    },
  };
}

/**
 * Discovers live MCP Server runtime control descriptors, preferring one bound to `workspaceRoot`.
 * Automatically cleans up stale descriptors whose PID is no longer alive.
 */
/** Lists live MCP Server control descriptors, cleaning stale files whose PID is dead. */
export function listRuntimeControlDescriptors(home = homedir()): RuntimeControlDescriptor[] {
  const dir = controlDir(home);
  let entries: string[];
  try {
    const stat = lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return [];
    entries = readdirSync(dir).filter((name) => name.startsWith("mcp-") && name.endsWith(".json"));
  } catch {
    return [];
  }

  const live: RuntimeControlDescriptor[] = [];
  for (const name of entries) {
    const filePath = join(dir, name);
    const desc = readDescriptorFile(filePath);
    if (!desc) continue;
    if (!isPidAlive(desc.pid)) {
      try {
        unlinkSync(filePath);
      } catch {
        // Ignore cleanup race.
      }
      continue;
    }
    live.push(desc);
  }
  live.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return live;
}

export function discoverRuntimeControl(
  workspaceRoot?: string,
  home = homedir(),
): RuntimeControlDescriptor | null {
  const dir = controlDir(home);
  let entries: string[];
  try {
    const stat = lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    entries = readdirSync(dir).filter((name) => name.startsWith("mcp-") && name.endsWith(".json"));
  } catch {
    return null;
  }

  const live: RuntimeControlDescriptor[] = [];
  for (const name of entries) {
    const filePath = join(dir, name);
    const desc = readDescriptorFile(filePath);
    if (!desc) continue;
    if (!isPidAlive(desc.pid)) {
      try {
        unlinkSync(filePath);
      } catch {
        // Ignore cleanup race.
      }
      continue;
    }
    live.push(desc);
  }

  if (live.length === 0) return null;
  live.sort((a, b) => b.startedAt.localeCompare(a.startedAt));

  if (workspaceRoot !== undefined) {
    const exact = live.find((item) => item.workspaceRoot !== undefined && sameWorkspacePath(item.workspaceRoot, workspaceRoot));
    if (exact) return exact;
  }
  // Fallback to most recent live MCP server (an MCP server can serve multiple workspaces).
  return live[0] ?? null;
}

function loopbackRequest(
  descriptor: RuntimeControlDescriptor,
  method: "GET" | "POST",
  path: string,
  body: string | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const deadline = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([deadline, signal]) : deadline;
  return new Promise((resolveReq, rejectReq) => {
    let dispatched = false;
    const fail = (error: unknown) => {
      const err = error instanceof Error ? error : new Error(String(error));
      Object.assign(err, { dispatched, timedOut: deadline.aborted });
      rejectReq(err);
    };
    const headers: Record<string, string> = {
      host: `127.0.0.1:${descriptor.port}`,
      authorization: `Bearer ${descriptor.token}`,
      accept: "application/json",
    };
    if (body !== undefined) {
      headers["content-type"] = "application/json; charset=utf-8";
      headers["content-length"] = String(Buffer.byteLength(body));
    }
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: descriptor.port,
        method,
        path,
        headers,
        agent: false,
        signal: combined,
      },
      (res) => {
        dispatched = true;
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes <= MAX_RESPONSE_BYTES) chunks.push(chunk);
          else res.destroy(new Error("Control response too large."));
        });
        res.on("end", () => {
          try {
            const text = Buffer.concat(chunks, bytes).toString("utf8");
            const data = text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {};
            resolveReq({ status: res.statusCode ?? 0, data });
          } catch {
            fail(new Error("Invalid JSON from runtime control server."));
          }
        });
        res.on("error", fail);
      },
    );
    req.once("finish", () => {
      dispatched = true;
    });
    req.once("error", fail);
    req.end(body);
  });
}

/** Fast health probe used by Sidecar snapshots and `team_ui_doctor`. */
export async function probeRuntimeControl(
  workspaceRoot?: string,
  home = homedir(),
  signal?: AbortSignal,
): Promise<RuntimeControlHealth> {
  const descriptor = discoverRuntimeControl(workspaceRoot, home);
  if (!descriptor) return { connected: false };
  return probeDescriptor(descriptor, {}, signal);
}

function sameBoardId(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

function capabilityInstanceOf(descriptor: RuntimeControlDescriptor, capabilitySupported?: boolean): RuntimeControlCapabilityInstance {
  return {
    pid: descriptor.pid,
    port: descriptor.port,
    version: descriptor.version,
    ...(descriptor.instanceId === undefined ? {} : { instanceId: descriptor.instanceId }),
    ...(descriptor.workspaceRoot === undefined ? {} : { workspaceRoot: descriptor.workspaceRoot }),
    ...(descriptor.stateDir === undefined ? {} : { stateDir: descriptor.stateDir }),
    ...(capabilitySupported === undefined ? {} : { capabilitySupported }),
  };
}

function findBoardMember(board: RuntimeControlBoardView, memberId: string): RuntimeControlMemberView | undefined {
  const exact = board.members.find((member) => member.member_id === memberId);
  if (exact !== undefined) return exact;
  const lower = memberId.toLowerCase();
  return board.members.find((member) => member.member_id.toLowerCase() === lower);
}

interface CapabilityProbeEntry {
  readonly descriptor: RuntimeControlDescriptor;
  readonly health: RuntimeControlHealth;
}

interface RuntimeControlSelection {
  readonly descriptor: RuntimeControlDescriptor;
  readonly board?: RuntimeControlBoardView;
  readonly member?: RuntimeControlMemberView;
}

interface RuntimeCapabilityResolution {
  readonly capabilities: RuntimeControlCapabilities;
  readonly selection?: RuntimeControlSelection;
  /** Read-only evidence, never a routing decision for board-level commands. */
  readonly matchingBoards?: readonly RuntimeControlBoardView[];
}

const CAPABILITY_REASON_KEYS: Readonly<Record<RuntimeControlCapabilityReason, string>> = {
  offline: "backend.runtimeControl.reason.offline",
  ambiguous: "backend.runtimeControl.reason.ambiguous",
  capability_mismatch: "backend.runtimeControl.reason.capability_mismatch",
  capability_unsupported: "backend.runtimeControl.reason.capability_unsupported",
  no_match: "backend.runtimeControl.reason.no_match",
};

function unavailableCapabilities(
  connected: boolean,
  reason: RuntimeControlCapabilityReason,
  instances: number,
  candidates: readonly RuntimeControlCapabilityInstance[],
  incompatibleInstances?: readonly RuntimeControlCapabilityInstance[],
): RuntimeControlCapabilities {
  return {
    connected, available: false, reason, reason_i18n: uiI18n(CAPABILITY_REASON_KEYS[reason]), instances, candidates,
    ...(incompatibleInstances === undefined || incompatibleInstances.length === 0 ? {} : { incompatibleInstances }),
  };
}

function connectedCapabilities(
  entry: CapabilityProbeEntry,
  instances: number,
  candidates: readonly RuntimeControlCapabilityInstance[],
  extra: {
    readonly reason?: RuntimeControlCapabilityReason;
    readonly board?: RuntimeControlBoardView;
    readonly member?: RuntimeControlMemberView;
  } = {},
): RuntimeControlCapabilities {
  const health = entry.health;
  const instanceId = health.instanceId ?? entry.descriptor.instanceId;
  return {
    connected: true,
    available: extra.reason === undefined,
    ...(extra.reason === undefined ? {} : { reason: extra.reason, reason_i18n: uiI18n(CAPABILITY_REASON_KEYS[extra.reason]) }),
    ...(instanceId === undefined ? {} : { instanceId }),
    pid: entry.descriptor.pid,
    port: entry.descriptor.port,
    version: health.version ?? entry.descriptor.version,
    ...(extra.board === undefined ? {} : { board: extra.board }),
    ...(extra.member === undefined ? {} : { member: extra.member }),
    instances,
    candidates,
  };
}

/**
 * Binds one call to the MCP process that actually holds the requested board and member.
 * Multiple live processes are never collapsed to "latest": an unresolved binding is ambiguous.
 */
async function resolveRuntimeCapabilities(target: RuntimeControlCapabilityTarget): Promise<RuntimeCapabilityResolution> {
  const descriptors = listRuntimeControlDescriptors(target.home);
  let candidates = descriptors.map((descriptor) => capabilityInstanceOf(descriptor));
  const instances = descriptors.length;
  if (instances === 0) {
    return { capabilities: unavailableCapabilities(false, "offline", 0, candidates) };
  }
  const query: RuntimeControlDescribeQuery = {
    ...(target.boardId === undefined ? {} : { boardId: target.boardId }),
    ...(target.workspaceRoot === undefined ? {} : { workspaceRoot: target.workspaceRoot }),
    ...(target.stateDir === undefined ? {} : { stateDir: target.stateDir }),
  };
  const entries = await Promise.all(descriptors.map(async (descriptor): Promise<CapabilityProbeEntry> => ({
    descriptor,
    health: await probeDescriptor(descriptor, query, target.signal),
  })));
  candidates = entries.map((entry) => capabilityInstanceOf(entry.descriptor, entry.health.capabilitySupported === true));
  const reachable = entries.filter((entry) => entry.health.connected);
  if (reachable.length === 0) {
    return { capabilities: unavailableCapabilities(false, "offline", instances, candidates) };
  }
  // A state directory is part of an instance's identity: two MCP servers on one workspace
  // with different board state directories must never be treated as interchangeable.
  let connected = reachable;
  if (target.stateDir !== undefined) {
    const known = reachable.filter((entry) => (entry.health.stateDir ?? entry.descriptor.stateDir) !== undefined);
    const matched = known.filter((entry) => sameStateDir(
      entry.health.board?.workspace_root ?? entry.descriptor.workspaceRoot,
      (entry.health.stateDir ?? entry.descriptor.stateDir) as string,
      target.workspaceRoot,
      target.stateDir as string,
    ));
    if (matched.length > 0) {
      // Keep instances whose state directory cannot be identified in the pool so
      // mixed old/new capabilities are reported by the explicit mismatch below.
      const unknownStateDir = reachable.filter((entry) => (entry.health.stateDir ?? entry.descriptor.stateDir) === undefined);
      connected = [...matched, ...unknownStateDir];
    }
    else if (known.length > 0) {
      return { capabilities: unavailableCapabilities(true, "no_match", instances, candidates) };
    }
  }
  // Only compare instances that can belong to the requested workspace. An instance
  // that does not declare a workspace is still unknown, so it remains in the pool.
  const scoped = target.workspaceRoot === undefined
    ? connected
    : connected.filter((entry) => {
      const root = entry.health.board?.workspace_root ?? entry.descriptor.workspaceRoot;
      return root === undefined || sameWorkspacePath(root, target.workspaceRoot as string);
    });
  const supported = scoped.filter((entry) => entry.health.capabilitySupported === true);
  if (supported.length > 0 && supported.length < scoped.length) {
    const incompatible = scoped
      .filter((entry) => entry.health.capabilitySupported !== true)
      .map((entry) => capabilityInstanceOf(entry.descriptor, false));
    return {
      capabilities: unavailableCapabilities(true, "capability_mismatch", instances, candidates, incompatible),
    };
  }
  const capable = connected.filter((entry) => entry.health.capabilitySupported === true);
  // Older MCP servers only report connection health. One live process is still addressable;
  // more than one cannot be told apart without the instance/board capability evidence.
  if (capable.length === 0) {
    const only = connected[0];
    if (connected.length === 1 && only !== undefined) {
      return { selection: { descriptor: only.descriptor }, capabilities: connectedCapabilities(only, instances, candidates) };
    }
    return { capabilities: unavailableCapabilities(true, "capability_unsupported", instances, candidates) };
  }
  if (target.boardId === undefined && target.memberId === undefined) {
    const workspaceMatches = target.workspaceRoot === undefined
      ? []
      : capable.filter((entry) => entry.descriptor.workspaceRoot !== undefined && sameWorkspacePath(entry.descriptor.workspaceRoot, target.workspaceRoot as string));
    const pool = target.workspaceRoot === undefined ? capable : workspaceMatches;
    const poolOnly = pool[0];
    if (pool.length === 1 && poolOnly !== undefined) {
      return { selection: { descriptor: poolOnly.descriptor }, capabilities: connectedCapabilities(poolOnly, instances, candidates) };
    }
    const connectedOnly = connected[0];
    if (pool.length === 0 && connected.length === 1 && connectedOnly !== undefined) {
      return { selection: { descriptor: connectedOnly.descriptor }, capabilities: connectedCapabilities(connectedOnly, instances, candidates) };
    }
    return { capabilities: unavailableCapabilities(true, "ambiguous", instances, candidates) };
  }
  if (target.boardId === undefined) {
    // A member id alone cannot be verified across processes; only a single instance is unambiguous.
    const only = capable[0];
    if (capable.length === 1 && only !== undefined) {
      return { selection: { descriptor: only.descriptor }, capabilities: connectedCapabilities(only, instances, candidates) };
    }
    return { capabilities: unavailableCapabilities(true, "ambiguous", instances, candidates) };
  }
  const boardMatches = capable.filter((entry) => {
    const board = entry.health.board;
    if (board === undefined) return false;
    if (target.boardId !== undefined && !sameBoardId(board.board_id, target.boardId)) return false;
    if (target.workspaceRoot !== undefined && !sameWorkspacePath(board.workspace_root, target.workspaceRoot)) return false;
    return true;
  });
  if (boardMatches.length === 0) {
    return { capabilities: unavailableCapabilities(true, "no_match", instances, candidates) };
  }
  if (target.memberId === undefined) {
    const only = boardMatches[0];
    if (boardMatches.length === 1 && only !== undefined) {
      return {
        selection: { descriptor: only.descriptor, ...(only.health.board === undefined ? {} : { board: only.health.board }) },
        capabilities: connectedCapabilities(only, instances, candidates, only.health.board === undefined ? {} : { board: only.health.board }),
      };
    }
    // Reading a board can initialize an empty runtime. Multiple instances may also
    // hold disjoint members. Keep board-wide actions closed but let the snapshot
    // resolve each member from the same set of replies as member-scoped routing.
    return {
      capabilities: unavailableCapabilities(true, "ambiguous", instances, candidates),
      matchingBoards: boardMatches.flatMap(({ health }) => health.board ?? []),
    };
  }
  const memberId = target.memberId;
  const memberMatches: { readonly entry: CapabilityProbeEntry; readonly member: RuntimeControlMemberView }[] = [];
  for (const entry of boardMatches) {
    const board = entry.health.board;
    if (board === undefined) continue;
    const member = findBoardMember(board, memberId);
    if (member !== undefined) memberMatches.push({ entry, member });
  }
  const match = memberMatches[0];
  if (memberMatches.length === 1 && match !== undefined) {
    const board = match.entry.health.board;
    return {
      selection: {
        descriptor: match.entry.descriptor,
        ...(board === undefined ? {} : { board }),
        member: match.member,
      },
      capabilities: connectedCapabilities(match.entry, instances, candidates, {
        ...(board === undefined ? {} : { board }),
        member: match.member,
      }),
    };
  }
  const staleOnly = boardMatches[0];
  if (boardMatches.length === 1 && staleOnly !== undefined) {
    return {
      capabilities: connectedCapabilities(staleOnly, instances, candidates, {
        reason: "no_match",
        ...(staleOnly.health.board === undefined ? {} : { board: staleOnly.health.board }),
      }),
    };
  }
  if (memberMatches.length === 0 && boardMatches.length > 1) {
    return { capabilities: unavailableCapabilities(true, "no_match", instances, candidates) };
  }
  return { capabilities: unavailableCapabilities(true, "ambiguous", instances, candidates) };
}

/**
 * Reports whether exactly one live MCP process can serve the requested board/member, with
 * the member capability evidence the UI needs. Never throws for an unreachable runtime.
 */
export async function probeRuntimeCapabilities(
  target: RuntimeControlCapabilityTarget = {},
): Promise<RuntimeControlCapabilities> {
  return (await resolveRuntimeCapabilities(target)).capabilities;
}

/** Query once per instance, not once per graph node. Duplicate owners must remain visible to the caller. */
export async function probeRuntimeBoardMembers(
  target: Omit<RuntimeControlCapabilityTarget, "memberId"> & { workspaceRoot: string; boardId: string; stateDir: string },
): Promise<{ connected: boolean; members: readonly RuntimeControlMemberView[] }> {
  const { capabilities, matchingBoards } = await resolveRuntimeCapabilities(target);
  return {
    connected: capabilities.connected,
    members: capabilities.board?.members ?? matchingBoards?.flatMap(board => board.members) ?? [],
  };
}

/**
 * Forwards a local runtime UI control call to its owning MCP server.
 */
export async function forwardRuntimeControlTool(
  toolName: string,
  args: Record<string, unknown>,
  options: RuntimeControlForwardOptions = {},
): Promise<Record<string, unknown>> {
  if (!RUNTIME_CONTROL_TOOLS.has(toolName)) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", `Unsupported runtime control tool: ${toolName}`, {
      message_i18n: uiI18n("backend.runtimeControl.unsupportedTool", { toolName }),
    });
  }
  let descriptor: RuntimeControlDescriptor | null;
  if (options.boardId !== undefined || options.memberId !== undefined) {
    const resolution = await resolveRuntimeCapabilities({
      ...(options.workspaceRoot === undefined ? {} : { workspaceRoot: options.workspaceRoot }),
      ...(options.boardId === undefined ? {} : { boardId: options.boardId }),
      ...(options.memberId === undefined ? {} : { memberId: options.memberId }),
      ...(options.stateDir === undefined ? {} : { stateDir: options.stateDir }),
      ...(options.home === undefined ? {} : { home: options.home }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (resolution.selection === undefined) {
      const capabilities = resolution.capabilities;
      if (capabilities.connected) {
        const reason = capabilities.reason ?? "no_match";
        const message = reason === "ambiguous"
          ? "存在多个活跃 MCP 运行时，无法唯一确定该看板/成员的持有实例；请关闭多余实例或指定 workspace_root 后重试。"
          : reason === "capability_mismatch"
            ? "存在新旧能力不一致的活跃 MCP 运行时，无法确认唯一持有该看板/成员的实例；请关闭旧实例或将其重启为当前版本。"
          : reason === "capability_unsupported"
            ? "活跃 MCP 运行时版本不支持实例能力查询，无法确认其持有该看板/成员；请将其重启为当前版本。"
            : "当前活跃 MCP 运行时未持有该看板或成员（可能已重启）；请重新派发成员，不要重复加轮。";
        throw new TeamError("TEAM_RUNTIME_UNAVAILABLE", message, {
          runtime_connected: true,
          reason,
          message_i18n: uiI18n(CAPABILITY_REASON_KEYS[reason]),
          ...(options.boardId === undefined ? {} : { board_id: options.boardId }),
          ...(options.memberId === undefined ? {} : { member_id: options.memberId }),
          ...(capabilities.instanceId === undefined ? {} : { instance_id: capabilities.instanceId }),
          ...(capabilities.instances === undefined ? {} : { instances: capabilities.instances }),
          ...(capabilities.incompatibleInstances === undefined ? {} : { incompatible_instances: capabilities.incompatibleInstances }),
        });
      }
      throw new TeamError(
        "TEAM_RUNTIME_UNAVAILABLE",
        "当前无活跃 MCP 运行时，可发给 Lead 重新拉起。",
        {
          runtime_connected: false,
          message_i18n: uiI18n(CAPABILITY_REASON_KEYS.offline),
          ...(capabilities.instances === undefined ? {} : { instances: capabilities.instances }),
        },
      );
    }
    descriptor = resolution.selection.descriptor;
  } else {
    descriptor = discoverRuntimeControl(options.workspaceRoot, options.home);
  }
  if (!descriptor) {
    throw new TeamError(
      "TEAM_RUNTIME_UNAVAILABLE",
      "当前无活跃 MCP 运行时，可发给 Lead 重新拉起。",
      { runtime_connected: false, message_i18n: uiI18n(CAPABILITY_REASON_KEYS.offline) },
    );
  }
  let response: { status: number; data: Record<string, unknown> };
  try {
    response = await loopbackRequest(
      descriptor,
      "POST",
      "/control/tool",
      JSON.stringify({ name: toolName, args }),
      options.timeoutMs ?? DEFAULT_FORWARD_TIMEOUT_MS,
      options.signal,
    );
  } catch (error) {
    const dispatched = (error as { dispatched?: unknown } | null)?.dispatched === true;
    const timedOut = (error as { timedOut?: unknown } | null)?.timedOut === true;
    if (toolName === "team_ui_worktree_merge" && dispatched) {
      // R19: the merge request already reached the runtime, so a timeout or dropped
      // reply cannot prove the main workspace is untouched. Report uncertain instead
      // of claiming the runtime is offline.
      const workspaceRoot = options.workspaceRoot;
      const verification = workspaceRoot?.trim()
        ? await import("./worktree-merge.js").then(({ inspectWorktreeMergeState }) =>
          inspectWorktreeMergeState(workspaceRoot, "")).catch(() => undefined)
        : undefined;
      throw new TeamError(
        "TEAM_CONFLICT",
        "合入请求已转发至运行时，但等待响应超时或连接中断，合入结果待核实：请先核实主工作区 HEAD、暂存区（git status）与合入标记（MERGE_HEAD / SQUASH_MSG），切勿自动重试或强制回滚。",
        {
          outcome: "uncertain",
          timed_out: timedOut,
          forwarded: true,
          message_i18n: uiI18n("backend.runtimeControl.forwardedMergeUncertain"),
          no_auto_retry: true,
          no_force_rollback: true,
          ...(verification === undefined ? {} : { verification }),
        },
      );
    }
    throw new TeamError(
      "TEAM_RUNTIME_UNAVAILABLE",
      "当前无活跃 MCP 运行时，可发给 Lead 重新拉起。",
      { runtime_connected: false, message_i18n: uiI18n(CAPABILITY_REASON_KEYS.offline) },
    );
  }

  if (response.status >= 200 && response.status < 300 && response.data.ok === true) {
    const result = response.data.result;
    if (result !== null && typeof result === "object" && !Array.isArray(result)) {
      return result as Record<string, unknown>;
    }
    return {};
  }

  const errObj = response.data.error as Record<string, unknown> | undefined;
  const code = typeof errObj?.code === "string" ? errObj.code : "TEAM_INTERNAL_ERROR";
  const message = typeof errObj?.message === "string" ? errObj.message : "Runtime control call failed.";
  const details = errObj?.details !== null && typeof errObj?.details === "object" && !Array.isArray(errObj?.details)
    ? (errObj.details as Record<string, unknown>)
    : undefined;
  throw new TeamError(code as TeamError["code"], message, details);
}
