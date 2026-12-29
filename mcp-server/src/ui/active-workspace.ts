import { realpathSync, statSync } from "node:fs";
import os from "node:os";
import { basename, dirname, isAbsolute, posix, relative, resolve, sep, win32 } from "node:path";
import { ConfigFiles, isJsonObject } from "../state-files.js";
import { TeamError } from "../types.js";

const WORKTREE_ROOT_ENV = "AGENT_TEAM_WORKTREE_ROOT";

function readRootEnv(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  let value = env[name];
  if (value === undefined && platform === "win32") {
    const key = Object.keys(env).find((key) => key.toUpperCase() === name && env[key] !== undefined);
    if (key !== undefined) value = env[key];
  }
  return value?.trim() || undefined;
}

function isFullyQualifiedRoot(root: string, platform: NodeJS.Platform): boolean {
  return !root.includes("\0") && (platform === "win32"
    // Reject drive-relative, current-drive-rooted and device namespace paths. UNC needs a share.
    ? /^(?:[a-z]:[\\/]|[\\/]{2}[^?.\\/][^\\/]*[\\/][^\\/]+(?:[\\/]|$))/iu.test(root)
    : posix.isAbsolute(root));
}

function configuredWorktreeRoot(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  const root = readRootEnv(env, WORKTREE_ROOT_ENV, platform);
  if (root !== undefined && !isFullyQualifiedRoot(root, platform)) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", `${WORKTREE_ROOT_ENV} must be a fully qualified absolute directory path`, {
      reason: "invalid-worktree-root",
    });
  }
  return root;
}

function defaultDedicatedWorktreeRoot(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  if (platform !== "win32") return undefined;
  const local = readRootEnv(env, "LOCALAPPDATA", platform);
  if (local && isFullyQualifiedRoot(local, platform)) return win32.join(local, "agent-team-wt");
  const profile = readRootEnv(env, "USERPROFILE", platform);
  if (profile && isFullyQualifiedRoot(profile, platform)) return win32.join(profile, "AppData", "Local", "agent-team-wt");
  let home: string;
  try { home = os.homedir(); } catch { return undefined; }
  if (!isFullyQualifiedRoot(home, platform)) return undefined;
  // Outside a standard profile, use the home itself rather than inventing AppData.
  const inferredLocal = win32.join(home, "AppData", "Local");
  try {
    if (statSync(inferredLocal, { throwIfNoEntry: false })?.isDirectory()) return win32.join(inferredLocal, "agent-team-wt");
  } catch { /* The home directory is still usable. */ }
  return win32.join(home, ".agent-team-wt");
}

// Shared here so lightweight hook bundles can classify paths without importing Git/workspace tools.
export function resolveManagedWorktreeLocation(env = process.env, platform = process.platform): { root: string; dedicated: boolean } {
  const root = configuredWorktreeRoot(env, platform) ?? defaultDedicatedWorktreeRoot(env, platform);
  return root === undefined ? { root: os.tmpdir(), dedicated: false } : { root, dedicated: true };
}

export interface ActiveWorkspace {
  workspace_root: string;
  conversation_id?: string;
  updated_at: string;
}

const ACTIVE_WORKSPACE_FILE = "active-workspace.json";

export function sameWorkspace(left: string, right: string): boolean {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function canonicalDir(target: string): string {
  try {
    return realpathSync.native(target);
  } catch {
    return resolve(target);
  }
}

/** True for OS temporary paths and paths reserved for managed worktrees. */
export function isTempWorkspacePath(candidate: string): boolean {
  const roots = new Set<string>();
  let override: string | undefined;
  try { override = configuredWorktreeRoot(process.env, process.platform); } catch { /* An invalid override is not a root. */ }
  for (const raw of [os.tmpdir(), process.env.TEMP, process.env.TMP,
    defaultDedicatedWorktreeRoot(process.env, process.platform), override]) {
    if (typeof raw === "string" && raw.trim().length > 0) roots.add(canonicalDir(raw));
  }
  const target = canonicalDir(candidate);
  for (const tempRoot of roots) {
    const compareRoot = process.platform === "win32" ? tempRoot.toLowerCase() : tempRoot;
    const compareTarget = process.platform === "win32" ? target.toLowerCase() : target;
    if (compareTarget === compareRoot) return true;
    const rel = relative(compareRoot, compareTarget);
    if (rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) return true;
  }
  return false;
}

export function readActiveWorkspace(home?: string, onUncertain?: () => void): ActiveWorkspace | null {
  try {
    const raw = new ConfigFiles("global", undefined, home).read(ACTIVE_WORKSPACE_FILE);
    if (raw === null) return null;
    if (!isJsonObject(raw) || typeof raw.workspace_root !== "string" || typeof raw.updated_at !== "string") { onUncertain?.(); return null; }
    const root = raw.workspace_root.trim();
    if (root.length === 0 || root.length > 4096 || !isAbsolute(root)) { onUncertain?.(); return null; }
    const at = Date.parse(raw.updated_at);
    if (!Number.isFinite(at)) { onUncertain?.(); return null; }
    const conversationId = typeof raw.conversation_id === "string" && raw.conversation_id.trim().length > 0 && raw.conversation_id.trim().length <= 256
      ? raw.conversation_id.trim()
      : undefined;
    return {
      workspace_root: root,
      ...(conversationId === undefined ? {} : { conversation_id: conversationId }),
      updated_at: new Date(at).toISOString(),
    };
  } catch {
    onUncertain?.();
    return null;
  }
}

// An override may enclose the main workspace as well as managed checkouts.
function isManagedCheckoutPath(target: string): boolean {
  const checkout = canonicalDir(target);
  return basename(checkout) === "worktree" && basename(dirname(checkout)).startsWith("agent-team-");
}

export async function rememberActiveWorkspace(
  workspaceRoot: string,
  options: { conversationId?: string; home?: string } = {},
): Promise<void> {
  try {
    const trimmed = typeof workspaceRoot === "string" ? workspaceRoot.trim() : "";
    if (trimmed.length === 0 || trimmed.length > 4096 || !isAbsolute(trimmed)) return;
    const conv = typeof options.conversationId === "string" && options.conversationId.trim().length > 0 && options.conversationId.trim().length <= 256
      ? options.conversationId.trim()
      : undefined;
    const incomingTemp = isTempWorkspacePath(trimmed);
    await new ConfigFiles("global", undefined, options.home).update(ACTIVE_WORKSPACE_FILE, (previous) => {
      const prevRoot = typeof previous.workspace_root === "string" ? previous.workspace_root.trim() : "";
      if (incomingTemp && prevRoot.length > 0 && isAbsolute(prevRoot)
        && (!isTempWorkspacePath(prevRoot) || (isManagedCheckoutPath(trimmed) && !isManagedCheckoutPath(prevRoot)))) {
        return previous;
      }
      return {
        workspace_root: trimmed,
        ...(conv === undefined ? {} : { conversation_id: conv }),
        updated_at: new Date().toISOString(),
      };
    });
  } catch { /* A preference file failure must not undo a committed hook or board operation. */ }
}
