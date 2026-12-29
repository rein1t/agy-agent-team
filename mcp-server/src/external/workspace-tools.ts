/**
 * Authorized workspace tools for external team members (SPEC §5.3).
 *
 * These tools give one external agent a deliberately small, auditable view of a
 * single workspace: read, edit and write text files, and — only when the model
 * configuration opted in — run one program with a structured argument vector.
 *
 * Security model (all of it enforced here, never by the model):
 * - Every path is resolved relative to the workspace root and no component may be a
 *   symbolic link, so a link cannot move a write outside the workspace.
 * - Team state (except explicitly authorized spill logs and board artifacts), version
 *   control metadata, ".ssh" and credential files are refused even on relative paths.
 * - Only regular files are read or written; devices, FIFOs, sockets, Windows ADS
 *   paths and device names are rejected before the file system is touched.
 * - Text returned to the model passes through the configured redactor, and content
 *   that would store a credential is refused using a separate write-time check.
 * - run_command never evaluates a shell string: it takes a program name plus an
 *   argument vector, runs it with the workspace as working directory, a 60 second
 *   deadline and a minimal environment that never contains API keys.
 *
 * run_command is NOT an OS sandbox. A command that is started can still reach the
 * network and every file the host user can read; it is only a convenience for
 * workspaces that explicitly allowed it in their model configuration.
 */
import { isUtf8 } from "node:buffer";
import { spawn, type ChildProcess } from "node:child_process";
import * as nodeFs from "node:fs";
import * as path from "node:path";

import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";

import { resolveManagedWorktreeLocation } from "../ui/active-workspace.js";
import { registerMemberWorktree } from "../worktree-merge.js";
import { normalizeBoardId, TeamError, type TeamErrorCode } from "../types.js";
import { redactValue, WORKSPACE_TOOL_NAMES, type Redactor, type WorkspaceToolName } from "./config.js";
import {
  BOARD_METADATA_FILES,
  isBoardArtifactRelativePath,
  PROTECTED_FILE_PATTERN,
  PROTECTED_SEGMENTS,
} from "../write-scope-policy.js";

/** Largest accepted relative path, in characters. */
export const MAX_PATH_LENGTH = 4096;
/** Largest text payload returned by read_file, in bytes. */
export const MAX_READ_BYTES = 256 * 1024;
/** Largest file read_file is willing to open at all, in bytes. */
export const MAX_READ_SOURCE_BYTES = 8 * 1024 * 1024;
/** Largest line window read_file accepts. */
export const MAX_READ_LINES = 2000;
/** Default line window of read_file. */
export const DEFAULT_READ_LINES = 400;
/** Largest text payload accepted by write_file and edit_file, in bytes. */
export const MAX_WRITE_BYTES = 256 * 1024;
/** Largest captured stdout or stderr of one command, in bytes. */
export const MAX_COMMAND_OUTPUT_BYTES = 64 * 1024;
/**
 * Raw output retained beyond the public 64 KiB command limit so the whole-value
 * redactor can see a credential that straddles that limit. Configured credentials
 * are capped at 4096 UTF-16 code units, or at most 12288 UTF-8 bytes.
 */
const COMMAND_REDACTION_OVERLAP_BYTES = 16 * 1024;
/** Largest configurable credential, in UTF-16 code units (matching config.ts). */
const COMMAND_REDACTION_BOUNDARY_UNITS = 4096;
/** Largest number of arguments accepted by run_command. */
export const MAX_COMMAND_ARGS = 128;
/** Largest single argument accepted by run_command, in characters. */
export const MAX_COMMAND_ARG_LENGTH = 8192;
/** Hard deadline of one run_command call, in milliseconds. */
export const COMMAND_TIMEOUT_MS = 60_000;
/** Smallest deadline a caller may request, in milliseconds. */
export const MIN_COMMAND_TIMEOUT_MS = 1;
/** Appended to any text that hit a size limit. */
export const TRUNCATION_MARKER = "\n[truncated]";

export { BOARD_METADATA_FILES, PROTECTED_FILE_PATTERN, PROTECTED_SEGMENTS } from "../write-scope-policy.js";

/** Programs that would re-introduce shell evaluation and are refused outright. */
export const SHELL_PROGRAMS: readonly string[] = [
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "csh",
  "tcsh",
  "fish",
  "busybox",
  "cmd",
  "powershell",
  "pwsh",
  "wsl",
];

/** Environment variables a child process may inherit, matched case-insensitively. */
const SAFE_ENV_KEYS: readonly string[] = [
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LANGUAGE",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TERM",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "OS",
];

/** Environment variables that look like secrets and are never inherited. */
const SENSITIVE_ENV_PATTERN = /(?:KEY|TOKEN|SECRET|PASSW|CREDENTIAL|AUTH|COOKIE|SESSION|PRIVATE|SIGNATURE)/iu;

/** Content that looks like a private key is refused instead of written. */
const PRIVATE_KEY_PATTERN = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/u;
// Unlike log redaction, writing only treats distinctive token shapes or long
// high-entropy values in literal credential positions as suspicious.
const PREFIXED_CREDENTIAL_PATTERN =
  /(?<![A-Za-z0-9_-])(?:sk-[A-Za-z0-9_-]{16,}|gh[op]_[A-Za-z0-9]{36}|AIza[A-Za-z0-9_-]{35})(?![A-Za-z0-9_-])/gu;
const JWT_PATTERN =
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{12,}(?![A-Za-z0-9_.-])/gu;
const BEARER_CREDENTIAL_PATTERN = /\bBearer[ \t]+([A-Za-z0-9._~+/-]{20,}={0,2})(?![A-Za-z0-9._~+/=-])/giu;
const QUOTED_CREDENTIAL_PATTERN =
  /\b(?:api[-_]?key|authorization|(?:(?:access|refresh|auth)[-_]?)?token|(?:client[-_]?)?secret|password)["'`]?[ \t]*[:=]\s*(["'`])([A-Za-z0-9._~+/@!:-]{20,}={0,2})\1/giu;

const WINDOWS = process.platform === "win32";
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu;
const UNSAFE_SEGMENT_CHARS = /[<>:"|?*\u0000-\u001f\u007f]/u;
const PROGRAM_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/u;
const WINDOWS_SHIM_PATTERN = /\.(?:cmd|bat)$/iu;

/** Options accepted by createWorkspaceTools. Unknown keys are rejected. */
export interface WorkspaceToolsOptions {
  /** Absolute or relative path of the workspace the tools are confined to. */
  workspaceRoot: string;
  /** Tools to mount. A tool outside this list is not mounted at all. */
  allowedTools: readonly WorkspaceToolName[];
  /** Redacts configured credentials from every string that leaves a tool. */
  redact: Redactor;
  /** Matches loaded credential values, without the generic log-redaction shapes. */
  containsConfiguredCredential?: (content: string) => boolean;
  /** Extra workspace-relative path prefixes that are refused, on top of the built-in ones. */
  protectedPaths?: readonly string[];
  /** Deadline for run_command, in milliseconds. Clamped to 1..60000. Defaults to 60000. */
  commandTimeoutMs?: number;
  /** Base environment of the child process before sanitizing. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /**
   * Asked for every accepted write target (workspace-relative, forward slashes)
   * before write_file or edit_file touches the file system. Returning false
   * refuses the write with TEAM_UNAUTHORIZED. Used by "inherit" external members
   * to keep writes inside the write_scopes of their claimed task; omitted, the
   * workspace tools keep their usual behaviour.
   */
  writeScopeGuard?: WorkspaceWriteScopeGuard;
  /**
   * Workspace-relative directory (for example `.agent-team/<boardId>/spill`) whose
   * direct `.log` children `read_file` may read even though the team state
   * directory is protected. Nothing else under it is readable, and no tool other
   * than `read_file` honours this option: it exists so a member can page through
   * an output that the Spill Store wrote for it.
   */
  readableSpillDir?: string;
  /** Allow individual files below .agent-team/artifacts/<this-board>/, never directory access. */
  artifactBoardId?: string;
}

/** Decides whether one workspace-relative write target is allowed right now. */
export type WorkspaceWriteScopeGuard = (relativePath: string) => boolean | Promise<boolean>;

/** Details of a successful read_file call. */
export interface ReadFileDetails {
  path: string;
  start_line: number;
  end_line: number;
  total_lines: number;
  bytes_read: number;
  truncated: boolean;
}

/** Details of a successful write_file call. */
export interface WriteFileDetails {
  path: string;
  bytes_written: number;
  created: boolean;
}

/** Details of a successful edit_file call. */
export interface EditFileDetails {
  path: string;
  replacements: number;
  bytes_written: number;
}

/** Details of a run_command call, successful or not. */
export interface RunCommandDetails {
  program: string;
  args: string[];
  cwd: string;
  exit_code: number | null;
  signal: string | null;
  timed_out: boolean;
  aborted: boolean;
  duration_ms: number;
  stdout_bytes: number;
  stderr_bytes: number;
  stdout_truncated: boolean;
  stderr_truncated: boolean;
}

/** Details of a refused or failed tool call. */
export interface WorkspaceToolFailure {
  error: {
    code: TeamErrorCode;
    message: string;
    [key: string]: unknown;
  };
}

/** The details union every workspace tool reports. */
export type WorkspaceToolDetails =
  | ReadFileDetails
  | WriteFileDetails
  | EditFileDetails
  | RunCommandDetails
  | WorkspaceToolFailure;

/** One mounted workspace tool. */
export type WorkspaceTool = AgentTool<object, WorkspaceToolDetails>;

const KNOWN_OPTION_KEYS: readonly string[] = [
  "workspaceRoot",
  "allowedTools",
  "redact",
  "containsConfiguredCredential",
  "protectedPaths",
  "commandTimeoutMs",
  "env",
  "writeScopeGuard",
  "readableSpillDir",
  "artifactBoardId",
];

interface WorkspaceContext {
  readonly workspaceRoot: string;
  readonly redact: Redactor;
  readonly containsConfiguredCredential: WorkspaceToolsOptions["containsConfiguredCredential"];
  readonly protectedPaths: readonly string[];
  readonly commandTimeoutMs: number;
  readonly baseEnv: NodeJS.ProcessEnv;
  rootReal: string | null;
  readonly writeScopeGuard: WorkspaceWriteScopeGuard | undefined;
  /** Lowercased segments of the read-only spill directory, or null when unset. */
  readonly readableSpillDir: readonly string[] | null;
  readonly artifactBoardId: string | undefined;
}

type PathExpectation = "file" | "directory";

interface ResolvedWorkspacePath {
  absolute: string;
  relative: string;
  exists: boolean;
  stats: nodeFs.Stats | null;
}

/** Builds one TeamError with a stable code and machine-readable details. */
function workspaceError(
  code: TeamErrorCode,
  message: string,
  details: Record<string, unknown> = {},
): TeamError {
  return new TeamError(code, message, details);
}

function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/** Maps an unexpected file system error onto the TeamError vocabulary. */
function mapFsError(error: unknown, action: string, relative: string): TeamError {
  if (error instanceof TeamError) return error;
  const code =
    typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  if (code === "EACCES" || code === "EPERM") {
    return workspaceError("TEAM_UNAUTHORIZED", "permission denied while " + action + " \"" + relative + "\"", {
      path: relative,
      reason: code,
    });
  }
  return workspaceError(
    "TEAM_INVALID_ARGUMENT",
    "workspace tool could not " + action + " \"" + relative + "\"",
    { path: relative, reason: typeof code === "string" ? code : "unknown" },
  );
}

function isInsideWorkspace(rootReal: string, candidate: string): boolean {
  const relative = path.relative(rootReal, candidate);
  if (relative === "") return true;
  if (relative === ".." || relative.startsWith(".." + path.sep)) return false;
  return !path.isAbsolute(relative);
}

function toWorkspaceRelative(rootReal: string, absolute: string): string {
  const relative = path.relative(rootReal, absolute);
  if (relative === "") return ".";
  return relative.split(path.sep).join("/");
}

/**
 * Splits one caller-supplied path into safe segments. Absolute paths, parent
 * traversal, Windows device names, alternate data streams and characters that are
 * invalid on a portable file system are rejected here, before any file system call.
 */
function validateWorkspaceRelativePath(requested: unknown): string[] {
  if (typeof requested !== "string") {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "path must be a string", { field: "path" });
  }
  if (requested.length === 0) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "path must not be empty", { field: "path" });
  }
  if (requested.length > MAX_PATH_LENGTH) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "path is longer than " + MAX_PATH_LENGTH + " characters", {
      field: "path",
      length: requested.length,
    });
  }
  if (
    path.isAbsolute(requested) ||
    /^[A-Za-z]:/u.test(requested) ||
    requested.startsWith("\\\\") ||
    requested.startsWith("//")
  ) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "path must be relative to the workspace root", {
      field: "path",
      path: requested,
    });
  }
  const segments: string[] = [];
  for (const rawSegment of requested.split(/[\\/]+/u)) {
    if (rawSegment.length === 0 || rawSegment === ".") continue;
    if (rawSegment === "..") {
      throw workspaceError("TEAM_INVALID_ARGUMENT", "path must not contain a parent segment (\"..\")", {
        field: "path",
        path: requested,
      });
    }
    if (UNSAFE_SEGMENT_CHARS.test(rawSegment)) {
      throw workspaceError(
        "TEAM_INVALID_ARGUMENT",
        "path contains a character that is not allowed in a portable file name",
        { field: "path", path: requested },
      );
    }
    if (/[. ]$/u.test(rawSegment)) {
      throw workspaceError("TEAM_INVALID_ARGUMENT", "path segment must not end with a dot or a space", {
        field: "path",
        path: requested,
        segment: rawSegment,
      });
    }
    if (WINDOWS_RESERVED_NAME.test(rawSegment)) {
      throw workspaceError("TEAM_INVALID_ARGUMENT", "path uses a reserved device name", {
        field: "path",
        path: requested,
        segment: rawSegment,
      });
    }
    segments.push(rawSegment);
  }
  if (segments.length === 0) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "path must name a file inside the workspace", {
      field: "path",
      path: requested,
    });
  }
  return segments;
}

