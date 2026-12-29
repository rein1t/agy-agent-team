/**
 * Wake queue (SPEC 3.2): the MCP server writes one bounded, atomic wake event
 * per teammate notification and reports whether the Sidecar is enabled.
 */
import * as fs from "node:fs/promises";
import { lstat, mkdir, mkdtemp, readFile, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { TeamError } from "../src/types";
import {
  appendBounded,
  enqueueWake,
  MAX_QUEUE_BYTES,
  MAX_QUEUE_EVENTS,
  MAX_UNCONFIRMED_WAKES,
  readWakeConsumerHealth,
  WAKE_CONSUMER_STALE_MS,
  WAKE_CONSUMER_STATE_FILE_NAME,
  MAX_SUMMARY_LENGTH,
  normalizeWakeInput,
  flushWakeHome,
  sanitizeWakeSummary,
  sidecarEnabled,
  TEAM_WAKE_SIDECAR_ID,
  WAKE_QUEUE_FILE_NAME,
  type WakeEvent,
  type WakeInput,
} from "../src/wake-queue";

// Use a suite-local facade: Node ESM exports themselves cannot be spied on.
vi.mock("node:fs/promises", async importOriginal => ({ ...await importOriginal<typeof fs>() }));

let root: string;

const CONVERSATION_ID = "3f1c2b9e-7d4a-4c61-9b2e-5a6f70819243";
const HEX_CONVERSATION_ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const STAMP = "2026-12-01T10:00:00.000Z";
const SHORT_SIDECAR_ID = "agent-team/team-wake";

function event(overrides: Partial<WakeInput> = {}): WakeInput {
  return {
    conversationId: CONVERSATION_ID,
    boardId: "release-board",
    memberId: "teammate-1",
    kind: "completed",
    summary: "Finished the migration",
    ...overrides,
  };
}

/** The per-user agent-team directory a home directory resolves to. */
function teamDirectory(home: string): string {
  return path.join(home, ".gemini", "config", "agent-team");
}

async function makeHome(name: string): Promise<string> {
  const home = path.join(root, name);
  await mkdir(teamDirectory(home), { recursive: true });
  return home;
}

function queuePath(home: string): string {
  return path.join(teamDirectory(home), WAKE_QUEUE_FILE_NAME);
}

/** Reads the raw queue file; fails when the queue was never written. */
function rawQueue(home: string): Promise<string> {
  return readFile(queuePath(home), "utf8");
}

function records(text: string): WakeEvent[] {
  return text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as WakeEvent);
}

// Seed only the repetitive prefix. Cross each boundary with real, locked
// enqueueWake calls so serialization, eviction and cursor semantics are exercised.
async function seedQueue(home: string, count: number, input: (index: number) => WakeInput): Promise<string[]> {
  const rows = Array.from({ length: count }, (_, index) => ({
    ...input(index), eventId: "evt_" + String(index).padStart(25, "0"), createdAt: STAMP,
  }));
  const jsonl = rows.map(row => JSON.stringify(row)).join("\n") + "\n";
  expect(Buffer.byteLength(jsonl)).toBeLessThanOrEqual(MAX_QUEUE_BYTES);
  await writeFile(queuePath(home), jsonl);
  return rows.map(row => row.eventId);
}

async function exists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch {
    return false;
  }
}

