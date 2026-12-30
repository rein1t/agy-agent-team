import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import lockfile from "proper-lockfile";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { completeTaskWithGate } from "../src/external/completion-gate.js";
import { runVerifyCommand } from "../src/external/verify-gate.js";
import { runVerifyOnce, verifyLeaseStateDir, type VerifyLeaseOptions } from "../src/external/verify-lease.js";
import { TaskBoard } from "../src/task-board.js";
import { DEFAULT_VERIFY_TIMEOUT_SECONDS } from "../src/types.js";

const command = "node verify-fixture.cjs";
const caller = "ext:worker";
const redact = (text: string) => text;

// Use a marker handshake instead of guessing when the shell and Node have started.
// The local command is bounded even if the release marker or cancellation never arrives.
function fixture() {
  const workspaceRoot = mkdtempSync(join(tmpdir(), "agent-team-e1-verify-"));
  const starts = join(workspaceRoot, "verify-starts.txt");
  const release = () => writeFileSync(join(workspaceRoot, "verify-release"), "");
  writeFileSync(join(workspaceRoot, "verify-fixture.cjs"), [
    'const fs = require("node:fs");',
    'fs.appendFileSync("verify-starts.txt", "x");',
    'setInterval(() => { if (fs.existsSync("verify-release")) process.exit(0); }, 10);',
    "setTimeout(() => process.exit(1), 5000);",
  ].join("\n"));
  const stateDir = join(workspaceRoot, ".agent-team");
  const options: VerifyLeaseOptions = {
    command, workspaceRoot, stateDir, boardId: "default", taskId: "task-1", revision: 1, attempt: 1, redact,
  };
  const attempts = () => existsSync(starts) ? readFileSync(starts, "utf8").length : 0;
  const waitForStarts = (count: number) => vi.waitFor(() => expect(attempts()).toBe(count), { timeout: 3000 });
  const cacheFiles = () => {
    const dir = join(stateDir, "verify-leases", options.boardId);
    return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")) : [];
  };
  const pending: Promise<unknown>[] = [];
  const track = <T>(promise: Promise<T>): Promise<T> => {
    pending.push(promise);
    void promise.catch(() => undefined);
    return promise;
  };
  onTestFinished(async () => {
    try {
      release();
      await Promise.allSettled(pending);
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  return { options, workspaceRoot, release, attempts, waitForStarts, cacheFiles, track };
}

function leaseLockPath(options: VerifyLeaseOptions): string {
  const dir = verifyLeaseStateDir(options);
  if (dir === null) throw new Error("missing fixture lease directory");
  const digest = createHash("sha256").update(`${options.command}\0${options.timeoutSeconds ?? DEFAULT_VERIFY_TIMEOUT_SECONDS}\0${options.workspaceRoot}`)
    .digest("hex").slice(0, 16);
  return join(dir, `${options.taskId}-r${options.revision}-${digest}.lock`);
}

describe("verify lease locking", () => {
  it.each([
    "directory", "legacy file", "directory with an abandoned reaper",
  ])("recovers a stale lock %s across processes without rerunning verification", async kind => {
    const { options, workspaceRoot } = fixture();
    const counter = join(workspaceRoot, "verify-starts.txt");
    writeFileSync(join(workspaceRoot, "verify-fixture.cjs"), [
      'require("node:fs").appendFileSync("verify-starts.txt", "started\\n");',
      "setTimeout(() => {}, 150);",
    ].join("\n"));
    const target = leaseLockPath(options);
    const leaseDir = dirname(target);
    mkdirSync(leaseDir, { recursive: true });
    if (kind === "legacy file") writeFileSync(target, "{}");
    else mkdirSync(target);
    const old = new Date(Date.now() - 5 * 60_000);
    utimesSync(target, old, old);
    if (kind === "directory with an abandoned reaper") {
      mkdirSync(`${target}.reap-1`);
      utimesSync(`${target}.reap-1`, old, old);
    }

    const runner = join(workspaceRoot, "lease-runner.cjs");
    const bundle = await build({ entryPoints: [resolve(__dirname, "../src/external/verify-lease.ts")],
      platform: "node", format: "cjs", target: "node22", bundle: true, write: false });
    writeFileSync(runner, [bundle.outputFiles[0]!.text, `
      process.once("message", async () => {
        try {
          const outcome = await module.exports.runVerifyOnce({ ...${JSON.stringify(options)}, redact: text => text });
          process.send({ passed: outcome.passed, aborted: outcome.aborted });
        } catch (error) { console.error(error); process.exitCode = 1; }
        finally { process.disconnect(); }
      });
      process.send("ready");
    `].join("\n"));
    const children = [1, 2].map(() => {
      const child = spawn(process.execPath, [runner], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
      const ready = once(child, "message", { signal: AbortSignal.timeout(5000) }).then(([message]) => message);
      const closed = once(child, "close");
      void closed.catch(() => undefined);
      return { child, ready, closed };
    });
    try {
      await expect(Promise.all(children.map(({ ready }) => ready))).resolves.toEqual(["ready", "ready"]);
      const outcomes = children.map(({ child }) => once(child, "message", { signal: AbortSignal.timeout(5000) }).then(([message]) => message));
      for (const { child } of children) child.send("run");
      await expect(Promise.all(outcomes)).resolves.toEqual([
        { passed: true, aborted: false }, { passed: true, aborted: false },
      ]);
      await expect(Promise.all(children.map(({ closed }) => closed))).resolves.toEqual([[0, null], [0, null]]);
      expect(readFileSync(counter, "utf8")).toBe("started\n");
      expect(readdirSync(leaseDir)).toEqual([`${basename(target, ".lock")}.json`]);
    } finally {
      for (const { child } of children) if (child.exitCode === null && child.signalCode === null) child.kill();
      await Promise.allSettled(children.map(({ closed }) => closed));
    }
  });

  it("waits for a fresh legacy lock without removing it", async () => {
    const { options, attempts, release, track } = fixture();
    const target = leaseLockPath(options);
    mkdirSync(verifyLeaseStateDir(options)!, { recursive: true });
    writeFileSync(target, "{}");
    const controller = new AbortController();
    release();
    const running = track(runVerifyOnce({ ...options, signal: controller.signal }));
    await delay(175);
    controller.abort();
    await expect(running).resolves.toMatchObject({ passed: false, aborted: true });
    expect(attempts()).toBe(0);
    expect(readFileSync(target, "utf8")).toBe("{}");
  });

  it("aborts on a compromised heartbeat without removing a replacement lock or caching a result", async () => {
    const { options, waitForStarts, cacheFiles, track } = fixture();
    const realLock = lockfile.lock;
    // Keep the default update interval, but shorten the stale window for the test.
    const lock = vi.spyOn(lockfile, "lock").mockImplementation((file, config) => realLock(file, { ...config, stale: 5_000 }));
    onTestFinished(() => { lock.mockRestore(); });
    const running = track(runVerifyOnce(options));
    await waitForStarts(1);
    const target = leaseLockPath(options);
    renameSync(target, `${target}.moved`);
    mkdirSync(target);
    const replacementTime = new Date(Date.now() - 1000);
    utimesSync(target, replacementTime, replacementTime);

    await expect(running).resolves.toMatchObject({ passed: false, aborted: true });
    expect(existsSync(target)).toBe(true);
    expect(cacheFiles()).toEqual([]);
  });

  it("keeps distinct revisions' locks independently owned in one process", async () => {
    const { options, release, waitForStarts, track } = fixture();
    const next = { ...options, revision: 2 };
    const running = [track(runVerifyOnce(options)), track(runVerifyOnce(next))];
    await waitForStarts(2);
    expect([existsSync(leaseLockPath(options)), existsSync(leaseLockPath(next))]).toEqual([true, true]);
    release();
    for (const attempt of running) await expect(attempt).resolves.toMatchObject({ passed: true, aborted: false });
    expect([existsSync(leaseLockPath(options)), existsSync(leaseLockPath(next))]).toEqual([false, false]);
  });
});

describe("E1-14 verify cancellation", () => {
  it("cancels the first and joining waiters independently of a surviving waiter", async () => {
    const { options, release, attempts, waitForStarts, track } = fixture();
    const firstController = new AbortController();
    const joinerController = new AbortController();
    const first = track(runVerifyOnce({ ...options, signal: firstController.signal }));
    const survivor = track(runVerifyOnce(options));
    await waitForStarts(1);
    const joiner = track(runVerifyOnce({ ...options, signal: joinerController.signal }));

    joinerController.abort();
    await expect(joiner).resolves.toMatchObject({ passed: false, aborted: true });
    firstController.abort();
    await expect(first).resolves.toMatchObject({ passed: false, aborted: true });

    release();
    await expect(survivor).resolves.toMatchObject({ passed: true, aborted: false });
    await expect(runVerifyOnce(options)).resolves.toMatchObject({ passed: true, aborted: false });
    expect(attempts()).toBe(1);
  });

  it("retires an all-canceled flight and reruns the same lease without reusing an abort", async () => {
    const { options, release, attempts, waitForStarts, cacheFiles, track } = fixture();
    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = track(runVerifyOnce({ ...options, signal: firstController.signal }));
    const second = track(runVerifyOnce({ ...options, signal: secondController.signal }));
    await waitForStarts(1);

    firstController.abort();
    await expect(first).resolves.toMatchObject({ passed: false, aborted: true });
    secondController.abort();
    await expect(second).resolves.toMatchObject({ passed: false, aborted: true });
    expect(cacheFiles()).toEqual([]);

    const retry = track(runVerifyOnce(options));
    // The first fixture cannot finish normally before release, so a second start
    // before that marker proves the canceled attempt did not hold up the retry.
    await waitForStarts(2);
    expect(cacheFiles()).toEqual([]);
    release();
    await expect(retry).resolves.toMatchObject({ passed: true, aborted: false });
    expect(attempts()).toBe(2);
    expect(cacheFiles()).toHaveLength(1);
  });

  it("ignores a legacy cached abort and replaces it with a fresh result", async () => {
    const { options, workspaceRoot, release, attempts, cacheFiles, track } = fixture();
    release();
    await expect(track(runVerifyOnce(options))).resolves.toMatchObject({ passed: true, aborted: false });
    const [cacheFile] = cacheFiles();
    if (cacheFile === undefined) throw new Error("fixture did not cache the initial pass");
    const cachePath = join(workspaceRoot, ".agent-team", "verify-leases", options.boardId, cacheFile);
    const initial = JSON.parse(readFileSync(cachePath, "utf8")) as Record<string, unknown>;
    writeFileSync(cachePath, JSON.stringify({ ...initial, passed: false, aborted: true }));

    await expect(track(runVerifyOnce(options))).resolves.toMatchObject({ passed: true, aborted: false });
    expect(attempts()).toBe(2);
    expect(JSON.parse(readFileSync(cachePath, "utf8"))).toMatchObject({ passed: true, aborted: false });
  });

  it("reports abort distinctly when an active verify command is interrupted", async () => {
    const { options, waitForStarts, track } = fixture();
    const controller = new AbortController();
    const running = track(runVerifyCommand({ ...options, signal: controller.signal }));
    await waitForStarts(1);
    controller.abort();
    await expect(running).resolves.toMatchObject({
      passed: false, timedOut: false, aborted: true, summary: "verify_cmd aborted",
    });
  });

  it("leaves a canceled completion in progress without a strike or cache and completes on the same revision", async () => {
    const { workspaceRoot, waitForStarts, attempts, release, cacheFiles, track } = fixture();
    const home = join(workspaceRoot, "home");
    mkdirSync(home);
    for (const name of ["USERPROFILE", "HOME", "LOCALAPPDATA", "APPDATA"]) vi.stubEnv(name, home);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const board = new TaskBoard({ workspaceRoot });
    onTestFinished(() => board.close());
    const task = await board.createTask({ subject: "Verify cancellation", description: "Run the local check", verifyCmd: command });
    const claimed = await board.updateTask({ taskId: task.id, expectedRevision: task.revision, caller, action: "claim" });
    const recordVerifyFailure = vi.spyOn(board, "recordVerifyFailure");
    const onVerifyBlocked = vi.fn();
    const onTaskCompleted = vi.fn();
    const options = { board, taskId: task.id, expectedRevision: claimed.revision, caller, verifyMaxFailures: 1, redact, onVerifyBlocked, onTaskCompleted };
    const controller = new AbortController();
    const completion = track(completeTaskWithGate({ ...options, signal: controller.signal }));
    await waitForStarts(1);
    await delay(50);
    controller.abort();

    await expect(completion).rejects.toBe(controller.signal.reason);
    const unchanged = await board.getTask({ taskId: task.id });
    expect(unchanged).toMatchObject({ status: "in_progress", revision: claimed.revision });
    // The compact task view omits zero-valued counters.
    expect(unchanged.verify_failures ?? 0).toBe(0);
    expect(unchanged.verify_total_failures ?? 0).toBe(0);
    expect(unchanged.verify_attempts ?? 0).toBe(0);
    expect(recordVerifyFailure).not.toHaveBeenCalled();
    expect(onVerifyBlocked).not.toHaveBeenCalled();
    expect(onTaskCompleted).not.toHaveBeenCalled();
    expect(cacheFiles()).toEqual([]);

    const retry = track(completeTaskWithGate(options));
    await waitForStarts(2);
    release();
    await expect(retry).resolves.toMatchObject({
      task: { status: "completed", accepted: true, verify_attempts: 1 },
      verifyOutcome: { passed: true, aborted: false },
    });
    expect(onTaskCompleted).toHaveBeenCalledTimes(1);
    expect(attempts()).toBe(2);
    expect(cacheFiles()).toHaveLength(1);
  });
});