/**
 * Splits the optional readable spill directory into normalized lowercase segments.
 * It must stay workspace-relative and must never contain a parent traversal.
 */
function normalizeReadableSpillDir(value: unknown): readonly string[] | null {
  if (value === undefined) return null;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "readableSpillDir must be a non-empty string", {
      field: "readableSpillDir",
    });
  }
  if (path.isAbsolute(value) || /^[A-Za-z]:/u.test(value) || value.split(/[\\/]+/u).includes("..")) {
    throw workspaceError(
      "TEAM_INVALID_ARGUMENT",
      "readableSpillDir must be workspace-relative and must not contain \"..\"",
      { field: "readableSpillDir" },
    );
  }
  const segments = value
    .split(/[\\/]+/u)
    .filter((segment) => segment.length > 0 && segment !== ".");
  if (segments.length === 0) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "readableSpillDir does not name a directory", {
      field: "readableSpillDir",
    });
  }
  return segments;
}

/**
 * True when the path is one direct `.log` child of the configured spill directory.
 * Nested directories, other extensions and anything outside that prefix are refused,
 * so the exception can never be used to reach the rest of the team state.
 */
function isReadableSpillTarget(context: WorkspaceContext, segments: readonly string[]): boolean {
  const spill = context.readableSpillDir;
  if (spill === null) return false;
  if (segments.length !== spill.length + 1) return false;
  const fold = process.platform === "win32";
  for (let index = 0; index < spill.length; index += 1) {
    const expected = spill[index];
    const actual = segments[index];
    if (expected === undefined || actual === undefined) return false;
    if (fold ? expected.toLowerCase() !== actual.toLowerCase() : expected !== actual) return false;
  }
  const leaf = segments[segments.length - 1];
  return leaf !== undefined && /\.log$/iu.test(leaf);
}

function assertArtifactDirectory(directory: string): void {
  for (const name of BOARD_METADATA_FILES) {
    try {
      nodeFs.lstatSync(path.join(directory, name));
    } catch (error) {
      if (isNotFoundError(error)) continue;
    }
    throw workspaceError("TEAM_UNAUTHORIZED", "The artifact directory may contain a legacy board.", {
      reason: "protected-directory",
    });
  }
}

/** Refuses state, version control, credential and explicitly protected paths. */
function assertPathAllowed(
  context: WorkspaceContext,
  segments: readonly string[],
  expectation: PathExpectation,
  allowSpillRead: boolean,
): void {
  const relative = segments.join("/");
  if (allowSpillRead && isReadableSpillTarget(context, segments)) return;
  // Exempt just the leading state directory for the current board's artifact files.
  // The shared predicate keeps every other board, the directory itself, reserved ids,
  // protected segments and credential names refused; scope guards and filesystem
  // identity checks still apply to the exempted path.
  const artifact = expectation === "file" && isBoardArtifactRelativePath(context.artifactBoardId, relative);
  for (const segment of artifact ? segments.slice(1) : segments) {
    const lowered = segment.toLowerCase();
    if (PROTECTED_SEGMENTS.includes(lowered)) {
      throw workspaceError(
        "TEAM_UNAUTHORIZED",
        "\"" + relative + "\" is inside the protected \"" + segment + "\" area",
        { path: relative, reason: "protected-directory" },
      );
    }
    if (PROTECTED_FILE_PATTERN.test(segment)) {
      throw workspaceError(
        "TEAM_UNAUTHORIZED",
        "\"" + relative + "\" is a protected credential or configuration file",
        { path: relative, reason: "protected-file" },
      );
    }
  }
  const loweredRelative = relative.toLowerCase();
  for (const prefix of context.protectedPaths) {
    if (artifact && prefix === ".agent-team") continue;
    if (loweredRelative === prefix || loweredRelative.startsWith(prefix + "/")) {
      throw workspaceError(
        "TEAM_UNAUTHORIZED",
        "\"" + relative + "\" is inside a protected workspace path",
        { path: relative, reason: "protected-path", protected_path: prefix },
      );
    }
  }
}
/** Resolves and caches the real path of the workspace root. */
function workspaceRootReal(context: WorkspaceContext): string {
  let absolute: string;
  try {
    absolute = nodeFs.realpathSync(path.resolve(context.workspaceRoot));
  } catch (error) {
    throw mapFsError(error, "open the workspace root", context.workspaceRoot);
  }
  let stats: nodeFs.Stats;
  try {
    stats = nodeFs.statSync(absolute);
  } catch (error) {
    throw mapFsError(error, "inspect the workspace root", context.workspaceRoot);
  }
  if (!stats.isDirectory()) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "workspace root is not a directory", {
      workspace_root: context.workspaceRoot,
    });
  }
  if (context.rootReal !== null && path.relative(context.rootReal, absolute) !== "") {
    throw workspaceError("TEAM_UNAUTHORIZED", "The workspace root changed after the member started.");
  }
  context.rootReal = absolute;
  return absolute;
}

function normalizeProtectedPaths(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "protectedPaths must be an array of strings", {
      field: "protectedPaths",
    });
  }
  const normalized: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length === 0) {
      throw workspaceError("TEAM_INVALID_ARGUMENT", "protectedPaths entries must be non-empty strings", {
        field: "protectedPaths",
      });
    }
    if (path.isAbsolute(entry) || /^[A-Za-z]:/u.test(entry) || entry.split(/[\\/]+/u).includes("..")) {
      throw workspaceError(
        "TEAM_INVALID_ARGUMENT",
        "protectedPaths entries must be workspace-relative and must not contain \"..\"",
        { field: "protectedPaths", entry },
      );
    }
    const cleaned = entry
      .split(/[\\/]+/u)
      .filter((segment) => segment.length > 0 && segment !== ".")
      .join("/")
      .toLowerCase();
    if (cleaned.length === 0) {
      throw workspaceError("TEAM_INVALID_ARGUMENT", "protectedPaths entry does not name a path", {
        field: "protectedPaths",
        entry,
      });
    }
    normalized.push(cleaned);
  }
  return normalized;
}

function normalizeCommandTimeout(value: unknown): number {
  if (value === undefined) return COMMAND_TIMEOUT_MS;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "commandTimeoutMs must be a finite number", {
      field: "commandTimeoutMs",
    });
  }
  const rounded = Math.floor(value);
  if (rounded < MIN_COMMAND_TIMEOUT_MS) {
    throw workspaceError(
      "TEAM_INVALID_ARGUMENT",
      "commandTimeoutMs must be at least " + MIN_COMMAND_TIMEOUT_MS,
      { field: "commandTimeoutMs", value },
    );
  }
  return Math.min(rounded, COMMAND_TIMEOUT_MS);
}