async function linkDirectory(target: string, linkPath: string): Promise<boolean> {
  try {
    await symlink(target, linkPath, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES" || code === "ENOSYS" || code === "EINVAL") return false;
    throw error;
  }
}

async function captureTeamError(run: () => Promise<unknown>): Promise<TeamError> {
  try {
    await run();
  } catch (error) {
    if (!(error instanceof TeamError)) throw error;
    return error;
  }
  throw new Error("expected the operation to fail with a TeamError");
}

function fixedClock(): { now(): Date; calls(): number } {
  let calls = 0;
  return {
    now: () => {
      calls += 1;
      return new Date(STAMP);
    },
    calls: () => calls,
  };
}

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "agent-team-wake-queue-"));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("enqueueWake", () => {
  it("writes one JSONL record with a stamped id and time", async () => {
    const home = await makeHome("single");
    const clock = fixedClock();

    const written = await enqueueWake(event(), home, clock);

    expect(clock.calls()).toBe(1);
    // ULID body: 13 Crockford time characters plus 12 random ones.
    expect(written.eventId).toMatch(/^evt_[0-9A-HJKMNP-TV-Z]{25}$/u);
    expect(written.createdAt).toBe(STAMP);
    const text = await rawQueue(home);
    expect(text.endsWith("\n")).toBe(true);
    expect(records(text)).toEqual([
      {
        eventId: written.eventId,
        conversationId: CONVERSATION_ID,
        boardId: "release-board",
        memberId: "teammate-1",
        kind: "completed",
        summary: "Finished the migration",
        createdAt: STAMP,
      },
    ]);
  });

  it("accepts a hex-only conversation id and every wake kind", async () => {
    const home = await makeHome("kinds");
    for (const kind of ["completed", "error", "message"] as const) {
      await enqueueWake(
        event({ conversationId: HEX_CONVERSATION_ID, kind, memberId: "member.2" }),
        home,
        fixedClock(),
      );
    }
    const written = records(await rawQueue(home));
    expect(written.map((record) => record.kind)).toEqual(["completed", "error", "message"]);
    expect(written.every((record) => record.conversationId === HEX_CONVERSATION_ID)).toBe(true);
    expect(written.every((record) => record.memberId === "member.2")).toBe(true);
  });

  it("uses the agent-team directory itself when home already names it", async () => {
    const home = await makeHome("already");
    await enqueueWake(event(), teamDirectory(home), fixedClock());
    expect(records(await rawQueue(home))).toHaveLength(1);
  });

  it("creates the per-user directory chain when it is missing", async () => {
    const home = path.join(root, "fresh-home");
    await mkdir(home, { recursive: true });
    const written = await enqueueWake(event({ memberId: "fresh" }), home, fixedClock());
    expect((await lstat(teamDirectory(home))).isDirectory()).toBe(true);
    expect((await rawQueue(home)).trim()).toBe(JSON.stringify(written));
  });

  it("redacts credential shapes and control characters from the summary", async () => {
    const home = await makeHome("redaction");
    const summary = "done\u0000 sk-ABCDEFGH12345678 Authorization: Bearer abcdef123456\tok";
    await enqueueWake(event({ kind: "error", summary }), home, fixedClock());
    const [record] = records(await rawQueue(home));
    expect(record?.summary).toContain("[redacted]");
    expect(record?.summary).not.toContain("sk-ABCDEFGH12345678");
    expect(record?.summary).not.toContain("abcdef123456");
    expect(record?.summary).not.toMatch(/[\u0000-\u001F\u007F]/u);
  });

  it("cuts a long summary to the persisted limit", async () => {
    const home = await makeHome("long");
    await enqueueWake(event({ summary: "x".repeat(MAX_SUMMARY_LENGTH * 3) }), home, fixedClock());
    const [record] = records(await rawQueue(home));
    expect(record?.summary.length).toBe(MAX_SUMMARY_LENGTH);
    expect(record?.summary.endsWith("\u2026")).toBe(true);
  });

  it("does not lose events under concurrent writers", async () => {
    const home = await makeHome("concurrent");
    await Promise.all(
      Array.from({ length: 4 }, (_, index) =>
        enqueueWake(event({ memberId: "member-" + index }), home, fixedClock()),
      ),
    );
    await Promise.all(
      Array.from({ length: 3 }, (_, index) =>
        enqueueWake(event({ memberId: "second-" + index }), home, fixedClock()),
      ),
    );
    const written = records(await rawQueue(home));
    expect(written).toHaveLength(7);
    expect(new Set(written.map((record) => record.eventId)).size).toBe(7);
  });

  it.each(["deleted", "EBADF"])("rechecks a lock released during preflight (%s)", async (result) => {
    const home = await makeHome("released-" + result);
    const lock = queuePath(home) + ".lock";
    await mkdir(lock);
    const resolvePath = fs.realpath;
    let released = false;
    const spy = vi.spyOn(fs, "realpath").mockImplementation(async target => {
      if (target !== lock || released) return resolvePath(target);
      released = true;
      // Windows can resolve the last handle to a deleted name instead of reporting ENOENT.
      await rmdir(lock);
      if (result === "EBADF") throw Object.assign(new Error("released"), { code: result });
      return lock + ".deleted";
    });
    try {
      const written = await enqueueWake(event(), home, fixedClock());
      expect(released).toBe(true);
      expect(records(await rawQueue(home))).toEqual([written]);
    } finally { spy.mockRestore(); }
  });

  it.each(["existing", "held"])("rejects a redirected %s lock without writing", async (phase) => {
    const home = await makeHome("redirected-" + phase);
    const lock = queuePath(home) + ".lock";
    if (phase === "existing") await mkdir(lock);
    const resolvePath = fs.realpath;
    const spy = vi.spyOn(fs, "realpath").mockImplementation(async target =>
      target === lock ? lock + ".other" : resolvePath(target));
    try {
      const failure = await captureTeamError(() => enqueueWake(event(), home, fixedClock()));
      expect(failure.code).toBe("TEAM_STATE_CORRUPT");
      expect(await exists(queuePath(home))).toBe(false);
      if (phase === "held") expect(spy.mock.calls.filter(([target]) => target === lock)).toHaveLength(1);
    } finally { spy.mockRestore(); }
  });

  it("bounds the queue and keeps the newest records", async () => {
    const home = await makeHome("bounded");
    await seedQueue(home, MAX_QUEUE_EVENTS - 1, index => event({ memberId: "member-" + index }));
    for (let index = MAX_QUEUE_EVENTS - 1; index < MAX_QUEUE_EVENTS + 5; index += 1) {
      await enqueueWake(event({ memberId: "member-" + index }), home, fixedClock());
    }
    const written = records(await rawQueue(home));
    expect(written).toHaveLength(MAX_QUEUE_EVENTS);
    expect(written.map(row => row.memberId)).toEqual(Array.from({ length: MAX_QUEUE_EVENTS }, (_, i) => `member-${i + 5}`));
    expect(written.at(-1)?.memberId).toBe("member-" + (MAX_QUEUE_EVENTS + 4));
    expect(written[0]?.memberId).not.toBe("member-0");
  }, 60_000);

  it("serializes a queue that stays under its byte bound", async () => {
    const previous: WakeEvent[] = Array.from({ length: MAX_QUEUE_EVENTS }, (_, index) => ({
      eventId: "evt_" + String(index).padStart(26, "0"),
      conversationId: CONVERSATION_ID,
      boardId: "release-board",
      memberId: "member-" + index,
      kind: "message",
      summary: "s".repeat(40),
      createdAt: STAMP,
    }));
    const text = previous.map((record) => JSON.stringify(record)).join("\n") + "\n";
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(MAX_QUEUE_BYTES);
    expect(appendBounded([], previous[0] as WakeEvent)).toHaveLength(1);
  });

  it("rejects invalid input before writing anything", async () => {
    const home = await makeHome("invalid");
    const invalidInputs: unknown[] = [
      null,
      "event",
      event({ conversationId: "not-a-uuid" }),
      event({ conversationId: "../../../etc" }),
      event({ boardId: "" }),
      event({ boardId: "board." }),
      event({ boardId: "con" }),
      event({ memberId: "" }),
      event({ memberId: "bad member" }),
      event({ memberId: "x".repeat(129) }),
      event({ kind: "started" as never }),
      event({ summary: "" }),
    ];
    for (const input of invalidInputs) {
      const error = await captureTeamError(() => enqueueWake(input as WakeInput, home, fixedClock()));
      expect(error.code).toBe("TEAM_INVALID_ARGUMENT");
    }
    expect(await exists(queuePath(home))).toBe(false);
  });

  it("rejects a relative or empty home", async () => {
    const relative = await captureTeamError(() =>
      enqueueWake(event(), "relative/home", fixedClock()),
    );
    expect(relative.code).toBe("TEAM_INVALID_ARGUMENT");
    // An empty home means "the machine home"; drop the cached one first.
    flushWakeHome();
    const empty = await captureTeamError(() => enqueueWake(event(), "", fixedClock()));
    expect(empty.code).toBe("TEAM_INVALID_ARGUMENT");
  });

  it("refuses a symlinked queue file and leaves the target untouched", async () => {
    const home = await makeHome("symlink-file");
    const outside = path.join(home, "outside.jsonl");
    await writeFile(outside, "keep\n", "utf8");
    try {
      await symlink(outside, queuePath(home), "file");
    } catch {
      return;
    }
    const error = await captureTeamError(() => enqueueWake(event(), home, fixedClock()));
    expect(error.code).toBe("TEAM_STATE_CORRUPT");
    expect(await readFile(outside, "utf8")).toBe("keep\n");
  });

  it("refuses a symlinked agent-team directory", async () => {
    const home = path.join(root, "symlink-dir");
    await mkdir(path.join(home, ".gemini", "config"), { recursive: true });
    const outside = path.join(home, "outside");
    await mkdir(outside, { recursive: true });
    if (!(await linkDirectory(outside, teamDirectory(home)))) return;
    const error = await captureTeamError(() => enqueueWake(event(), home, fixedClock()));
    expect(error.code).toBe("TEAM_INVALID_ARGUMENT");
    expect(await exists(path.join(outside, WAKE_QUEUE_FILE_NAME))).toBe(false);
  });
});

