import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, mkdir, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import lockfile from "proper-lockfile";

import { DEFAULT_VERIFY_TIMEOUT_SECONDS } from "../types.js";
import { runVerifyCommand, type VerifyCommandOptions, type VerifyCommandOutcome } from "./verify-gate.js";

/**
 * P2-21: one verify attempt per (task, revision, verify configuration, dependency baseline).
 *
 * Completion used to be "run the command, then settle the journal". Two callers
 * completing the same revision at the same time therefore executed the command
 * twice: both paid the command cost and both raced the final CAS, so the board
 * log showed two attempts for one piece of work. This lease makes the attempt
 * itself the unit of single-flight:
 *
 * - in-process callers share one command per lease key with independent cancellation;
 * - cross-process callers coordinate with an exclusive lock directory next to the
 *   board state;
 * - a non-aborted outcome is cached per lease key, so a caller that loses the
 *   CAS race re-uses that result instead of re-running the command;
 * - the lock carries the same timeout budget as the command, so a crashed
 *   process cannot wedge the board forever.
 */

const LOCK_POLL_MS = 75;
const MAX_WAIT_GRACE_MS = 60_000;
/** Bounded cache: a board keeps at most this many settled verify outcomes on disk. */
const MAX_CACHED_OUTCOMES = 64;

interface LeaseOutcomeFile {
  /** Absolute execution baseline; an outcome recorded in another directory never applies. */
  readonly workspace_root: string;
  readonly revision: number;
  readonly passed: boolean;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly durationMs: number;
  readonly output: string;
  readonly summary: string;
  readonly spillPath?: string;
}

interface VerifyFlight {
  readonly controller: AbortController;
  readonly promise: Promise<VerifyCommandOutcome>;
  waiters: number;
}

const inflight = new Map<string, VerifyFlight>();
type LeasePaths = { readonly lockPath: string; readonly resultPath: string; readonly dir: string; readonly key: string };

function leaseDigest(options: VerifyLeaseOptions): string {
  const digest = createHash("sha256")
    .update(options.command)
    .update("\u0000")
    .update(String(options.timeoutSeconds ?? DEFAULT_VERIFY_TIMEOUT_SECONDS))
    .update("\u0000")
    // P2-21/L: the verification result is only valid for the directory it ran in.
    // Lead runs in the main workspace, a member in its worktree; those are different
    // baselines and must not share a cached pass or a single-flight slot.
    .update(path.resolve(options.workspaceRoot));
  if (options.dependencyBaseline !== undefined) {
    digest.update("\u0000").update(options.dependencyBaseline);
  }
  return digest.digest("hex").slice(0, 16);
}

function leasePaths(
  options: VerifyLeaseOptions,
  revision: number,
): LeasePaths | null {
  if (options.stateDir === undefined || options.stateDir.trim().length === 0) return null;
  const digest = leaseDigest(options);
  const dir = path.join(options.stateDir, "verify-leases", options.boardId.replace(/[^a-z0-9._-]/giu, "_"));
  const stem = `${options.taskId.replace(/[^a-z0-9._-]/giu, "_")}-r${revision}-${digest}`;
  return { dir, key: `${dir}|${stem}`, lockPath: path.join(dir, `${stem}.lock`), resultPath: path.join(dir, `${stem}.json`) };
}

function maxWaitMs(options: VerifyCommandOptions): number {
  const timeoutSeconds = options.timeoutSeconds ?? DEFAULT_VERIFY_TIMEOUT_SECONDS;
  return timeoutSeconds * 1000 + MAX_WAIT_GRACE_MS;
}

function abortedOutcome(): VerifyCommandOutcome {
  return {
    passed: false,
    exitCode: null,
    timedOut: false,
    aborted: true,
    durationMs: 0,
    output: "verify_cmd wait was aborted",
    summary: "verify_cmd aborted",
  };
}