/**
 * Validates the factory options and builds the immutable per-instance context.
 * Nothing here touches the file system: the workspace root is resolved on the first
 * tool call, so the factory is safe to import and construct anywhere.
 */
function createContext(options: WorkspaceToolsOptions): {
  context: WorkspaceContext;
  allowedTools: ReadonlySet<WorkspaceToolName>;
} {
  if (typeof options !== "object" || options === null) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "workspace tool options must be an object", {
      field: "options",
    });
  }
  const record = options as unknown as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!KNOWN_OPTION_KEYS.includes(key)) {
      throw workspaceError(
        "TEAM_INVALID_ARGUMENT",
        "createWorkspaceTools does not accept the option \"" + key + "\"",
        { option: key, allowed: KNOWN_OPTION_KEYS.join(", ") },
      );
    }
  }
  if (typeof options.workspaceRoot !== "string" || options.workspaceRoot.length === 0) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "workspaceRoot must be a non-empty string", {
      field: "workspaceRoot",
    });
  }
  if (!Array.isArray(options.allowedTools)) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "allowedTools must be an array", {
      field: "allowedTools",
    });
  }
  const allowedTools = new Set<WorkspaceToolName>();
  for (const name of options.allowedTools) {
    if (!WORKSPACE_TOOL_NAMES.includes(name)) {
      throw workspaceError(
        "TEAM_INVALID_ARGUMENT",
        "allowedTools contains the unknown tool \"" + String(name) + "\"",
        { field: "allowedTools", tool: String(name), allowed: WORKSPACE_TOOL_NAMES.join(", ") },
      );
    }
    allowedTools.add(name);
  }
  if (typeof options.redact !== "function") {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "redact must be a function", { field: "redact" });
  }
  if (options.containsConfiguredCredential !== undefined && typeof options.containsConfiguredCredential !== "function") {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "containsConfiguredCredential must be a function", {
      field: "containsConfiguredCredential",
    });
  }
  const baseEnv: NodeJS.ProcessEnv = options.env === undefined ? process.env : options.env;
  if (typeof baseEnv !== "object" || baseEnv === null) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "env must be an object", { field: "env" });
  }
  if (options.writeScopeGuard !== undefined && typeof options.writeScopeGuard !== "function") {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "writeScopeGuard must be a function", {
      field: "writeScopeGuard",
    });
  }
  const context: WorkspaceContext = {
    workspaceRoot: options.workspaceRoot,
    redact: options.redact,
    containsConfiguredCredential: options.containsConfiguredCredential,
    protectedPaths: normalizeProtectedPaths(options.protectedPaths),
    commandTimeoutMs: normalizeCommandTimeout(options.commandTimeoutMs),
    baseEnv,
    rootReal: null,
    writeScopeGuard: options.writeScopeGuard,
    readableSpillDir: normalizeReadableSpillDir(options.readableSpillDir),
    artifactBoardId: options.artifactBoardId === undefined ? undefined : normalizeBoardId(options.artifactBoardId),
  };
  return { context, allowedTools };
}

/**
 * Resolves one caller-supplied path inside the workspace.
 *
 * Every existing component is checked with lstat: symbolic links are refused, so a
 * link can never move a read or a write outside the workspace. A missing leaf is
 * accepted only when the caller allows it, and the whole lexical result is verified
 * to stay inside the workspace root before it is returned.
 */
function resolveWorkspacePath(
  context: WorkspaceContext,
  requested: unknown,
  expectation: PathExpectation,
  allowMissing: boolean,
  options: { readonly allowSpillRead?: boolean } = {},
): ResolvedWorkspacePath {
  const rootReal = workspaceRootReal(context);
  const segments = validateWorkspaceRelativePath(requested);
  const spillRead = options.allowSpillRead === true && isReadableSpillTarget(context, segments);
  assertPathAllowed(context, segments, expectation, spillRead);
  const relative = segments.join("/");
  let absolute = rootReal;
  let existing = rootReal;
  let missing = false;
  let stats: nodeFs.Stats | null = null;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment === undefined) continue;
    const candidate = path.join(absolute, segment);
    if (missing) {
      absolute = candidate;
      continue;
    }
    let entryStats: nodeFs.Stats;
    try {
      entryStats = nodeFs.lstatSync(candidate);
    } catch (error) {
      if (!isNotFoundError(error)) throw mapFsError(error, "inspect", relative);
      missing = true;
      absolute = candidate;
      continue;
    }
    if (entryStats.isSymbolicLink()) {
      throw workspaceError(
        "TEAM_UNAUTHORIZED",
        "\"" + relative + "\" passes through a symbolic link; links are not followed",
        { path: relative, reason: "symbolic-link", component: segments.slice(0, index + 1).join("/") },
      );
    }
    const isLeaf = index === segments.length - 1;
    if (isLeaf) {
      if (expectation === "file" && !entryStats.isFile()) {
        throw workspaceError("TEAM_INVALID_ARGUMENT", "\"" + relative + "\" is not a regular file", {
          path: relative,
          reason: "not-a-regular-file",
        });
      }
      if (expectation === "directory" && !entryStats.isDirectory()) {
        throw workspaceError("TEAM_INVALID_ARGUMENT", "\"" + relative + "\" is not a directory", {
          path: relative,
          reason: "not-a-directory",
        });
      }
      stats = entryStats;
    } else if (!entryStats.isDirectory()) {
      throw workspaceError(
        "TEAM_INVALID_ARGUMENT",
        "\"" + segments.slice(0, index + 1).join("/") + "\" is not a directory",
        { path: relative, reason: "not-a-directory" },
      );
    }
    if (index === 1 && segments[0] === ".agent-team" && segment === "artifacts" && !spillRead) {
      assertArtifactDirectory(candidate);
    }
    existing = absolute = candidate;
  }
  if (missing && !allowMissing) {
    throw workspaceError(
      "TEAM_INVALID_ARGUMENT",
      "\"" + relative + "\" does not exist in the workspace",
      { path: relative, reason: "not-found" },
    );
  }
  let realExisting: string;
  try {
    realExisting = nodeFs.realpathSync(existing);
  } catch (error) {
    throw mapFsError(error, "resolve", relative);
  }
  if (!isInsideWorkspace(rootReal, absolute) || !isInsideWorkspace(rootReal, realExisting)
    || path.relative(existing, realExisting) !== "") {
    throw workspaceError("TEAM_UNAUTHORIZED", "\"" + relative + "\" resolves outside the workspace", {
      path: relative,
      reason: "outside-workspace",
    });
  }
  if (spillRead) {
    // The spill exception is narrowed to the real spill directory: the leaf must be a
    // direct child of it after resolution, so a rename or a stray directory cannot
    // widen the exception to the rest of the team state.
    const spillRoot = path.join(rootReal, ...(context.readableSpillDir ?? []));
    let spillReal: string;
    try {
      spillReal = nodeFs.realpathSync(spillRoot);
    } catch (error) {
      throw mapFsError(error, "resolve", relative);
    }
    const leafParent = path.dirname(realExisting);
    if (!isInsideWorkspace(spillReal, realExisting) || path.relative(leafParent, spillReal) !== "") {
      throw workspaceError(
        "TEAM_UNAUTHORIZED",
        "\"" + relative + "\" resolves outside the readable spill directory",
        { path: relative, reason: "outside-spill-dir" },
      );
    }
  }
  return { absolute, relative, exists: !missing, stats };
}

/**
 * Refuses a write whose target the configured write-scope guard does not allow.
 *
 * The guard runs last, on the fully resolved workspace-relative path, so no alias,
 * symbolic link or traversal trick can present it a different target than the one
 * the file system will actually be given. The workspace path checks above still
 * run first: this only narrows, never widens, what a member may write.
 */
async function assertWriteScopeAllows(
  context: WorkspaceContext,
  resolved: ResolvedWorkspacePath,
): Promise<void> {
  const guard = context.writeScopeGuard;
  if (guard === undefined) return;
  let allowed: boolean;
  try {
    allowed = await guard(resolved.relative);
  } catch {
    allowed = false;
  }
  if (allowed) return;
  throw workspaceError(
    "TEAM_UNAUTHORIZED",
    "\"" + resolved.relative + "\" is outside the write_scopes of your current task; " +
      "only your claimed task's write_scopes may be written",
    { path: resolved.relative, reason: "out-of-write-scope" },
  );
}

function asArgumentRecord(params: unknown, toolName: string): Record<string, unknown> {
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", toolName + " arguments must be an object", {
      tool: toolName,
    });
  }
  return params as Record<string, unknown>;
}

function rejectUnknownArguments(
  record: Record<string, unknown>,
  allowed: readonly string[],
  toolName: string,
): void {
  for (const key of Object.keys(record)) {
    if (allowed.includes(key)) continue;
    throw workspaceError(
      "TEAM_INVALID_ARGUMENT",
      toolName + " does not accept the argument \"" + key + "\"",
      { tool: toolName, argument: key, allowed: allowed.join(", ") },
    );
  }
}

function requireStringArgument(
  record: Record<string, unknown>,
  key: string,
  toolName: string,
  maxLength: number,
): string {
  const value = record[key];
  if (typeof value !== "string") {
    throw workspaceError("TEAM_INVALID_ARGUMENT", key + " must be a string", {
      tool: toolName,
      argument: key,
    });
  }
  if (value.length > maxLength) {
    throw workspaceError(
      "TEAM_INVALID_ARGUMENT",
      key + " is longer than " + maxLength + " characters",
      { tool: toolName, argument: key, length: value.length },
    );
  }
  return value;
}

function optionalStringArgument(
  record: Record<string, unknown>,
  key: string,
  toolName: string,
  maxLength: number,
): string | undefined {
  if (record[key] === undefined) return undefined;
  return requireStringArgument(record, key, toolName, maxLength);
}

function optionalIntegerArgument(
  record: Record<string, unknown>,
  key: string,
  toolName: string,
  minimum: number,
  maximum: number,
): number | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", key + " must be an integer", {
      tool: toolName,
      argument: key,
    });
  }
  if (value < minimum || value > maximum) {
    throw workspaceError(
      "TEAM_INVALID_ARGUMENT",
      key + " must be between " + minimum + " and " + maximum,
      { tool: toolName, argument: key, value },
    );
  }
  return value;
}