describe("appendBounded", () => {
  function record(index: number): WakeEvent {
    return {
      eventId: "evt_" + String(index).padStart(26, "0"),
      conversationId: CONVERSATION_ID,
      boardId: "release-board",
      memberId: "member-" + index,
      kind: "message",
      summary: "summary " + index,
      createdAt: STAMP,
    };
  }

  it("appends a fresh record in order", () => {
    const next = appendBounded([record(1), record(2)], record(3));
    expect(next.map((one) => one.memberId)).toEqual(["member-1", "member-2", "member-3"]);
  });

  it("drops the oldest records once the queue is full", () => {
    const previous = Array.from({ length: MAX_QUEUE_EVENTS }, (_, index) => record(index));
    const next = appendBounded(previous, record(MAX_QUEUE_EVENTS));
    expect(next).toHaveLength(MAX_QUEUE_EVENTS);
    expect(next[0]?.memberId).toBe("member-1");
    expect(next.at(-1)?.memberId).toBe("member-" + MAX_QUEUE_EVENTS);
  });

  it("keeps a single copy of a repeated event id", () => {
    const first = record(1);
    const next = appendBounded([first], { ...record(2), eventId: first.eventId });
    expect(next).toHaveLength(1);
    expect(next[0]?.memberId).toBe("member-2");
  });

  it("does not mutate its input", () => {
    const previous = [record(1)];
    appendBounded(previous, record(2));
    expect(previous).toHaveLength(1);
  });
});