function toOutcome(value: LeaseOutcomeFile): VerifyCommandOutcome {
  const outcome: VerifyCommandOutcome = {
    passed: value.passed,
    exitCode: value.exitCode,
    timedOut: value.timedOut,
    aborted: value.aborted,
    durationMs: value.durationMs,
    output: value.output,
    summary: value.summary,
  };
  return value.spillPath === undefined ? outcome : { ...outcome, spillPath: value.spillPath };
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort(): void {
      clearTimeout(timer);
      resolve();
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function readCachedOutcome(
  resultPath: string,
  expected: { readonly workspaceRoot: string; readonly revision: number },
): Promise<VerifyCommandOutcome | null> {
  try {
    const raw = await readFile(resultPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<LeaseOutcomeFile>;
    // Older versions could cache a cancellation; only a settled command result is reusable.
    if (parsed.aborted === true) return null;
    const sameBaseline = parsed.workspace_root === path.resolve(expected.workspaceRoot) && parsed.revision === expected.revision;
    if (!sameBaseline || typeof parsed.passed !== "boolean" || typeof parsed.summary !== "string" || typeof parsed.output !== "string") {
      await unlink(resultPath).catch(() => undefined);
      return null;
    }
    return toOutcome(parsed as LeaseOutcomeFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    await unlink(resultPath).catch(() => undefined);
    return null;
  }
}

async function writeCachedOutcome(
  resultPath: string,
  outcome: VerifyCommandOutcome,
  expected: { readonly workspaceRoot: string; readonly revision: number },
): Promise<void> {
  const tmp = `${resultPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    const body: LeaseOutcomeFile = {
      workspace_root: path.resolve(expected.workspaceRoot),
      revision: expected.revision,
      ...outcome,
    };
    await writeFile(tmp, JSON.stringify(body), "utf8");
    await rename(tmp, resultPath);
  } catch {
    await unlink(tmp).catch(() => undefined);
  }
}

/** Keeps the on-disk outcome cache bounded: newest entries win, everything else is dropped. */
async function pruneCachedOutcomes(dir: string): Promise<void> {
  try {
    const names = (await readdir(dir)).filter((name) => name.endsWith(".json"));
    if (names.length <= MAX_CACHED_OUTCOMES) return;
    const entries = await Promise.all(names.map(async (name) => {
      const file = path.join(dir, name);
      try {
        return { file, mtime: (await stat(file)).mtimeMs };
      } catch {
        return { file, mtime: 0 };
      }
    }));
    entries.sort((left, right) => right.mtime - left.mtime);
    await Promise.all(entries.slice(MAX_CACHED_OUTCOMES).map((entry) => unlink(entry.file).catch(() => undefined)));
  } catch {
    // Pruning is housekeeping; a failure must never fail verification.
  }
}

async function lockEntry(lockPath: string) {
  return lstat(lockPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
}

async function acquireLock(
  targetPath: string,
  lockPath: string,
  staleMs: number,
  onCompromised: () => void,
  depth = 0,
): Promise<(() => Promise<void>) | null> {
  const lockTarget = depth === 0 ? targetPath : `${targetPath}.reap-${depth}`;
  const lockfilePath = depth === 0 ? lockPath : `${lockPath}.reap-${depth}`;
  const stale = Math.max(staleMs, 5_000);
  const isStale = (entry: Stats): boolean => {
    if (!entry.isFile() && !entry.isDirectory()) throw new Error("Invalid verify lease lock entry.");
    return Date.now() - entry.mtime.getTime() > (entry.isFile() ? staleMs : stale);
  };
  const entry = await lockEntry(lockfilePath);
  let releaseReaper: (() => Promise<void>) | null = null;
  if (entry !== undefined) {
    if (!isStale(entry)) return null;
    // proper-lockfile's stale stat and rmdir are separate operations. Serialize
    // stale recovery so a second reaper cannot rmdir the first one's new lock.
    // An abandoned reaper lock is itself recovered under the next slot.
    releaseReaper = await acquireLock(targetPath, lockPath, staleMs, onCompromised, depth + 1);
    if (releaseReaper === null) return null;
  }
  try {
    if (releaseReaper !== null) {
      const current = await lockEntry(lockfilePath);
      if (current !== undefined && !isStale(current)) return null;
      // v1.4.1 used a regular file, which proper-lockfile cannot rmdir.
      if (current?.isFile()) {
        try {
          await unlink(lockfilePath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
    }
    return await lockfile.lock(lockTarget, {
      lockfilePath,
      realpath: false,
      stale,
      retries: 0,
      onCompromised,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOCKED") return null;
    throw error;
  } finally {
    await releaseReaper?.().catch(() => undefined);
  }
}

export type VerifyLeaseOptions = VerifyCommandOptions & {
  readonly revision?: number;
  /** Captured by the board before starting verification. */
  readonly dependencyBaseline?: string;
};

async function runLeasedVerify(
  target: LeasePaths,
  options: VerifyCommandOptions & { readonly signal: AbortSignal },
  revision: number,
): Promise<VerifyCommandOutcome> {
  const { signal } = options;
  await mkdir(target.dir, { recursive: true });
  const staleMs = maxWaitMs(options);
  const baseline = { workspaceRoot: options.workspaceRoot, revision };
  const compromised = new AbortController();
  const verifySignal = AbortSignal.any([signal, compromised.signal]);
  let release: (() => Promise<void>) | null;
  for (;;) {
    if (signal.aborted) return abortedOutcome();
    const cached = await readCachedOutcome(target.resultPath, baseline);
    if (cached !== null) return cached;
    if (signal.aborted) return abortedOutcome();
    // proper-lockfile tracks ownership by target, not lockfilePath. Use a
    // distinct target per lease even when all locks share one board directory.
    release = await acquireLock(target.resultPath, target.lockPath, staleMs, () => compromised.abort());
    if (release !== null) break;
    await sleep(LOCK_POLL_MS, signal);
  }
  try {
    const raced = await readCachedOutcome(target.resultPath, baseline);
    if (raced !== null) return raced;
    const outcome = await runVerifyCommand({ ...options, signal: verifySignal });
    if (!outcome.aborted && !verifySignal.aborted) {
      await writeCachedOutcome(target.resultPath, outcome, baseline);
      await pruneCachedOutcomes(target.dir);
    }
    return outcome;
  } finally {
    await release().catch(() => undefined);
  }
}

/** Share a non-aborted attempt for the same board, task revision, configuration and dependency baseline. */
export async function runVerifyOnce(options: VerifyLeaseOptions): Promise<VerifyCommandOutcome> {
  if (options.signal?.aborted === true) return abortedOutcome();
  const revision = options.revision ?? 0;
  const target = leasePaths(options, revision);
  if (target === null) return runVerifyCommand(options);
  let flight = inflight.get(target.key);
  if (flight === undefined) {
    const controller = new AbortController();
    const started: VerifyFlight = {
      controller,
      waiters: 0,
      promise: runLeasedVerify(target, { ...options, signal: controller.signal }, revision).finally(() => {
        if (inflight.get(target.key) === started) inflight.delete(target.key);
      }),
    };
    inflight.set(target.key, started);
    flight = started;
  }
  return waitForFlight(target.key, flight, options.signal);
}

function waitForFlight(key: string, flight: VerifyFlight, signal: AbortSignal | undefined): Promise<VerifyCommandOutcome> {
  flight.waiters++;
  return new Promise((resolve, reject) => {
    let waiting = true;
    const detach = (): boolean => {
      if (!waiting) return false;
      waiting = false;
      signal?.removeEventListener("abort", onAbort);
      flight.waiters--;
      return true;
    };
    const onAbort = () => {
      if (!detach()) return;
      if (flight.waiters === 0 && inflight.get(key) === flight) {
        // New callers may retry immediately; the file lock still serializes cleanup.
        inflight.delete(key);
        flight.controller.abort();
      }
      resolve(abortedOutcome());
    };
    void flight.promise.then((outcome) => {
      if (detach()) resolve(outcome);
    }, (error: unknown) => {
      if (detach()) reject(error);
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted === true) onAbort();
  });
}

/** Removes the cached outcome for a task revision (tests and explicit retry). */
export async function clearVerifyLease(options: VerifyLeaseOptions): Promise<void> {
  const target = leasePaths(options, options.revision ?? 0);
  if (target === null) return;
  await unlink(target.resultPath).catch(() => undefined);
}

/** Exposed for tests: the cache directory a lease would use. */
export function verifyLeaseStateDir(options: VerifyLeaseOptions): string | null {
  return leasePaths(options, options.revision ?? 0)?.dir ?? null;
}