function optionalBooleanArgument(
  record: Record<string, unknown>,
  key: string,
  toolName: string,
): boolean | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw workspaceError("TEAM_INVALID_ARGUMENT", key + " must be a boolean", {
      tool: toolName,
      argument: key,
    });
  }
  return value;
}

function optionalStringArrayArgument(
  record: Record<string, unknown>,
  key: string,
  toolName: string,
): string[] {
  const value = record[key];
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", key + " must be an array of strings", {
      tool: toolName,
      argument: key,
    });
  }
  if (value.length > MAX_COMMAND_ARGS) {
    throw workspaceError(
      "TEAM_INVALID_ARGUMENT",
      key + " accepts at most " + MAX_COMMAND_ARGS + " entries",
      { tool: toolName, argument: key, length: value.length },
    );
  }
  const entries: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") {
      throw workspaceError("TEAM_INVALID_ARGUMENT", key + " must be an array of strings", {
        tool: toolName,
        argument: key,
      });
    }
    if (entry.length > MAX_COMMAND_ARG_LENGTH) {
      throw workspaceError(
        "TEAM_INVALID_ARGUMENT",
        "one " + key + " entry is longer than " + MAX_COMMAND_ARG_LENGTH + " characters",
        { tool: toolName, argument: key, length: entry.length },
      );
    }
    if (/[\u0000\r\n]/u.test(entry)) {
      throw workspaceError(
        "TEAM_INVALID_ARGUMENT",
        "one " + key + " entry contains a NUL byte or a line break",
        { tool: toolName, argument: key },
      );
    }
    entries.push(entry);
  }
  return entries;
}

/** Reads one workspace file as UTF-8 text, refusing binary and oversized payloads. */
function readWorkspaceText(resolved: ResolvedWorkspacePath): string {
  let fd: number | undefined;
  let buffer: Buffer;
  try {
    const flags = nodeFs.constants.O_RDONLY | (WINDOWS ? 0 : nodeFs.constants.O_NOFOLLOW | nodeFs.constants.O_NONBLOCK);
    fd = nodeFs.openSync(resolved.absolute, flags);
    const stat = nodeFs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink > 1 || stat.dev !== resolved.stats?.dev || stat.ino !== resolved.stats.ino) {
      throw workspaceError("TEAM_UNAUTHORIZED", "The file is linked or changed while being opened.",
        { path: resolved.relative, reason: stat.nlink > 1 ? "hard-link" : "file-changed" });
    }
    if (stat.size > MAX_READ_SOURCE_BYTES) {
      throw workspaceError("TEAM_INVALID_ARGUMENT", "The file exceeds the read size limit.",
        { path: resolved.relative, reason: "too-large", size: stat.size });
    }
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = nodeFs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    if (offset !== stat.size) throw workspaceError("TEAM_INVALID_ARGUMENT", "The file size changed during the read.");
    buffer = bytes.subarray(0, offset);
  } catch (error) {
    throw mapFsError(error, "read", resolved.relative);
  } finally {
    if (fd !== undefined) nodeFs.closeSync(fd);
  }
  if (buffer.includes(0) || !isUtf8(buffer)) {
    throw workspaceError(
      "TEAM_INVALID_ARGUMENT",
      "\"" + resolved.relative + "\" is not UTF-8 text; binary files are not readable",
      { path: resolved.relative, reason: "binary" },
    );
  }
  return buffer.toString("utf8");
}

function isCredentialPlaceholder(value: string): boolean {
  const body = value.replace(/^(?:sk-(?:(?:live|test|proj|svcacct)-)?|gh[op]_|AIza)/u, "");
  return /^(.)\1+$/u.test(body) ||
    /(?:^|[-_])(?:your|example|placeholder|dummy|fake|sample|change[-_]?me|replace[-_]?me|redacted|not[-_]a[-_]real)(?:[-_]|$)/iu.test(body);
}

function isHighEntropyCredential(value: string): boolean {
  if (!/[A-Za-z]/u.test(value) || (!/[0-9]/u.test(value) && !(/[A-Z]/u.test(value) && /[a-z]/u.test(value)))) return false;
  const frequencies = new Map<string, number>();
  for (const character of value) frequencies.set(character, (frequencies.get(character) ?? 0) + 1);
  let entropy = 0;
  for (const count of frequencies.values()) {
    const fraction = count / value.length;
    entropy -= fraction * Math.log2(fraction);
  }
  return entropy >= 3.5;
}

function heuristicCredentialCounts(content: string): Map<string, number> {
  const hits = new Map<number, string>();
  const record = (at: number, value: string): void => {
    if (!hits.has(at) && !isCredentialPlaceholder(value)) hits.set(at, value);
  };
  for (const match of content.matchAll(PREFIXED_CREDENTIAL_PATTERN)) {
    const value = match[0];
    if (!value.startsWith("sk-") || isHighEntropyCredential(value.slice(3))) record(match.index, value);
  }
  for (const match of content.matchAll(JWT_PATTERN)) record(match.index, match[0]);
  for (const match of content.matchAll(BEARER_CREDENTIAL_PATTERN)) {
    const value = match[1];
    if (value !== undefined && isHighEntropyCredential(value)) record(match.index + match[0].length - value.length, value);
  }
  for (const match of content.matchAll(QUOTED_CREDENTIAL_PATTERN)) {
    const value = match[2];
    if (value !== undefined && isHighEntropyCredential(value)) record(match.index + match[0].length - value.length - 1, value);
  }
  const counts = new Map<string, number>();
  for (const value of hits.values()) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
}

/**
 * Check the entire result for private keys and loaded credentials. Only heuristic
 * hits may be preserved by edit_file, and only up to each value's previous count.
 */
function assertWritableContent(
  context: WorkspaceContext,
  content: string,
  relative: string,
  current?: string,
): void {
  if (PRIVATE_KEY_PATTERN.test(content)) {
    throw workspaceError(
      "TEAM_UNAUTHORIZED",
      "content for \"" + relative + "\" looks like a private key; it is not written",
      { path: relative, reason: "private-key" },
    );
  }
  if (context.containsConfiguredCredential?.(content)) {
    throw workspaceError(
      "TEAM_UNAUTHORIZED",
      "content for \"" + relative + "\" contains a configured credential; it is not written",
      { path: relative, reason: "credential-content" },
    );
  }
  const next = heuristicCredentialCounts(content);
  if (next.size === 0) return;
  const previous = current === undefined ? undefined : heuristicCredentialCounts(current);
  for (const [value, count] of next) {
    if (count <= (previous?.get(value) ?? 0)) continue;
    throw workspaceError(
      "TEAM_UNAUTHORIZED",
      "content for \"" + relative + "\" looks like it contains a hard-coded credential; it is not written",
      { path: relative, reason: "credential-content" },
    );
  }
}

/** Refuses to write through a hard link, which could reach outside the workspace. */
function assertNotHardLink(resolved: ResolvedWorkspacePath): void {
  if (resolved.stats !== null && resolved.stats.nlink > 1) {
    throw workspaceError(
      "TEAM_UNAUTHORIZED",
      "\"" + resolved.relative + "\" has " + resolved.stats.nlink +
        " hard links; linked files are not written",
      { path: resolved.relative, reason: "hard-link", links: resolved.stats.nlink },
    );
  }
}

/** Opens an existing file without truncating it until its identity is checked. */
function writeWorkspaceText(context: WorkspaceContext, original: ResolvedWorkspacePath, value: string): void {
  let fd: number | undefined;
  try {
    const resolved = resolveWorkspacePath(context, original.relative, "file", !original.exists);
    const expected = original.stats;
    if (resolved.exists !== original.exists || (expected !== null &&
      (resolved.stats?.dev !== expected.dev || resolved.stats.ino !== expected.ino))) {
      throw workspaceError("TEAM_UNAUTHORIZED", "The target changed before writing.", { path: original.relative });
    }
    const noFollow = WINDOWS ? 0 : nodeFs.constants.O_NOFOLLOW | nodeFs.constants.O_NONBLOCK;
    const create = expected === null ? nodeFs.constants.O_CREAT | nodeFs.constants.O_EXCL : 0;
    fd = nodeFs.openSync(resolved.absolute, nodeFs.constants.O_WRONLY | noFollow | create, 0o644);
    const stat = nodeFs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink > 1 || (expected !== null && (stat.dev !== expected.dev ||
      stat.ino !== expected.ino || stat.mtimeMs !== expected.mtimeMs || stat.ctimeMs !== expected.ctimeMs || stat.size !== expected.size))) {
      throw workspaceError("TEAM_UNAUTHORIZED", "The target is linked or changed while being opened.", { path: original.relative });
    }
    const checked = resolveWorkspacePath(context, original.relative, "file", false);
    if (checked.stats?.dev !== stat.dev || checked.stats.ino !== stat.ino) {
      throw workspaceError("TEAM_UNAUTHORIZED", "The target changed while being opened.", { path: original.relative });
    }
    nodeFs.ftruncateSync(fd, 0);
    nodeFs.writeFileSync(fd, value, "utf8");
  } catch (error) {
    throw mapFsError(error, "write", original.relative);
  } finally {
    if (fd !== undefined) nodeFs.closeSync(fd);
  }
}

function toolTextResult<T>(text: string, details: T): AgentToolResult<T> {
  return { content: [{ type: "text", text }], details };
}

function normalizeFailure(error: unknown): TeamError {
  if (error instanceof TeamError) return error;
  const reason = error instanceof Error ? error.message : String(error);
  return workspaceError("TEAM_INVALID_ARGUMENT", "workspace tool failed: " + reason, { reason });
}

/** Turns any failure into a redacted, model-visible error result. */
function toFailureResult(
  context: WorkspaceContext,
  error: unknown,
): AgentToolResult<WorkspaceToolFailure> {
  const failure = normalizeFailure(error);
  const message = context.redact(failure.message);
  const details: WorkspaceToolFailure = {
    error: { ...failure.details, code: failure.code, message },
  };
  return {
    content: [{ type: "text", text: "Error [" + failure.code + "]: " + message }],
    details,
    isError: true,
  };
}
interface ProcessSpec {
  readonly program: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  /** Raw bytes retained past maxOutputBytes solely to redact cross-boundary values. */
  readonly redactionOverlapBytes?: number;
  readonly signal?: AbortSignal;
}

interface ProcessOutcome {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly durationMs: number;
  readonly spawnError?: string;
}