describe("sanitizeWakeSummary", () => {
  it("folds whitespace and strips control characters", () => {
    expect(sanitizeWakeSummary("  a\n\n\tb\u0000c  ")).toBe("a b c");
  });

  it("keeps a harmless token label intact", () => {
    expect(sanitizeWakeSummary("token: none")).toBe("token: none");
  });

  it("runs a caller redactor before the shape rules", () => {
    const text = sanitizeWakeSummary("value super-secret", {
      redact: (value) => value.replace("super-secret", "[redacted]"),
    });
    expect(text).toBe("value [redacted]");
  });

  it("honours a custom limit", () => {
    expect(sanitizeWakeSummary("abcdefghij", { limit: 5 })).toBe("abcd\u2026");
  });
});

describe("normalizeWakeInput", () => {
  it("defaults an absent summary to the kind", () => {
    expect(normalizeWakeInput(event({ summary: undefined, kind: "error" })).summary).toBe("error");
  });

  it("never returns the caller object", () => {
    const input = event();
    expect(normalizeWakeInput(input)).not.toBe(input);
  });
});

describe("sidecarEnabled", () => {
  async function writeConfig(home: string, value: unknown): Promise<void> {
    await writeFile(path.join(home, ".gemini", "config", "config.json"), JSON.stringify(value), "utf8");
  }

  it.each([
    ["explicit", { enabled: true }],
    ["host-metadata", { projectId: "team-project", schemaVersion: 1 }],
    ["project-only", { projectId: "team-project" }],
    ["schema-only", { schemaVersion: 1 }],
  ])("recognizes enabled team-wake metadata (%s)", async (label, entry) => {
    const home = await makeHome(`enabled-${label}`);
    expect(TEAM_WAKE_SIDECAR_ID).toBe(SHORT_SIDECAR_ID);
    await writeConfig(home, { sidecars: { [SHORT_SIDECAR_ID]: entry } });
    expect(sidecarEnabled(home)).toBe(true);
    expect(await readWakeConsumerHealth({ home })).toMatchObject({ enabled: true, status: "starting" });
  });

  it("is false for a disabled, another or a non-boolean sidecar entry", async () => {
    const disabled = await makeHome("disabled");
    await writeConfig(disabled, { sidecars: { [SHORT_SIDECAR_ID]: { enabled: false } } });
    expect(sidecarEnabled(disabled)).toBe(false);
    const other = await makeHome("other");
    await writeConfig(other, { sidecars: { "agent-team/other": { enabled: true } } });
    expect(sidecarEnabled(other)).toBe(false);
    const scoped = await makeHome("scoped-only");
    await writeConfig(scoped, { sidecars: { "rein1t--agent-team/team-wake": { enabled: true } } });
    expect(sidecarEnabled(scoped)).toBe(false);
    const truthy = await makeHome("truthy");
    await writeConfig(truthy, { sidecars: { [SHORT_SIDECAR_ID]: { enabled: "yes", schemaVersion: 1 } } });
    expect(sidecarEnabled(truthy)).toBe(false);
  });

  it("is false for a missing, malformed or non-object configuration", async () => {
    expect(sidecarEnabled(await makeHome("missing"))).toBe(false);
    const malformed = await makeHome("malformed");
    await writeFile(path.join(malformed, ".gemini", "config", "config.json"), "{ not json", "utf8");
    expect(sidecarEnabled(malformed)).toBe(false);
    const empty = await makeHome("empty");
    await writeConfig(empty, { sidecars: "yes" });
    expect(sidecarEnabled(empty)).toBe(false);
  });

  it("is false when the configuration is a symbolic link", async () => {
    const home = await makeHome("link");
    const real = path.join(home, "real-config.json");
    await writeFile(real, JSON.stringify({ sidecars: { [SHORT_SIDECAR_ID]: { enabled: true } } }), "utf8");
    try {
      await symlink(real, path.join(home, ".gemini", "config", "config.json"), "file");
    } catch {
      return;
    }
    expect(sidecarEnabled(home)).toBe(false);
  });

  it("is false for an unknown or relative home", () => {
    expect(sidecarEnabled(path.join(root, "does-not-exist"))).toBe(false);
    expect(sidecarEnabled("relative")).toBe(false);
  });
});