/**
 * Keeps only the allow-listed, non-sensitive entries of the caller's environment.
 *
 * The allow-list keeps a child process usable while making sure model credentials never
 * reach it. Values are checked with the configured redactor as well, so an entry whose
 * value is itself a configured credential is dropped even when its name looks harmless.
 */
function sanitizedEnv(base: NodeJS.ProcessEnv, redact: Redactor): NodeJS.ProcessEnv {
  const safeKeys = new Set(SAFE_ENV_KEYS.map((key) => key.toLowerCase()));
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (typeof value !== "string") continue;
    const normalized = key.toLowerCase();
    if (!safeKeys.has(normalized)) continue;
    if (SENSITIVE_ENV_PATTERN.test(key)) continue;
    if (value.length > 0 && redact(value) !== value) continue;
    env[key] = value;
  }
  return env;
}

/**
 * Resolves a bare program name against the sanitized PATH.
 *
 * The name must not contain a path separator, so a workspace file can never be
 * executed by path. Only absolute PATH entries are searched, so a relative or empty
 * PATH entry can never resolve to a program inside the workspace. Windows command
 * shims are refused because running them needs a command shell; the caller is told to
 * invoke the underlying program instead.
 */
function resolveExecutable(program: string, env: NodeJS.ProcessEnv): string {
  if (!PROGRAM_NAME_PATTERN.test(program) || program.includes("/") || program.includes("\\\\")) {
    throw workspaceError(
      "TEAM_INVALID_ARGUMENT",
      "program must be a bare executable name without a path separator",
      { program, reason: "invalid-program" },
    );
  }
  const bare = program.toLowerCase().replace(/\.(?:exe|com|cmd|bat)$/u, "");
  if (SHELL_PROGRAMS.includes(bare)) {
    throw workspaceError(
      "TEAM_UNAUTHORIZED",
      "\"" + program + "\" is a shell or command interpreter; run_command takes a program and its arguments only",
      { program, reason: "shell-program" },
    );
  }
  const pathValue = env.PATH ?? env.Path ?? "";
  const directories = pathValue
    .split(path.delimiter)
    .filter((entry) => entry.length > 0 && path.isAbsolute(entry));
  const extensions = WINDOWS
    ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter((entry) => entry.length > 0)
    : [""];
  const hasExtension = path.extname(program).length > 0;
  for (const directory of directories) {
    for (const extension of extensions) {
      const candidateName = hasExtension ? program : program + extension;
      const candidate = path.join(directory, candidateName);
      let stats: nodeFs.Stats;
      try {
        stats = nodeFs.statSync(candidate);
      } catch {
        continue;
      }
      if (!stats.isFile()) continue;
      if (WINDOWS && WINDOWS_SHIM_PATTERN.test(candidate)) {
        throw workspaceError(
          "TEAM_UNAUTHORIZED",
          "run_command does not run the Windows command shim \"" + program +
            "\" because it requires a shell; invoke the underlying program instead",
          { program, reason: "windows-shim", path: candidate },
        );
      }
      return candidate;
    }
  }
  throw workspaceError("TEAM_INVALID_ARGUMENT", "program \"" + program + "\" was not found on PATH", {
    program,
    reason: "program-not-found",
  });
}

function killChildProcess(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (WINDOWS) {
    try {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        shell: false,
      });
      killer.on("error", () => undefined);
    } catch {
      // Fall through to the direct kill below.
    }
    try {
      child.kill();
    } catch {
      // The process is already gone.
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // The process is already gone.
    }
  }
}

/** Runs one program without a shell, bounded in time and in captured output. */
function runProcess(spec: ProcessSpec): Promise<ProcessOutcome> {
  return new Promise<ProcessOutcome>((resolve) => {
    const startedAt = Date.now();
    let child: ChildProcess;
    try {
      child = spawn(spec.program, [...spec.args], {
        cwd: spec.cwd,
        env: spec.env,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        detached: !WINDOWS,
      });
    } catch (error) {
      resolve({
        exitCode: null,
        signal: null,
        stdout: "",
        stderr: "",
        stdoutBytes: 0,
        stderrBytes: 0,
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
        aborted: false,
        durationMs: Date.now() - startedAt,
        spawnError: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const captureLimit = spec.maxOutputBytes + Math.max(0, spec.redactionOverlapBytes ?? 0);
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutKept = 0;
    let stderrKept = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let fallbackTimer: NodeJS.Timeout | undefined;

    const buildOutcome = (exitCode: number | null, signal: string | null): ProcessOutcome => ({
      exitCode,
      signal,
      stdout: Buffer.concat(stdoutChunks).toString("utf8"),
      stderr: Buffer.concat(stderrChunks).toString("utf8"),
      stdoutBytes,
      stderrBytes,
      stdoutTruncated,
      stderrTruncated,
      timedOut,
      aborted,
      durationMs: Date.now() - startedAt,
    });

    function onAbort(): void {
      aborted = true;
      terminate();
    }

    const terminate = (): void => {
      killChildProcess(child);
      if (fallbackTimer === undefined) {
        fallbackTimer = setTimeout(() => finish(buildOutcome(null, null)), 2_000);
      }
    };

    const finish = (outcome: ProcessOutcome): void => {
      if (settled) return;
      settled = true;
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
      if (fallbackTimer !== undefined) clearTimeout(fallbackTimer);
      spec.signal?.removeEventListener("abort", onAbort);
      resolve(outcome);
    };

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, spec.timeoutMs);
    spec.signal?.addEventListener("abort", onAbort);
    if (spec.signal?.aborted === true) onAbort();

    child.stdout?.on("data", (chunk: Buffer): void => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > spec.maxOutputBytes) stdoutTruncated = true;
      const remaining = captureLimit - stdoutKept;
      if (remaining <= 0) return;
      if (chunk.byteLength > remaining) {
        stdoutChunks.push(chunk.subarray(0, remaining));
        stdoutKept += remaining;
        return;
      }
      stdoutChunks.push(chunk);
      stdoutKept += chunk.byteLength;
    });
    child.stderr?.on("data", (chunk: Buffer): void => {
      stderrBytes += chunk.byteLength;
      if (stderrBytes > spec.maxOutputBytes) stderrTruncated = true;
      const remaining = captureLimit - stderrKept;
      if (remaining <= 0) return;
      if (chunk.byteLength > remaining) {
        stderrChunks.push(chunk.subarray(0, remaining));
        stderrKept += remaining;
        return;
      }
      stderrChunks.push(chunk);
      stderrKept += chunk.byteLength;
    });
    child.on("close", (code, signal) => {
      finish(buildOutcome(code ?? null, typeof signal === "string" ? signal : null));
    });
    child.on("error", (error: Error) => {
      finish({ ...buildOutcome(null, null), spawnError: error.message });
    });
  });
}

/**
 * Trims already-redacted command output to the public byte budget. If the byte cut
 * would bisect a "[redacted]" token, keep the whole token and make room for it by
 * trimming the prefix; the result never exceeds the budget or ends in a partial token.
 */
function clipRedactedCommandOutput(text: string): string {
  const token = "[redacted]";
  let limit = MAX_COMMAND_OUTPUT_BYTES;
  let current = text;
  let suffix = "";
  for (;;) {
    const buffer = Buffer.from(current, "utf8");
    if (buffer.byteLength <= limit) return current + suffix;
    let end = limit;
    while (end > 0 && ((buffer[end] ?? 0) & 0xc0) === 0x80) end -= 1;
    const clipped = buffer.subarray(0, end).toString("utf8");
    let split = 0;
    for (let prefix = Math.min(token.length - 1, clipped.length); prefix > 0; prefix -= 1) {
      if (clipped.endsWith(token.slice(0, prefix)) && current.startsWith(token.slice(prefix), clipped.length)) {
        split = prefix;
        break;
      }
    }
    if (split === 0) return clipped + suffix;
    current = clipped.slice(0, clipped.length - split);
    suffix = token + suffix;
    limit -= Buffer.byteLength(token);
  }
}

/**
 * Redacts truncated command output and clips it to the public byte budget. When the
 * raw capture reached the extra overlap window, its final tail may start a credential
 * whose other half was never captured (for example after earlier redactions shrink
 * the visible prefix enough to include that tail). Only emit a stable redacted prefix
 * of the safe window, leaving one maximum-length credential of lookahead.
 */
function redactTruncatedCommandOutput(context: WorkspaceContext, raw: string, totalBytes: number): string {
  const redacted = context.redact(raw);
  const captureLimit = MAX_COMMAND_OUTPUT_BYTES + COMMAND_REDACTION_OVERLAP_BYTES;
  if (totalBytes < captureLimit) return clipRedactedCommandOutput(redacted);
  let safeEnd = Math.max(0, raw.length - COMMAND_REDACTION_BOUNDARY_UNITS);
  if (
    safeEnd > 0 &&
    safeEnd < raw.length &&
    raw.charCodeAt(safeEnd - 1) >= 0xd800 &&
    raw.charCodeAt(safeEnd - 1) <= 0xdbff &&
    raw.charCodeAt(safeEnd) >= 0xdc00 &&
    raw.charCodeAt(safeEnd) <= 0xdfff
  ) {
    safeEnd -= 1;
  }
  const safeRedacted = context.redact(raw.slice(0, safeEnd));
  if (redacted.startsWith(safeRedacted)) return clipRedactedCommandOutput(safeRedacted);
  let common = 0;
  while (common < safeRedacted.length && common < redacted.length && safeRedacted[common] === redacted[common]) common += 1;
  return clipRedactedCommandOutput(safeRedacted.slice(0, common));
}

function formatCommandText(
  context: WorkspaceContext,
  program: string,
  args: readonly string[],
  cwdRelative: string,
  outcome: ProcessOutcome,
): string {
  const lines: string[] = [];
  lines.push("program: " + context.redact(program));
  lines.push("args: " + context.redact(JSON.stringify(args)));
  lines.push("cwd: " + cwdRelative);
  lines.push("exit_code: " + (outcome.exitCode === null ? "none" : String(outcome.exitCode)));
  lines.push("duration_ms: " + String(outcome.durationMs));
  if (outcome.timedOut) lines.push("timed_out: true");
  if (outcome.aborted) lines.push("aborted: true");
  if (outcome.signal !== null) lines.push("signal: " + outcome.signal);
  if (outcome.spawnError !== undefined) lines.push("spawn_error: " + context.redact(outcome.spawnError));
  lines.push("");
  lines.push("stdout:");
  const stdout = outcome.stdoutTruncated
    ? redactTruncatedCommandOutput(context, outcome.stdout, outcome.stdoutBytes)
    : context.redact(outcome.stdout);
  lines.push(stdout.length > 0 ? stdout : "(empty)");
  if (outcome.stdoutTruncated) lines.push(TRUNCATION_MARKER);
  lines.push("");
  lines.push("stderr:");
  const stderr = outcome.stderrTruncated
    ? redactTruncatedCommandOutput(context, outcome.stderr, outcome.stderrBytes)
    : context.redact(outcome.stderr);
  lines.push(stderr.length > 0 ? stderr : "(empty)");
  if (outcome.stderrTruncated) lines.push(TRUNCATION_MARKER);
  return lines.join("\n");
}
const READ_FILE_PARAMETERS = {
  type: "object",
  properties: {
    path: {
      type: "string",
      description: "Workspace-relative path of the file to read, using forward slashes.",
    },
    offset: {
      type: "integer",
      minimum: 1,
      description: "1-based first line to return. Defaults to 1.",
    },
    limit: {
      type: "integer",
      minimum: 1,
      maximum: MAX_READ_LINES,
      description: "Maximum number of lines to return. Defaults to " + DEFAULT_READ_LINES + ".",
    },
  },
  required: ["path"],
  additionalProperties: false,
} as const;

const WRITE_FILE_PARAMETERS = {
  type: "object",
  properties: {
    path: {
      type: "string",
      description: "Workspace-relative path of the file to write, using forward slashes.",
    },
    content: {
      type: "string",
      description: "Complete UTF-8 text content of the file. Credentials are refused.",
    },
  },
  required: ["path", "content"],
  additionalProperties: false,
} as const;

const EDIT_FILE_PARAMETERS = {
  type: "object",
  properties: {
    path: {
      type: "string",
      description: "Workspace-relative path of the file to edit, using forward slashes.",
    },
    old_text: {
      type: "string",
      description: "Exact literal text to replace, including whitespace and line endings.",
    },
    new_text: {
      type: "string",
      description: "Replacement text. Pass an empty string to delete the matched text.",
    },
    replace_all: {
      type: "boolean",
      description: "Replace every occurrence instead of requiring a unique match.",
    },
  },
  required: ["path", "old_text", "new_text"],
  additionalProperties: false,
} as const;

const RUN_COMMAND_PARAMETERS = {
  type: "object",
  properties: {
    program: {
      type: "string",
      description:
        "Bare executable name resolved on PATH (for example \"node\" or \"git\"). " +
        "Path separators and shells are refused.",
    },
    args: {
      type: "array",
      items: { type: "string" },
      description: "Arguments passed to the program verbatim. No shell quoting or expansion happens.",
    },
    cwd: {
      type: "string",
      description: "Workspace-relative directory to run in. Defaults to the workspace root.",
    },
    timeout_ms: {
      type: "integer",
      minimum: MIN_COMMAND_TIMEOUT_MS,
      maximum: COMMAND_TIMEOUT_MS,
      description: "Deadline in milliseconds. Capped at " + COMMAND_TIMEOUT_MS + ".",
    },
  },
  required: ["program"],
  additionalProperties: false,
} as const;

function createReadFileTool(context: WorkspaceContext): WorkspaceTool {
  return {
    name: "read_file",
    label: "Read workspace file",
    description:
      "Reads a UTF-8 text file from the workspace and returns its text. " +
      "Paths are workspace-relative; absolute paths, parent traversal, symbolic links, " +
      "binary files and agent state or version-control paths are refused. " +
      "Only the spilled tool outputs written under this board's spill directory may be read " +
      "from the protected state area. " +
      "Long files are windowed with offset and limit and the output is truncated at " +
      MAX_READ_BYTES + " bytes with a truncation marker.",
    parameters: READ_FILE_PARAMETERS,
    execute: async (_toolCallId, params) => {
      try {
        const record = asArgumentRecord(params, "read_file");
        rejectUnknownArguments(record, ["path", "offset", "limit"], "read_file");
        const pathArgument = requireStringArgument(record, "path", "read_file", MAX_PATH_LENGTH);
        const offset = optionalIntegerArgument(record, "offset", "read_file", 1, Number.MAX_SAFE_INTEGER) ?? 1;
        const limit = optionalIntegerArgument(record, "limit", "read_file", 1, MAX_READ_LINES) ?? DEFAULT_READ_LINES;
        const resolved = resolveWorkspacePath(context, pathArgument, "file", false, { allowSpillRead: true });
        const text = readWorkspaceText(resolved);
        const lines = text.split(/\r?\n/u);
        const totalLines = lines.length;
        // Redact the whole normalized file before slicing so cross-line patterns keep their context.
        const redactedLines = context.redact(lines.join("\n")).split("\n");
        if (redactedLines.length !== totalLines) {
          throw workspaceError(
            "TEAM_INVALID_ARGUMENT",
            "redaction changed the line count of \"" + resolved.relative + "\" from " + totalLines +
              " to " + redactedLines.length + "; read_file cannot map line numbers safely",
            {
              path: resolved.relative,
              reason: "redaction-line-mismatch",
              total_lines: totalLines,
              redacted_lines: redactedLines.length,
            },
          );
        }
        if (offset > totalLines) {
          return toolTextResult(
            "[no content: line " + offset + " is past the end of " + totalLines + " lines]",
            {
              path: resolved.relative,
              start_line: offset,
              end_line: offset - 1,
              total_lines: totalLines,
              bytes_read: 0,
              truncated: false,
            },
          );
        }
        const windowEnd = Math.min(totalLines, offset - 1 + limit);
        const windowLines = redactedLines.slice(offset - 1, windowEnd);
        const joined = windowLines.join("\n");
        const joinedBytes = Buffer.byteLength(joined, "utf8");
        if (windowEnd === totalLines && joinedBytes <= MAX_READ_BYTES) {
          return toolTextResult(joined, {
            path: resolved.relative,
            start_line: offset,
            end_line: windowEnd,
            total_lines: totalLines,
            bytes_read: joinedBytes,
            truncated: false,
          });
        }
        // Truncated pages reserve marker bytes and return only complete lines.
        const contentBudget = MAX_READ_BYTES - Buffer.byteLength(TRUNCATION_MARKER, "utf8");
        const selectedLines: string[] = [];
        let usedBytes = 0;
        for (const line of windowLines) {
          const lineBytes = Buffer.byteLength(line, "utf8");
          const addition = selectedLines.length === 0 ? lineBytes : 1 + lineBytes;
          if (usedBytes + addition > contentBudget) break;
          selectedLines.push(line);
          usedBytes += addition;
        }
        if (selectedLines.length === 0) {
          const firstLineBytes = Buffer.byteLength(windowLines[0] ?? "", "utf8");
          throw workspaceError(
            "TEAM_INVALID_ARGUMENT",
            "line " + offset + " of \"" + resolved.relative + "\" is " + firstLineBytes +
              " bytes; it cannot be returned within the " + MAX_READ_BYTES + "-byte read_file page limit",
            {
              path: resolved.relative,
              reason: "line-too-large",
              line: offset,
              line_bytes: firstLineBytes,
              limit_bytes: MAX_READ_BYTES,
            },
          );
        }
        const endLine = offset + selectedLines.length - 1;
        const body = selectedLines.join("\n") + TRUNCATION_MARKER;
        return toolTextResult(body, {
          path: resolved.relative,
          start_line: offset,
          end_line: endLine,
          total_lines: totalLines,
          bytes_read: Buffer.byteLength(body, "utf8"),
          truncated: true,
        });
      } catch (error) {
        return toFailureResult(context, error);
      }
    },
  };
}

function createWriteFileTool(context: WorkspaceContext): WorkspaceTool {
  return {
    name: "write_file",
    label: "Write workspace file",
    description:
      "Writes a complete UTF-8 text file inside the workspace, creating parent directories. " +
      "Content that contains a configured credential, a private key or a likely hard-coded credential is refused. " +
      "Absolute paths, parent traversal, symbolic links, hard-linked files and protected " +
      "state, config or version-control paths are refused.",
    parameters: WRITE_FILE_PARAMETERS,
    execute: async (_toolCallId, params) => {
      try {
        const record = asArgumentRecord(params, "write_file");
        rejectUnknownArguments(record, ["path", "content"], "write_file");
        const pathArgument = requireStringArgument(record, "path", "write_file", MAX_PATH_LENGTH);
        const content = requireStringArgument(record, "content", "write_file", MAX_WRITE_BYTES);
        const byteLength = Buffer.byteLength(content, "utf8");
        if (byteLength > MAX_WRITE_BYTES) {
          throw workspaceError(
            "TEAM_INVALID_ARGUMENT",
            "content is " + byteLength + " bytes; write_file accepts at most " + MAX_WRITE_BYTES + " bytes",
            { field: "content", reason: "too-large", size: byteLength },
          );
        }
        const resolved = resolveWorkspacePath(context, pathArgument, "file", true);
        await assertWriteScopeAllows(context, resolved);
        assertNotHardLink(resolved);
        assertWritableContent(context, content, resolved.relative);
        try {
          nodeFs.mkdirSync(path.dirname(resolved.absolute), { recursive: true });
        } catch (error) {
          throw mapFsError(error, "create the parent directory of", resolved.relative);
        }
        writeWorkspaceText(context, resolved, content);
        const created = !resolved.exists;
        return toolTextResult(
          (created ? "Created " : "Updated ") + resolved.relative + " (" + byteLength + " bytes)",
          { path: resolved.relative, bytes_written: byteLength, created },
        );
      } catch (error) {
        return toFailureResult(context, error);
      }
    },
  };
}