describe("readWakeConsumerHealth", () => {
  const HEARTBEAT = "2026-12-01T10:00:00.000Z";

  function at(iso: string) {
    return { now: () => new Date(iso) };
  }

  async function writeSidecarEntry(home: string, entry: Record<string, unknown>): Promise<void> {
    await writeFile(
      path.join(home, ".gemini", "config", "config.json"),
      JSON.stringify({ sidecars: { [SHORT_SIDECAR_ID]: entry } }),
      "utf8",
    );
  }

  async function enable(home: string): Promise<void> {
    await writeSidecarEntry(home, { enabled: true });
  }

  async function writeState(home: string, value: unknown): Promise<void> {
    await writeFile(path.join(teamDirectory(home), WAKE_CONSUMER_STATE_FILE_NAME), JSON.stringify(value), "utf8");
  }

  function state(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      version: 1,
      delivered: [],
      heartbeatAt: HEARTBEAT,
      startedAt: "2026-12-01T09:59:00.000Z",
      pid: 4242,
      ...overrides,
    };
  }

  it("honors an explicit opt-out even with host metadata and a live heartbeat", async () => {
    const home = await makeHome("health-disabled");
    await writeSidecarEntry(home, { enabled: false, projectId: "team-project", schemaVersion: 1 });
    await writeState(home, state());
    expect(sidecarEnabled(home)).toBe(false);
    const health = await readWakeConsumerHealth({ home, clock: at(HEARTBEAT) });
    expect(health).toMatchObject({
      enabled: false,
      status: "disabled",
      ready: false,
      degraded: true,
      pending: 0,
      unconfirmed_total: 0,
    });
    expect(health.heartbeat_at).toBeUndefined();
  });

  it("recognizes an unconfigured Sidecar with a live heartbeat", async () => {
    const home = await makeHome("health-live-unconfigured");
    await writeState(home, state());
    expect(sidecarEnabled(home)).toBe(false);
    expect(await readWakeConsumerHealth({ home, clock: at(HEARTBEAT) })).toMatchObject({
      enabled: true,
      status: "ready",
      ready: true,
      degraded: false,
      degraded_reasons: [],
      heartbeat_at: HEARTBEAT,
      pid: 4242,
    });
  });

  it("reports backlog and delivery failure for a live, unconfigured Sidecar", async () => {
    const home = await makeHome("health-degraded-unconfigured");
    const ids = await seedQueue(home, MAX_UNCONFIRMED_WAKES + 1, () => event());
    await writeState(home, state({ failed: ids.slice(-1) }));
    const health = await readWakeConsumerHealth({ home, clock: at(HEARTBEAT) });
    expect(health).toMatchObject({
      enabled: true,
      status: "degraded",
      ready: false,
      degraded: true,
      degraded_reasons: ["delivery_failed", "backlog"],
      heartbeat_at: HEARTBEAT,
      failed: 1,
      pending: ids.length,
      unconfirmed_total: ids.length,
      cursor: ids.at(-1),
    });
    expect(health.unconfirmed.map(item => item.eventId)).toEqual(ids.slice(-MAX_UNCONFIRMED_WAKES));
  });

  it.each([
    { label: "missing" },
    { label: "corrupt", raw: "{ not json" },
    { label: "invalid", raw: JSON.stringify(state({ heartbeatAt: "not-a-time" })) },
    { label: "stopped", raw: JSON.stringify(state({ stoppedAt: HEARTBEAT })) },
    { label: "stale", raw: JSON.stringify(state()), now: "2026-12-01T10:00:06.000Z" },
    { label: "clock-skewed", raw: JSON.stringify(state()), now: "2026-12-01T09:59:54.000Z" },
  ])("stays disabled without a live heartbeat when unconfigured ($label)", async ({ label, raw, now }) => {
    const home = await makeHome(`health-unconfigured-${label}`);
    if (raw !== undefined) {
      await writeFile(path.join(teamDirectory(home), WAKE_CONSUMER_STATE_FILE_NAME), raw, "utf8");
    }
    expect(await readWakeConsumerHealth({ home, clock: at(now ?? HEARTBEAT) }))
      .toMatchObject({ enabled: false, status: "disabled", ready: false, pending: 0 });
  });

  it.each([["config"], [".gemini"], ["home"]])("rejects a heartbeat behind a symlinked %s", async (linked) => {
    const outside = await makeHome(`health-link-target-${linked}`);
    await enable(outside);
    await writeState(outside, state());
    const home = path.join(root, `health-link-${linked}`);
    const parts = linked === "config" ? [".gemini", "config"] : linked === ".gemini" ? [".gemini"] : [];
    const link = path.join(home, ...parts);
    await mkdir(path.dirname(link), { recursive: true });
    if (!await linkDirectory(path.join(outside, ...parts), link)) return;
    expect(sidecarEnabled(home)).toBe(false);
    expect(await readWakeConsumerHealth({ home, clock: at(HEARTBEAT) }))
      .toMatchObject({ enabled: false, status: "disabled", ready: false });
  });

  it("rejects a relative home", async () => {
    expect(await readWakeConsumerHealth({ home: "relative", clock: at(HEARTBEAT) }))
      .toMatchObject({ enabled: false, status: "disabled", ready: false });
  });

  it("is starting without a state file and corrupt with a malformed one", async () => {
    const starting = await makeHome("health-starting");
    await enable(starting);
    expect(await readWakeConsumerHealth({ home: starting, clock: at(HEARTBEAT) }))
      .toMatchObject({ enabled: true, status: "starting", ready: false, degraded: true });
    const corrupt = await makeHome("health-corrupt");
    await enable(corrupt);
    await writeFile(path.join(teamDirectory(corrupt), WAKE_CONSUMER_STATE_FILE_NAME), "{ not json", "utf8");
    expect(await readWakeConsumerHealth({ home: corrupt, clock: at(HEARTBEAT) }))
      .toMatchObject({ enabled: true, status: "corrupt", ready: false, degraded: true });
  });

  it("is ready only inside the heartbeat window and stale past it", async () => {
    const home = await makeHome("health-heartbeat");
    await enable(home);
    await writeState(home, state());
    const fresh = await readWakeConsumerHealth({ home, clock: at("2026-12-01T10:00:01.000Z") });
    expect(fresh).toMatchObject({
      status: "ready",
      ready: true,
      degraded: false,
      stale_after_ms: WAKE_CONSUMER_STALE_MS,
      heartbeat_at: HEARTBEAT,
      pid: 4242,
    });
    const stale = await readWakeConsumerHealth({ home, clock: at("2026-12-01T10:00:06.000Z") });
    expect(stale).toMatchObject({ status: "stale", ready: false, degraded: true, heartbeat_at: HEARTBEAT });
    const custom = await readWakeConsumerHealth({
      home,
      clock: at("2026-12-01T10:00:02.000Z"),
      staleMs: 1_000,
    });
    expect(custom).toMatchObject({ status: "stale", stale_after_ms: 1_000 });
  });

  it("reports stopped as soon as the stop marker is not older than the heartbeat", async () => {
    const home = await makeHome("health-stopped");
    await enable(home);
    await writeState(home, state({ stoppedAt: "2026-12-01T10:00:00.000Z" }));
    expect(await readWakeConsumerHealth({ home, clock: at("2026-12-01T10:00:01.000Z") }))
      .toMatchObject({
        status: "stopped",
        ready: false,
        degraded: true,
        stopped_at: "2026-12-01T10:00:00.000Z",
      });
    // A heartbeat newer than the stop marker means a new consumer took over.
    await writeState(home, state({
      heartbeatAt: "2026-12-01T10:00:02.000Z",
      stoppedAt: "2026-12-01T10:00:00.000Z",
    }));
    expect(await readWakeConsumerHealth({ home, clock: at("2026-12-01T10:00:03.000Z") }))
      .toMatchObject({ status: "ready", ready: true });
  });

  it("reports unconfirmed events with a cursor per board and de-duplicates delivered ids", async () => {
    const home = await makeHome("health-unconfirmed");
    await enable(home);
    const first = await enqueueWake(event({ boardId: "board-a", memberId: "m1" }), home);
    const second = await enqueueWake(event({ boardId: "board-a", memberId: "m2", kind: "error" }), home);
    const third = await enqueueWake(event({ boardId: "board-b", memberId: "m3", kind: "message" }), home);
    await writeState(home, state({ delivered: [first.eventId] }));
    const health = await readWakeConsumerHealth({ home, boardId: "board-a", clock: at(HEARTBEAT) });
    expect(health.status).toBe("ready");
    expect(health.pending).toBe(2);
    expect(health.delivered).toBe(1);
    expect(health.unconfirmed_total).toBe(1);
    expect(health.unconfirmed.map((item) => item.eventId)).toEqual([second.eventId]);
    expect(health.cursor).toBe(third.eventId);
    const all = await readWakeConsumerHealth({ home, clock: at(HEARTBEAT) });
    expect(all.unconfirmed.map((item) => item.eventId)).toEqual([second.eventId, third.eventId]);
    expect(all.unconfirmed_total).toBe(2);
  });

  it("bounds the unconfirmed tail and keeps the total so a gap is never hidden", async () => {
    const home = await makeHome("health-truncated");
    await enable(home);
    const ids = await seedQueue(home, MAX_UNCONFIRMED_WAKES - 1, index => event({ summary: "wake " + index }));
    for (let index = ids.length; index < MAX_UNCONFIRMED_WAKES + 3; index += 1) {
      ids.push((await enqueueWake(event({ summary: "wake " + index }), home)).eventId);
    }
    const health = await readWakeConsumerHealth({ home, clock: at(HEARTBEAT) });
    expect(health.unconfirmed).toHaveLength(MAX_UNCONFIRMED_WAKES);
    expect(health.unconfirmed_total).toBe(MAX_UNCONFIRMED_WAKES + 3);
    expect(health.unconfirmed.map((item) => item.eventId)).toEqual(ids.slice(-MAX_UNCONFIRMED_WAKES));
    expect(health.cursor).toBe(ids[ids.length - 1]);
  });

  it("filters unconfirmed events by conversation before bounding the tail", async () => {
    const home = await makeHome("health-conversation");
    await enable(home);
    const ids = await seedQueue(home, MAX_UNCONFIRMED_WAKES - 1, index => index === 0
      ? event({ conversationId: CONVERSATION_ID, memberId: "mine" })
      : event({ conversationId: HEX_CONVERSATION_ID, summary: "other " + (index - 1) }));
    const mine = { eventId: ids.shift()! };
    for (let index = ids.length; index < MAX_UNCONFIRMED_WAKES + 2; index += 1) {
      ids.push((await enqueueWake(event({ conversationId: HEX_CONVERSATION_ID, summary: "other " + index }), home)).eventId);
    }
    const health = await readWakeConsumerHealth({
      home,
      boardId: "release-board",
      conversationId: CONVERSATION_ID,
      clock: at(HEARTBEAT),
    });
    // The other conversation would have pushed this event out of a post-slice tail.
    expect(health.unconfirmed.map((item) => item.eventId)).toEqual([mine.eventId]);
    expect(health.unconfirmed_total).toBe(1);
    expect(health.unconfirmed.every((item) => item.conversationId === CONVERSATION_ID)).toBe(true);
    expect(health.cursor).toBe(ids[ids.length - 1]);
    const all = await readWakeConsumerHealth({ home, boardId: "release-board", clock: at(HEARTBEAT) });
    expect(all.unconfirmed).toHaveLength(MAX_UNCONFIRMED_WAKES);
    expect(all.unconfirmed.some((item) => item.eventId === mine.eventId)).toBe(false);
    expect(all.unconfirmed.map(item => item.eventId)).toEqual(ids.slice(-MAX_UNCONFIRMED_WAKES));
  });

  it("never reports a failed delivery as delivered and degrades a fresh heartbeat", async () => {
    const home = await makeHome("health-failed");
    await enable(home);
    const sent = await enqueueWake(event({ memberId: "sent" }), home);
    const dead = await enqueueWake(event({ memberId: "dead" }), home);
    await writeState(home, state({
      delivered: [sent.eventId],
      failed: [dead.eventId],
      lastFailure: { at: "2026-12-01T10:00:00.000Z", category: "rate_limited", eventIds: [dead.eventId] },
    }));
    const health = await readWakeConsumerHealth({ home, boardId: "release-board", clock: at("2026-12-01T10:00:01.000Z") });
    expect(health).toMatchObject({
      status: "degraded",
      ready: false,
      degraded: true,
      delivered: 1,
      failed: 1,
      pending: 1,
      unconfirmed_total: 1,
      degraded_reasons: ["delivery_failed"],
    });
    expect(health.unconfirmed.map((item) => item.eventId)).toEqual([dead.eventId]);
    expect(health.last_failure).toMatchObject({ category: "rate_limited", event_ids: [dead.eventId] });
  });

  it("ignores a persisted failure that the queue has already trimmed", async () => {
    const home = await makeHome("health-failed-stale");
    await enable(home);
    await enqueueWake(event(), home);
    await writeState(home, state({
      failed: ["evt_" + "9".repeat(26)],
      lastFailure: { at: "2026-12-01T09:59:00.000Z", category: "nonzero-exit", eventIds: [] },
    }));
    const health = await readWakeConsumerHealth({ home, boardId: "release-board", clock: at("2026-12-01T10:00:01.000Z") });
    // A trimmed dead letter must not keep the consumer degraded forever.
    expect(health).toMatchObject({ status: "ready", ready: true, failed: 0, degraded_reasons: [] });
  });

  it("degrades on a backlog or a future-dated heartbeat instead of trusting them", async () => {
    const backlog = await makeHome("health-backlog");
    await enable(backlog);
    await seedQueue(backlog, MAX_UNCONFIRMED_WAKES - 1, index => event({ summary: "backlog " + index }));
    for (let index = MAX_UNCONFIRMED_WAKES - 1; index <= MAX_UNCONFIRMED_WAKES; index += 1) {
      await enqueueWake(event({ summary: "backlog " + index }), backlog);
    }
    await writeState(backlog, state());
    const backlogged = await readWakeConsumerHealth({ home: backlog, clock: at("2026-12-01T10:00:01.000Z") });
    expect(backlogged).toMatchObject({
      status: "degraded",
      ready: false,
      degraded: true,
      pending: MAX_UNCONFIRMED_WAKES + 1,
      degraded_reasons: ["backlog"],
    });

    const skewed = await makeHome("health-clock-skew");
    await enable(skewed);
    await enqueueWake(event(), skewed);
    await writeState(skewed, state());
    const future = await readWakeConsumerHealth({ home: skewed, clock: at("2026-12-01T09:59:54.000Z") });
    expect(future).toMatchObject({
      status: "degraded",
      ready: false,
      degraded: true,
      degraded_reasons: ["clock_skew"],
    });
  });

  it("reports the last delivery failure without prompt text", async () => {
    const home = await makeHome("health-failure");
    await enable(home);
    await writeState(home, state({
      lastAckAt: "2026-12-01T09:59:30.000Z",
      lastFailure: { at: "2026-12-01T09:59:30.000Z", category: "rate_limited", eventIds: [] },
    }));
    const health = await readWakeConsumerHealth({ home, clock: at(HEARTBEAT) });
    expect(health.last_failure).toEqual({
      at: "2026-12-01T09:59:30.000Z",
      category: "rate_limited",
      event_ids: [],
    });
    expect(health.last_ack_at).toBe("2026-12-01T09:59:30.000Z");
  });

  it("reports a proactive help request once and stops reminding after delivery", async () => {
    const home = await makeHome("health-help-request");
    await enable(home);
    const request = await enqueueWake(
      event({ kind: "message", summary: "Lead, I need a decision on the migration" }),
      home,
    );
    await writeState(home, state());
    const first = await readWakeConsumerHealth({
      home,
      boardId: "release-board",
      conversationId: CONVERSATION_ID,
      clock: at(HEARTBEAT),
    });
    // One team_send_message to the Lead is one reminder, never a reminder loop.
    expect(first.unconfirmed.map((item) => item.eventId)).toEqual([request.eventId]);
    expect(first.unconfirmed[0]).toMatchObject({
      kind: "message",
      boardId: "release-board",
      conversationId: CONVERSATION_ID,
      summary: "Lead, I need a decision on the migration",
    });
    expect(first.unconfirmed_total).toBe(1);
    const second = await readWakeConsumerHealth({
      home,
      boardId: "release-board",
      conversationId: CONVERSATION_ID,
      clock: at(HEARTBEAT),
    });
    expect(second.unconfirmed.map((item) => item.eventId)).toEqual([request.eventId]);
    // Once the consumer delivers it, the same read stops reminding and keeps the ack.
    await writeState(home, state({ delivered: [request.eventId], lastAckAt: HEARTBEAT }));
    const delivered = await readWakeConsumerHealth({
      home,
      boardId: "release-board",
      conversationId: CONVERSATION_ID,
      clock: at(HEARTBEAT),
    });
    expect(delivered).toMatchObject({
      status: "ready",
      ready: true,
      pending: 0,
      unconfirmed_total: 0,
      delivered: 1,
      last_ack_at: HEARTBEAT,
    });
    expect(delivered.unconfirmed).toEqual([]);
  });

  it("degrades instead of throwing for an invalid heartbeat or an unknown home", async () => {
    const home = await makeHome("health-broken");
    await enable(home);
    await writeFile(
      path.join(teamDirectory(home), WAKE_CONSUMER_STATE_FILE_NAME),
      JSON.stringify(state({ heartbeatAt: "not-a-time" })),
      "utf8",
    );
    expect(await readWakeConsumerHealth({ home, clock: at(HEARTBEAT) }))
      .toMatchObject({ status: "starting", ready: false });
    const missing = await readWakeConsumerHealth({ home: path.join(root, "does-not-exist-health") });
    expect(missing).toMatchObject({ enabled: false, status: "disabled" });
  });
});