function createEditFileTool(context: WorkspaceContext): WorkspaceTool {
  return {
    name: "edit_file",
    label: "Edit workspace file",
    description:
      "Replaces exact literal text in one existing UTF-8 workspace file. " +
      "old_text must match exactly once unless replace_all is true; there are no regular " +
      "expressions and no fuzzy matching. The resulting file cannot contain a configured " +
      "credential or private key, or add a likely hard-coded credential.",
    parameters: EDIT_FILE_PARAMETERS,
    execute: async (_toolCallId, params) => {
      try {
        const record = asArgumentRecord(params, "edit_file");
        rejectUnknownArguments(record, ["path", "old_text", "new_text", "replace_all"], "edit_file");
        const pathArgument = requireStringArgument(record, "path", "edit_file", MAX_PATH_LENGTH);
        const oldText = requireStringArgument(record, "old_text", "edit_file", MAX_WRITE_BYTES);
        const newText = requireStringArgument(record, "new_text", "edit_file", MAX_WRITE_BYTES);
        const replaceAll = optionalBooleanArgument(record, "replace_all", "edit_file") ?? false;
        if (oldText.length === 0) {
          throw workspaceError("TEAM_INVALID_ARGUMENT", "old_text must not be empty", {
            tool: "edit_file",
            argument: "old_text",
          });
        }
        const resolved = resolveWorkspacePath(context, pathArgument, "file", false);
        await assertWriteScopeAllows(context, resolved);
        assertNotHardLink(resolved);
        const current = readWorkspaceText(resolved);
        const currentBytes = Buffer.byteLength(current, "utf8");
        if (currentBytes > MAX_WRITE_BYTES) {
          throw workspaceError(
            "TEAM_INVALID_ARGUMENT",
            "\"" + resolved.relative + "\" is " + currentBytes + " bytes; edit_file handles at most " +
              MAX_WRITE_BYTES + " bytes",
            { path: resolved.relative, reason: "too-large", size: currentBytes },
          );
        }
        const parts = current.split(oldText);
        const matches = parts.length - 1;
        if (matches === 0) {
          throw workspaceError(
            "TEAM_INVALID_ARGUMENT",
            "old_text does not occur in \"" + resolved.relative + "\"",
            { path: resolved.relative, reason: "no-match" },
          );
        }
        if (matches > 1 && !replaceAll) {
          throw workspaceError(
            "TEAM_INVALID_ARGUMENT",
            "old_text occurs " + matches + " times in \"" + resolved.relative +
              "\"; pass replace_all: true or include more context",
            { path: resolved.relative, reason: "ambiguous-match", matches },
          );
        }
        const replacements = replaceAll ? matches : 1;
        if (current.length + replacements * (newText.length - oldText.length) > MAX_WRITE_BYTES) {
          throw workspaceError("TEAM_INVALID_ARGUMENT", "The edited file would exceed the write size limit.",
            { path: resolved.relative, reason: "too-large" });
        }
        const firstMatch = current.indexOf(oldText);
        const next = replaceAll ? parts.join(newText)
          : current.slice(0, firstMatch) + newText + current.slice(firstMatch + oldText.length);
        const nextBytes = Buffer.byteLength(next, "utf8");
        if (nextBytes > MAX_WRITE_BYTES) {
          throw workspaceError(
            "TEAM_INVALID_ARGUMENT",
            "the edited file would be " + nextBytes + " bytes; edit_file handles at most " +
              MAX_WRITE_BYTES + " bytes",
            { path: resolved.relative, reason: "too-large", size: nextBytes },
          );
        }
        assertWritableContent(context, next, resolved.relative, current);
        writeWorkspaceText(context, resolved, next);
        return toolTextResult(
          "Edited " + resolved.relative + " (" + (replaceAll ? matches : 1) + " replacement" +
            ((replaceAll ? matches : 1) === 1 ? "" : "s") + ")",
          { path: resolved.relative, replacements: replaceAll ? matches : 1, bytes_written: nextBytes },
        );
      } catch (error) {
        return toFailureResult(context, error);
      }
    },
  };
}

function createRunCommandTool(context: WorkspaceContext): WorkspaceTool {
  return {
    name: "run_command",
    label: "Run workspace command",
    description:
      "Runs one program inside the workspace without a shell and returns its exit code and " +
      "bounded stdout and stderr. The working directory is forced inside the workspace, the " +
      "deadline is " + COMMAND_TIMEOUT_MS + " ms, and the child environment is reduced to a " +
      "small allow-list that never contains model credentials. Shells, Windows command shims " +
      "and programs given by path are refused. This is not an operating-system sandbox: the " +
      "program keeps the permissions of the agent process, so only trusted workspaces and " +
      "models may enable this tool.",
    parameters: RUN_COMMAND_PARAMETERS,
    execute: async (_toolCallId, params, signal) => {
      try {
        const record = asArgumentRecord(params, "run_command");
        rejectUnknownArguments(record, ["program", "args", "cwd", "timeout_ms"], "run_command");
        const program = requireStringArgument(record, "program", "run_command", MAX_COMMAND_ARG_LENGTH);
        const args = optionalStringArrayArgument(record, "args", "run_command");
        const cwdArgument = optionalStringArgument(record, "cwd", "run_command", MAX_PATH_LENGTH);
        if ([program, cwdArgument ?? "", ...args].some((value) => context.redact(value) !== value)) {
          throw workspaceError("TEAM_UNAUTHORIZED", "A command argument contains credential-like text.",
            { reason: "credential-argument" });
        }
        const timeoutArgument = optionalIntegerArgument(
          record,
          "timeout_ms",
          "run_command",
          MIN_COMMAND_TIMEOUT_MS,
          COMMAND_TIMEOUT_MS,
        );
        const rootReal = workspaceRootReal(context);
        const cwd =
          cwdArgument === undefined
            ? rootReal
            : resolveWorkspacePath(context, cwdArgument, "directory", false).absolute;
        const env = sanitizedEnv(context.baseEnv, context.redact);
        const executable = resolveExecutable(program, env);
        const timeoutMs = Math.min(timeoutArgument ?? context.commandTimeoutMs, COMMAND_TIMEOUT_MS);
        const outcome = await runProcess({
          program: executable,
          args,
          cwd,
          env,
          timeoutMs,
          signal,
          maxOutputBytes: MAX_COMMAND_OUTPUT_BYTES,
          redactionOverlapBytes: COMMAND_REDACTION_OVERLAP_BYTES,
        });
        const cwdRelative = toWorkspaceRelative(rootReal, cwd);
        const text = formatCommandText(context, program, args, cwdRelative, outcome);
        const failed =
          outcome.spawnError !== undefined ||
          outcome.timedOut ||
          outcome.aborted ||
          outcome.exitCode !== 0;
        return {
          content: [{ type: "text", text }],
          details: {
            program,
            args,
            cwd: cwdRelative,
            exit_code: outcome.exitCode,
            signal: outcome.signal,
            timed_out: outcome.timedOut,
            aborted: outcome.aborted,
            duration_ms: outcome.durationMs,
            stdout_bytes: outcome.stdoutBytes,
            stderr_bytes: outcome.stderrBytes,
            stdout_truncated: outcome.stdoutTruncated,
            stderr_truncated: outcome.stderrTruncated,
          },
          isError: failed,
        };
      } catch (error) {
        return toFailureResult(context, error);
      }
    },
  };
}

/**
 * Builds the workspace tool set for one external member.
 *
 * Only the tools named in allowedTools are mounted; every other name is absent from the
 * returned array, so an unauthorized tool cannot be called at all. run_command is mounted
 * only when the caller explicitly lists it, because it runs a real child process.
 *
 * The factory is side-effect free: it validates its options and resolves nothing on disk
 * until a tool actually executes.
 */
export function createWorkspaceTools(options: WorkspaceToolsOptions): WorkspaceTool[] {
  const { context, allowedTools } = createContext(options);
  const factories = {
    read_file: createReadFileTool,
    edit_file: createEditFileTool,
    write_file: createWriteFileTool,
    run_command: createRunCommandTool,
  } as const;
  const tools: WorkspaceTool[] = [];
  for (const [name, factory] of Object.entries(factories)) {
    if (!allowedTools.has(name as keyof typeof factories)) continue;
    const tool = factory(context);
    tools.push({ ...tool, execute: async (id, params, signal, onUpdate) => {
      const result = signal?.aborted
        ? toFailureResult(context, workspaceError("TEAM_INVALID_ARGUMENT", "The tool call was aborted.", { reason: "aborted" }))
        : await tool.execute(id, params, signal, onUpdate);
      // Tool details can contain a path, command argument or nested diagnostic.
      // Apply the same redaction as the model-visible text, including errors.
      return redactValue(result, context.redact) as AgentToolResult<WorkspaceToolDetails>;
    } });
  }
  return tools;
}
const MEMBER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/u;

/** Options accepted by prepareWorkspace. Unknown keys are rejected. */
export interface PrepareWorkspaceOptions {
  /** Workspace the member works in. */
  workspaceRoot: string;
  /** "inherit" shares the workspace; "worktree" adds a detached git worktree. */
  mode: "inherit" | "worktree";
  /** External member id, used to name the worktree directory. */
  memberId: string;
  /** Redactor applied to every message this function produces. */
  redact: Redactor;
  /** Optional abort signal; an aborted preparation removes what it created. */
  signal?: AbortSignal;
  /** Environment used to locate git and select the managed worktree root. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Deadline for each git invocation. Defaults to COMMAND_TIMEOUT_MS. */
  timeoutMs?: number;
}

/** A prepared working directory plus the only supported way to dispose of it. */
export interface PreparedWorkspace {
  /** Absolute, real path the member's tools are confined to. */
  path: string;
  /** Removes the worktree when it is clean; reports a warning when it is kept. */
  cleanup(): Promise<PreparedWorkspaceCleanup>;
}

/** Outcome of disposing a prepared workspace. */
export interface PreparedWorkspaceCleanup {
  /** True when the created worktree no longer exists. */
  removed: boolean;
  /** Human-readable reason the worktree was kept, when removed is false. */
  warning?: string;
}

const PREPARE_OPTION_KEYS: readonly string[] = [
  "workspaceRoot",
  "mode",
  "memberId",
  "redact",
  "signal",
  "env",
  "timeoutMs",
];

function assertNotAborted(signal: AbortSignal | undefined, stage: string): void {
  if (signal?.aborted !== true) return;
  throw workspaceError(
    "TEAM_INVALID_ARGUMENT",
    "workspace preparation was aborted during " + stage,
    { reason: "aborted", stage },
  );
}

/** Runs git with optional `-c key=value` configuration applied before the subcommand. */
async function runGit(
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  config: readonly string[] = [],
): Promise<ProcessOutcome> {
  const executable = resolveExecutable("git", env);
  const configArgs: string[] = [];
  for (const entry of config) configArgs.push("-c", entry);
  return runProcess({
    program: executable,
    args: [...configArgs, ...args],
    cwd,
    env,
    timeoutMs,
    signal,
    maxOutputBytes: MAX_COMMAND_OUTPUT_BYTES,
  });
}

/** Resolves the managed worktree root without creating it. */
export function resolveManagedWorktreeRoot(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform): string {
  return resolveManagedWorktreeLocation(env, platform).root;
}

function invalidWorktreeRoot(message: string): TeamError {
  return workspaceError("TEAM_INVALID_ARGUMENT", message, { reason: "invalid-worktree-root" });
}

function ensureManagedWorktreeRoot(rootReal: string, env: NodeJS.ProcessEnv): string {
  const { root, dedicated } = resolveManagedWorktreeLocation(env);
  const baseRoot = path.resolve(root);
  // Native realpaths expand Windows short names; path.relative is case-insensitive on Windows.
  const workspaceReal = nodeFs.realpathSync.native(rootReal);
  const assertOutsideWorkspace = (candidate: string): void => {
    if (isInsideWorkspace(workspaceReal, candidate)) {
      throw invalidWorktreeRoot("the managed worktree root must not be the workspace or a directory inside it");
    }
  };
  if (dedicated && nodeFs.lstatSync(baseRoot, { throwIfNoEntry: false }) === undefined) {
    // Check the projected location before mkdir, even through aliased parents, so
    // rejecting a root inside the repository leaves no directories behind.
    let ancestor = path.dirname(baseRoot);
    while (nodeFs.lstatSync(ancestor, { throwIfNoEntry: false }) === undefined) {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw invalidWorktreeRoot("the managed worktree root has no existing parent");
      ancestor = parent;
    }
    const projected = path.join(nodeFs.realpathSync.native(ancestor), path.relative(ancestor, baseRoot));
    assertOutsideWorkspace(projected);
    nodeFs.mkdirSync(projected, { recursive: true, mode: 0o700 });
  }
  const stats = nodeFs.lstatSync(baseRoot);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw invalidWorktreeRoot("the managed worktree root must be a real directory, not a symlink or junction");
  }
  const baseRootReal = nodeFs.realpathSync.native(baseRoot);
  if (dedicated && path.relative(nodeFs.realpathSync.native(path.dirname(baseRoot)), path.dirname(baseRootReal)) !== "") {
    throw invalidWorktreeRoot("the managed worktree root resolved outside its expected parent");
  }
  assertOutsideWorkspace(baseRootReal);
  return baseRootReal;
}

/** Removes one of the directories this module created when it is empty. */
function removeQuietly(directory: string): void {
  try {
    nodeFs.rmdirSync(directory);
  } catch {
    // The directory is already gone or still holds entries; leaving it is harmless.
  }
}

/** Confirms that a directory holds a git repository (a .git entry, file or directory). */
function assertGitRepository(rootReal: string): void {
  const dotGit = path.join(rootReal, ".git");
  let stats: nodeFs.Stats;
  try {
    stats = nodeFs.lstatSync(dotGit);
  } catch (error) {
    if (isNotFoundError(error)) {
      throw workspaceError(
        "TEAM_INVALID_ARGUMENT",
        "worktree mode needs a git repository, but the workspace has no .git entry",
        { reason: "not-a-git-repository" },
      );
    }
    throw mapFsError(error, "inspect", ".git");
  }
  if (!stats.isDirectory() && !stats.isFile()) {
    throw workspaceError(
      "TEAM_INVALID_ARGUMENT",
      "worktree mode needs a git repository, but .git is not a file or directory",
      { reason: "not-a-git-repository" },
    );
  }
}

/**
 * Prepares the working directory for one external member.
 *
 * In "inherit" mode the member works directly in the workspace and cleanup is a no-op.
 * In "worktree" mode a detached git worktree is added under a fresh temporary directory,
 * so the member gets an isolated checkout without touching the caller's branch.
 *
 * Cleanup is deliberately conservative and never loses work. The worktree is removed only
 * when every one of these holds: `git status --porcelain` is empty, no merge/rebase/
 * cherry-pick/bisect is in progress, and HEAD still points at the commit recorded right
 * after creation and is an ancestor of the current workspace HEAD. No forced
 * removal, no pruning of other worktrees, and no merge is ever performed.
 *
 * Automated git calls in this module run with an empty `core.hooksPath`, so repository
 * hooks (notably post-checkout) do not execute as an implicit side effect. This is not an
 * OS sandbox: a trusted workspace is still assumed.
 */
export async function prepareWorkspace(options: PrepareWorkspaceOptions): Promise<PreparedWorkspace> {
  if (typeof options !== "object" || options === null) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "prepareWorkspace options must be an object", {
      field: "options",
    });
  }
  const record = options as unknown as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!PREPARE_OPTION_KEYS.includes(key)) {
      throw workspaceError(
        "TEAM_INVALID_ARGUMENT",
        "prepareWorkspace does not accept the option \"" + key + "\"",
        { option: key, allowed: PREPARE_OPTION_KEYS.join(", ") },
      );
    }
  }
  if (typeof options.workspaceRoot !== "string" || options.workspaceRoot.length === 0) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "workspaceRoot must be a non-empty string", {
      field: "workspaceRoot",
    });
  }
  if (options.mode !== "inherit" && options.mode !== "worktree") {
    throw workspaceError(
      "TEAM_INVALID_ARGUMENT",
      "mode must be \"inherit\" or \"worktree\"",
      { field: "mode", value: String(options.mode) },
    );
  }
  if (typeof options.memberId !== "string" || !MEMBER_ID_PATTERN.test(options.memberId)) {
    throw workspaceError(
      "TEAM_INVALID_ARGUMENT",
      "memberId must be 1-64 characters of letters, digits, dot, dash, colon or underscore",
      { field: "memberId" },
    );
  }
  const memberSlug = options.memberId.replace(/[^A-Za-z0-9._-]/gu, "-");
  if (typeof options.redact !== "function") {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "redact must be a function", { field: "redact" });
  }
  const redact = options.redact;
  const timeoutMs = normalizeCommandTimeout(options.timeoutMs);
  const baseEnv: NodeJS.ProcessEnv = options.env === undefined ? process.env : options.env;
  const env = sanitizedEnv(baseEnv, redact);
  const signal = options.signal;
  let rootReal: string;
  try {
    rootReal = nodeFs.realpathSync(path.resolve(options.workspaceRoot));
  } catch (error) {
    throw mapFsError(error, "open the workspace root", options.workspaceRoot);
  }
  const rootStats = nodeFs.statSync(rootReal);
  if (!rootStats.isDirectory()) {
    throw workspaceError("TEAM_INVALID_ARGUMENT", "workspace root is not a directory", {
      workspace_root: options.workspaceRoot,
    });
  }
  assertNotAborted(signal, "resolve");
  if (options.mode === "inherit") {
    return {
      path: rootReal,
      cleanup: async (): Promise<PreparedWorkspaceCleanup> => ({ removed: false }),
    };
  }
  assertGitRepository(rootReal);
  let baseReal: string;
  try {
    const baseRootReal = ensureManagedWorktreeRoot(rootReal, baseEnv);
    const baseDir = nodeFs.mkdtempSync(path.join(baseRootReal, "agent-team-" + memberSlug + "-"));
    const stats = nodeFs.lstatSync(baseDir);
    baseReal = nodeFs.realpathSync.native(baseDir);
    if (!stats.isDirectory() || stats.isSymbolicLink() || path.relative(baseDir, baseReal) !== "") {
      throw invalidWorktreeRoot("the new worktree directory resolved to an unexpected location");
    }
  } catch (error) {
    throw mapFsError(error, "create a managed worktree directory for", options.memberId);
  }
  const worktreePath = path.join(baseReal, "worktree");
  const hooksDir = path.join(baseReal, "hooks");
  try {
    nodeFs.mkdirSync(hooksDir);
  } catch (error) {
    throw mapFsError(error, "create a hooks directory for", options.memberId);
  }
  // Automated git calls run with an empty hooks directory, disabled custom filters,
  // and GIT_NO_LAZY_FETCH=1 so checkout never runs implicit scripts or pulls remote blobs.
  const worktreeEnv: NodeJS.ProcessEnv = {
    ...env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1",
  };
  const gitConfig: readonly string[] = [
    "core.hooksPath=" + hooksDir.replace(/\\/gu, "/"),
    "core.fsmonitor=false",
    "filter.lfs.smudge=",
    "filter.lfs.clean=",
    "filter.lfs.process=",
  ];
  const git = (
    args: readonly string[],
    cwd: string,
    abortSignal: AbortSignal | undefined,
  ): Promise<ProcessOutcome> => runGit(args, cwd, worktreeEnv, timeoutMs, abortSignal, gitConfig);
  try {
    const add = await git(["worktree", "add", "--detach", worktreePath, "HEAD"], rootReal, signal);
    if (add.aborted) assertNotAborted(signal, "create the worktree");
    if (add.spawnError !== undefined || add.exitCode !== 0 || add.timedOut) {
      const reason = add.spawnError ?? (add.timedOut ? "git worktree add timed out" : redact(add.stderr.trim()));
      throw workspaceError("TEAM_INVALID_ARGUMENT", "could not create the git worktree: " + reason, {
        reason: "worktree-failed",
      });
    }
    const worktreeReal = nodeFs.realpathSync(worktreePath);
    if (worktreeReal === rootReal || path.relative(worktreePath, worktreeReal) !== ""
      || !nodeFs.lstatSync(worktreePath).isDirectory()) {
      throw workspaceError("TEAM_UNAUTHORIZED", "the new worktree resolved to an unexpected location", {
        reason: "worktree-outside-temp",
      });
    }
    const cleanup = await registerMemberWorktree(rootReal, worktreeReal, async (cwd, args) => {
      const result = await git(args, cwd, undefined);
      return result.spawnError === undefined && !result.timedOut && !result.aborted
        && !result.stdoutTruncated && result.exitCode === 0 ? result.stdout : null;
    });
    if (signal?.aborted) {
      await cleanup();
      assertNotAborted(signal, "register the worktree");
    }
    return { path: worktreeReal, cleanup };
  } catch (error) {
    // Failed registration is not proof of ownership or a clean checkout. Leave
    // uncertain worktrees intact, removing only empty directories we created.
    removeQuietly(hooksDir);
    removeQuietly(baseReal);
    throw error instanceof TeamError
      ? error
      : workspaceError("TEAM_INVALID_ARGUMENT", "could not create or register the git worktree", {
          reason: error instanceof Error ? redact(error.message) : "unknown",
        });
  }
}
