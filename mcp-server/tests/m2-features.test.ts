/**
 * v0.4.0 M2 feature suite (hermetic).
 *
 * Covers task-level scoped Git attribution, the one-click Sidecar enable,
 * board archive/cleanup/preference (including the temp-directory non-shadowing
 * regression), the killed-member topology fix, in-place model switching,
 * external-only retry-with-model and the
 * `global` default scope of the MCP settings tools.
 *
 * Isolation contract: every case runs inside a fresh `mkdtemp` directory and
 * re-points `HOME`, `USERPROFILE`, `APPDATA` and `LOCALAPPDATA` at a per-test home
 * directory before any module can resolve a per-user path, so no test can ever
 * touch the real `~/.gemini/config/config.json` or `recent-boards.json`. The one
 * MCP stdio case launches the built server with the same isolated home and a temp
 * working directory. Provider streams are scripted in-process; the cleanup
 * regression uses only the real loopback runtime-control channel. No external
 * service or credential is needed.
 */
import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { build } from 'esbuild';

import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { AssistantMessage, TranscriptContext, Usage } from '@earendil-works/pi-ai';
import type { StreamFn } from '@earendil-works/pi-agent-core';

import { ACTIVITY_COMPLETED_MS, ACTIVITY_FILE_NAME, readBoardActivity, updateBoardActivity } from '../src/activity.js';
import { EXTERNAL_MODEL_PROVIDER_ID } from '../src/external/model-factory.js';
import { ExternalRuntime } from '../src/external/runtime.js';
import type { MemberSnapshot } from '../src/external/runtime.js';
import { TranscriptStore } from '../src/external/transcripts.js';
import { TaskProjection } from '../src/projection.js';
import { startRuntimeControlServer } from '../src/runtime-control.js';
import { TaskBoard } from '../src/task-board.js';
import type { CompactTaskView } from '../src/types.js';
import {
  archiveBoard,
  cleanupCompletedBoards,
  isTempWorkspacePath,
  pickPreferredBoard,
  scanWorkspaceBoards,
} from '../src/ui/board-recovery.js';
import type { AvailableBoard } from '../src/ui/board-recovery.js';
import { TASK_DIFF_PATCH_MAX_BYTES, getScopedTaskDiff } from '../src/ui/task-diff.js';
import { enableSidecarConfig } from '../src/wake-queue.js';

/** Neutral placeholder credential value; never a real or key-shaped secret. */
const MODEL_KEY_VALUE = 'test-val-123';
/** A version-4 UUID that satisfies every conversation-id validator. */
const CONVERSATION_ID = '3f1a2b3c-4d5e-4f60-8a9b-0c1d2e3f4a5b';
const STATE_DIR = '.agent-team';
const BOARD_ID = 'default';
const ENV_KEYS = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'] as const;

const SESSION_ROOT = mkdtempSync(join(tmpdir(), 'agent-team-m2-features-'));
const SAVED_ENV = new Map<string, string | undefined>();
const OPEN_BOARDS: TaskBoard[] = [];
const OPEN_RUNTIMES: ExternalRuntime[] = [];
const OPEN_TRANSPORTS: StdioClientTransport[] = [];
const PENDING_TIMERS: NodeJS.Timeout[] = [];

let home = '';

/** Every temp directory of this suite lives under one removable session root. */
function makeTemp(prefix: string): string {
  return mkdtempSync(join(SESSION_ROOT, prefix));
}

beforeEach(() => {
  SAVED_ENV.clear();
  for (const key of ENV_KEYS) SAVED_ENV.set(key, process.env[key]);
  home = makeTemp('home-');
  for (const key of ENV_KEYS) process.env[key] = home;
});

afterEach(async () => {
  while (PENDING_TIMERS.length > 0) clearTimeout(PENDING_TIMERS.pop());
  for (const transport of OPEN_TRANSPORTS.splice(0)) await transport.close().catch(() => undefined);
  for (const runtime of OPEN_RUNTIMES.splice(0)) await runtime.close().catch(() => undefined);
  for (const board of OPEN_BOARDS.splice(0)) await Promise.resolve(board.close()).catch(() => undefined);
  for (const key of ENV_KEYS) {
    const previous = SAVED_ENV.get(key);
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
  SAVED_ENV.clear();
});

afterAll(() => {
  rmSync(SESSION_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function trackBoard(board: TaskBoard): TaskBoard {
  OPEN_BOARDS.push(board);
  return board;
}

function openBoard(workspaceRoot: string, boardId = BOARD_ID): TaskBoard {
  return trackBoard(new TaskBoard({ workspaceRoot, boardId }));
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => {
    const timer = setTimeout(done, ms);
    timer.unref?.();
    PENDING_TIMERS.push(timer);
  });
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 10_000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await sleep(10);
  }
  throw new Error('timed out waiting for ' + label);
}

/** Awaits one expected failure and returns its code/message for assertions. */
async function failureOf(run: () => Promise<unknown>): Promise<{ code?: string; message?: string; name?: string }> {
  try {
    await run();
  } catch (error) {
    const value = error as { code?: unknown; message?: unknown; name?: unknown };
    return {
      ...(typeof value.code === 'string' ? { code: value.code } : {}),
      ...(typeof value.message === 'string' ? { message: value.message } : {}),
      ...(typeof value.name === 'string' ? { name: value.name } : {}),
    };
  }
  throw new Error('the call was expected to fail but resolved');
}

function signal(): AbortSignal {
  return new AbortController().signal;
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  return new Promise<string>((yes, no) => {
    execFile(
      'git',
      ['-c', 'user.email=team@example.invalid', '-c', 'user.name=Team Test', ...args],
      {
        cwd,
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
        timeout: 30_000,
        windowsHide: true,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (error === null) {
          yes(typeof stdout === 'string' ? stdout : '');
          return;
        }
        no(new Error('git ' + args.join(' ') + ' failed: ' + String(stderr)));
      },
    );
  });
}

/* -------------------------------------------------------------------------- */
/* 1. Task-level scoped Git diff                                              */
/* -------------------------------------------------------------------------- */

describe('task-level scoped Git diff', { timeout: 30_000 }, () => {
  async function gitWorkspace(): Promise<string> {
    const workspace = makeTemp('diff-ws-');
    mkdirSync(join(workspace, 'src'), { recursive: true });
    writeFileSync(join(workspace, 'src', 'a.ts'), 'export const a = 1;\n');
    writeFileSync(join(workspace, 'src', 'other.ts'), 'export const other = 1;\n');
    writeFileSync(join(workspace, 'notes.txt'), 'notes\n');
    await git(workspace, ['init', '--quiet']);
    await git(workspace, ['add', '.']);
    await git(workspace, ['commit', '--quiet', '-m', 'initial']);
    return workspace;
  }

  function dirty(workspace: string, options: { large?: boolean } = {}): void {
    const replacement = options.large === true
      ? Array.from({ length: 400 }, (_value, index) =>
        'export const value' + index + ' = "a fairly long replacement line for the diff cap";').join('\n')
      : 'export const a = 2;';
    writeFileSync(join(workspace, 'src', 'a.ts'), replacement + '\n');
    writeFileSync(join(workspace, 'src', 'other.ts'), 'export const other = 2;\n');
    writeFileSync(join(workspace, 'notes.txt'), 'notes changed\n');
    writeFileSync(join(workspace, '.env'), 'SETTING=fixture\n');
    mkdirSync(join(workspace, '.agent-team'), { recursive: true });
    writeFileSync(join(workspace, '.agent-team', 'secret.txt'), 'team state\n');
  }

  it('returns task text only for an explicit detail request and never falls back to unredacted text', async () => {
    const board = openBoard(makeTemp('detail-'));
    const task = await board.createTask({ subject: 'Subject', description: 'Line one\nprivate value' });
    const options = { taskId: task.id, includeDescription: true };
    expect(await getScopedTaskDiff(board, { taskId: task.id })).not.toHaveProperty('description');
    const detail = await getScopedTaskDiff(board, { ...options, redact: text => text.replace('private value', '[redacted]') });
    expect(detail).toMatchObject({ description: 'Line one\n[redacted]', skipped_unscoped: true });
    const failure = await getScopedTaskDiff(board, { ...options, redact: () => { throw new Error('unavailable'); } });
    expect(failure).not.toHaveProperty('description');
  });

  it('skips Git entirely for an unscoped task', async () => {
    const workspace = await gitWorkspace();
    dirty(workspace);
    const board = openBoard(workspace);
    const task = await board.createTask({
      subject: 'unscoped task',
      description: 'declares no write scope at all',
      caller: 'lead',
    });
    const result = await getScopedTaskDiff(board, { taskId: task.id });
    expect(result.skipped_unscoped).toBe(true);
    expect(result.message).toBe('未声明 write_scopes，已跳过自动归因');
    expect(result.files).toEqual([]);
    expect(result.patch).toBe('');
    expect(result.scoped).toBe(false);
    expect(result.available).toBe(true);
  });

  it('reads the whole workspace when the fallback is requested explicitly', async () => {
    const workspace = await gitWorkspace();
    dirty(workspace);
    const board = openBoard(workspace);
    const task = await board.createTask({
      subject: 'unscoped task',
      description: 'explicit whole-workspace attribution',
      caller: 'lead',
    });
    const result = await getScopedTaskDiff(board, { taskId: task.id, includeWorkspaceFallback: true });
    expect(result.skipped_unscoped).toBeUndefined();
    expect(result.available).toBe(true);
    expect(result.scoped).toBe(false);
    const paths = result.files.map((file) => file.path);
    expect(paths).toContain('src/a.ts');
    expect(paths).toContain('src/other.ts');
    expect(paths).toContain('notes.txt');
    expect(paths).not.toContain('.env');
    expect(result.patch).toContain('src/a.ts');
    expect(result.patch).toContain('src/other.ts');
    expect(result.patch).not.toContain('.agent-team');
  });

  it('attributes only the declared scope and caps the patch at 16 KiB', async () => {
    const workspace = await gitWorkspace();
    dirty(workspace, { large: true });
    const board = openBoard(workspace);
    const task = await board.createTask({
      subject: 'scoped task',
      description: 'only src/a.ts belongs to this task',
      writeScopes: ['src/a.ts'],
      caller: 'lead',
    });
    const result = await getScopedTaskDiff(board, { taskId: task.id });
    expect(result.available).toBe(true);
    expect(result.scoped).toBe(true);
    expect(result.skipped_unscoped).toBeUndefined();
    const paths = result.files.map((file) => file.path);
    expect(paths).toEqual(['src/a.ts']);
    expect(paths).not.toContain('src/other.ts');
    expect(paths).not.toContain('notes.txt');
    expect(paths).not.toContain('.env');
    expect(result.patch).toContain('src/a.ts');
    expect(result.patch).not.toContain('src/other.ts');
    expect(result.patch).not.toContain('notes changed');
    expect(result.patch).not.toContain('.agent-team');
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.patch, 'utf8')).toBeLessThanOrEqual(TASK_DIFF_PATCH_MAX_BYTES);
  });

  it('skips attribution when every declared scope is filtered as protected', async () => {
    const workspace = await gitWorkspace();
    dirty(workspace);
    const board = openBoard(workspace);
    const task = await board.createTask({
      subject: 'protected scope task',
      description: 'declares only team state',
      writeScopes: ['.agent-team/secret.txt'],
      caller: 'lead',
    });
    const result = await getScopedTaskDiff(board, { taskId: task.id });
    expect(result.skipped_unscoped).toBeUndefined();
    expect(result.scoped).toBe(false);
    expect(result.available).toBe(true);
    expect(result.files).toEqual([]);
    expect(result.message).toBe('write_scopes 均被安全策略过滤，已跳过自动归因');
  });

  it('reports a non-git workspace as unavailable instead of throwing', async () => {
    const workspace = makeTemp('diff-nonrepo-');
    const board = openBoard(workspace);
    const task = await board.createTask({
      subject: 'no repository',
      description: 'plain temp directory',
      writeScopes: ['src/a.ts'],
      caller: 'lead',
    });
    const result = await getScopedTaskDiff(board, { taskId: task.id });
    expect(result.available).toBe(false);
    expect(result.files).toEqual([]);
    expect(result.truncated).toBe(false);
    expect(result.message).toBe('当前工作区不是 Git 仓库');
  });
});

/* -------------------------------------------------------------------------- */
/* 2. One-click Sidecar enable                                                */
/* -------------------------------------------------------------------------- */

describe('one-click Sidecar enable', () => {
  function configPath(): string {
    return join(home, '.gemini', 'config', 'config.json');
  }

  it('creates the host config when it does not exist', async () => {
    const result = await enableSidecarConfig(home);
    expect(result.enabled).toBe(true);
    expect(result.created).toBe(true);
    expect(result.path).toBe(configPath());
    expect(existsSync(configPath())).toBe(true);
    const document: unknown = JSON.parse(readFileSync(configPath(), 'utf8'));
    expect(document).toEqual({ sidecars: { 'agent-team/team-wake': { enabled: true } } });
  });

  it('preserves every existing host key while enabling the Sidecar', async () => {
    const directory = join(home, '.gemini', 'config');
    mkdirSync(directory, { recursive: true });
    const original = {
      theme: 'dark',
      telemetry: { enabled: false, endpoint: 'https://telemetry.example.test/collect' },
      sidecars: {
        'other/plugin': { enabled: false, settings: { level: 2 } },
        'agent-team/team-wake': { custom: 42 },
      },
    };
    writeFileSync(configPath(), JSON.stringify(original, null, 2) + '\n');

    const result = await enableSidecarConfig(home);
    expect(result.created).toBe(false);
    expect(result.enabled).toBe(true);
    expect(result.path).toBe(configPath());
    const document: unknown = JSON.parse(readFileSync(configPath(), 'utf8'));
    expect(document).toEqual({
      theme: 'dark',
      telemetry: { enabled: false, endpoint: 'https://telemetry.example.test/collect' },
      sidecars: {
        'other/plugin': { enabled: false, settings: { level: 2 } },
        'agent-team/team-wake': { custom: 42, enabled: true },
      },
    });
  });

  it('preserves host-registered Sidecar metadata and leaves sibling entries unchanged', async () => {
    mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
    const wakeEntry = { projectId: 'team-project', schemaVersion: 1 };
    const siblingEntry = { projectId: 'other-project', schemaVersion: 1 };
    writeFileSync(configPath(), JSON.stringify({
      sidecars: { 'agent-team/team-wake': wakeEntry, 'other/plugin': siblingEntry },
    }));

    expect(await enableSidecarConfig(home)).toMatchObject({ enabled: true, created: false });
    expect(JSON.parse(readFileSync(configPath(), 'utf8'))).toEqual({
      sidecars: { 'agent-team/team-wake': { ...wakeEntry, enabled: true }, 'other/plugin': siblingEntry },
    });
  });

  it('refuses to overwrite a malformed host config and leaves it untouched', async () => {
    const directory = join(home, '.gemini', 'config');
    mkdirSync(directory, { recursive: true });
    const malformed = '{"theme": "dark", "sidecars": {';
    writeFileSync(configPath(), malformed);

    const failure = await failureOf(() => enableSidecarConfig(home));
    expect(failure.code).toBe('TEAM_INVALID_ARGUMENT');
    expect(failure.name).toBe('TeamError');
    expect(readFileSync(configPath(), 'utf8')).toBe(malformed);
    expect(existsSync(configPath() + '.tmp')).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* 3. Board archive, cleanup and preference                                   */
/* -------------------------------------------------------------------------- */

function availableBoard(overrides: Partial<AvailableBoard> & { workspace_root: string }): AvailableBoard {
  return {
    board_id: 'default',
    updated_at: '2026-01-01T00:00:00.000Z',
    task_count: 0,
    ...overrides,
  };
}

/** A path that is guaranteed not to live under the OS temp directory. */
function nonTempWorkspace(...segments: readonly string[]): string {
  return join(process.cwd(), ...segments);
}

describe('board archive and cleanup', () => {
  it('hides an archived board but keeps its journal and can unarchive it', async () => {
    const workspace = makeTemp('archive-ws-');
    const board = openBoard(workspace);
    await board.createTask({ subject: 'archived work', description: 'stays on disk', caller: 'lead' });
    await board.close();
    const journalFile = join(workspace, STATE_DIR, BOARD_ID, 'journal.jsonl');
    const journal = readFileSync(journalFile, 'utf8');
    expect(journal.length).toBeGreaterThan(0);

    const visible = await scanWorkspaceBoards(workspace, STATE_DIR, signal());
    expect(visible.map((entry) => entry.board_id)).toEqual([BOARD_ID]);

    const receipt = await archiveBoard(workspace, STATE_DIR, BOARD_ID, true);
    expect(receipt.board_id).toBe(BOARD_ID);
    expect(receipt.archived).toBe(true);
    expect(typeof receipt.archived_at).toBe('string');
    expect(receipt.archived_at).toMatch(/^\d{4}-\d{2}-\d{2}T/u);

    expect(await scanWorkspaceBoards(workspace, STATE_DIR, signal())).toEqual([]);
    const withArchived = await scanWorkspaceBoards(workspace, STATE_DIR, signal(), { includeArchived: true });
    expect(withArchived).toHaveLength(1);
    expect(withArchived[0]).toMatchObject({ board_id: BOARD_ID, archived: true, task_count: 1 });
    expect(typeof withArchived[0]?.archived_at).toBe('string');
    // The journal is never rewritten by an archive decision.
    expect(readFileSync(journalFile, 'utf8')).toBe(journal);
    const marker: unknown = JSON.parse(readFileSync(join(workspace, STATE_DIR, BOARD_ID, 'archive.json'), 'utf8'));
    expect(marker).toMatchObject({ archived: true });

    const undone = await archiveBoard(workspace, STATE_DIR, BOARD_ID, false);
    expect(undone).toEqual({ board_id: BOARD_ID, archived: false });
    expect(existsSync(join(workspace, STATE_DIR, BOARD_ID, 'archive.json'))).toBe(false);
    const back = await scanWorkspaceBoards(workspace, STATE_DIR, signal());
    expect(back.map((entry) => entry.board_id)).toEqual([BOARD_ID]);

    const unknown = await failureOf(() => archiveBoard(workspace, STATE_DIR, 'missing-board', true));
    expect(unknown.code).toBe('TEAM_INVALID_ARGUMENT');
  });

  it('only replays hidden archived journals when explicitly included', async () => {
    const workspace = makeTemp('archive-precheck-');
    const fixtures = [
      ['archived', '{"archived":true}', '2026-01-03T00:00:00Z'],
      ['false-marker', '{"archived":false}', '2026-01-01T00:00:00Z'],
      ['corrupt-marker', '{', '2026-01-02T00:00:00Z'],
      ['no-marker', undefined, '2026-01-01T00:00:00Z'],
    ] as const;
    const archivedDir = join(workspace, STATE_DIR, 'archived');
    for (const [boardId, marker, updated] of fixtures) {
      const board = openBoard(workspace, boardId);
      await board.createTask({ subject: boardId, description: 'scan fixture', caller: 'lead' });
      await board.close();
      const directory = join(workspace, STATE_DIR, boardId);
      utimesSync(join(directory, 'journal.jsonl'), new Date(updated), new Date(updated));
      if (marker !== undefined) writeFileSync(join(directory, 'archive.json'), marker);
    }
    await updateBoardActivity({ workspaceRoot: workspace, stateDir: STATE_DIR, boardId: 'archived' }, (document) => {
      document.lead_conversation_id = CONVERSATION_ID;
    });
    expect(existsSync(join(archivedDir, ACTIVITY_FILE_NAME))).toBe(true);

    const replay = vi.spyOn(TaskProjection.prototype, 'applyLine');
    try {
      const visible = await scanWorkspaceBoards(workspace, STATE_DIR, signal());
      expect(visible.map(({ board_id, task_count, archived }) => [board_id, task_count, archived])).toEqual([
        ['corrupt-marker', 1, undefined], ['false-marker', 1, undefined], ['no-marker', 1, undefined],
      ]);
      expect(pickPreferredBoard(visible)?.board_id).toBe('corrupt-marker');
      expect(replay.mock.calls).toHaveLength(3);
      expect(replay.mock.calls.every(([line]) => !line.includes('"subject":"archived"'))).toBe(true);

      replay.mockClear();
      const all = await scanWorkspaceBoards(workspace, STATE_DIR, signal(), { includeArchived: true });
      expect(all.map(({ board_id }) => board_id)).toEqual(['archived', 'corrupt-marker', 'false-marker', 'no-marker']);
      expect(all[0]).toMatchObject({ archived: true, task_count: 1, lead_conversation_id: CONVERSATION_ID });
      // The visible, unchanged journals were summarized by the first scan.
      expect(replay.mock.calls).toHaveLength(1);
      expect(replay.mock.calls[0]?.[0]).toContain('"subject":"archived"');
    } finally {
      replay.mockRestore();
    }
  });

  it('does not count hidden boards toward the 256-board menu limit', async () => {
    const workspace = makeTemp('archive-limit-');
    for (let index = 0; index <= 256; index++) {
      const directory = join(workspace, STATE_DIR, `board-${index}`);
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, 'journal.jsonl'), '');
      if (index === 0) writeFileSync(join(directory, 'archive.json'), '{"archived":true}');
    }
    const visible = await scanWorkspaceBoards(workspace, STATE_DIR, signal());
    expect(visible).toHaveLength(256);
    expect(visible.map(({ board_id }) => board_id)).not.toContain('board-0');
    expect(await scanWorkspaceBoards(workspace, STATE_DIR, signal(), { includeArchived: true })).toHaveLength(256);
  }, 15_000);

  it('archives completed inactive boards and skips unfinished or active ones', async () => {
    const workspace = makeTemp('cleanup-ws-');

    const done = openBoard(workspace, 'done');
    const finished = await done.createTask({ subject: 'done work', description: 'complete', caller: 'lead' });
    const claimed = await done.updateTask({
      taskId: finished.id,
      expectedRevision: finished.revision,
      action: 'claim',
      caller: 'lead',
      callerRole: 'lead',
    });
    await done.updateTask({
      taskId: claimed.id,
      expectedRevision: claimed.revision,
      action: 'complete',
      caller: 'lead',
      callerRole: 'lead',
      output: 'checks passed',
    });
    await done.close();

    const wip = openBoard(workspace, 'wip');
    await wip.createTask({ subject: 'unfinished work', description: 'still pending', caller: 'lead' });
    await wip.close();

    const busy = openBoard(workspace, 'busy');
    const busyTask = await busy.createTask({ subject: 'busy work', description: 'complete but live', caller: 'lead' });
    const busyClaimed = await busy.updateTask({
      taskId: busyTask.id,
      expectedRevision: busyTask.revision,
      action: 'claim',
      caller: 'lead',
      callerRole: 'lead',
    });
    await busy.updateTask({
      taskId: busyClaimed.id,
      expectedRevision: busyClaimed.revision,
      action: 'complete',
      caller: 'lead',
      callerRole: 'lead',
      output: 'done, member still live',
    });
    await busy.close();

    const result = await cleanupCompletedBoards(workspace, STATE_DIR, signal(), new Set(['busy']));
    expect(result.archived).toEqual(['done']);
    expect(result.skipped).toContain('wip');
    expect(result.skipped).toContain('busy');

    const visible = await scanWorkspaceBoards(workspace, STATE_DIR, signal());
    expect(visible.map((entry) => entry.board_id).sort()).toEqual(['busy', 'wip']);
    const everything = await scanWorkspaceBoards(workspace, STATE_DIR, signal(), { includeArchived: true });
    expect(everything.map((entry) => entry.board_id).sort()).toEqual(['busy', 'done', 'wip']);
    expect(everything.find((entry) => entry.board_id === 'done')?.archived).toBe(true);

    // A second run with the same live set is idempotent: an archived board is not
    // archived twice and the live board is still left alone.
    const again = await cleanupCompletedBoards(workspace, STATE_DIR, signal(), new Set(['busy']));
    expect(again.archived).toEqual([]);
  });

  it('reports active tasks, running members and the lead conversation of a board', async () => {
    const workspace = makeTemp('scan-ws-');
    const board = openBoard(workspace);
    const task = await board.createTask({ subject: 'live work', description: 'in progress', caller: 'lead' });
    await board.updateTask({
      taskId: task.id,
      expectedRevision: task.revision,
      action: 'claim',
      caller: 'lead',
      callerRole: 'lead',
    });
    await board.close();

    const at = new Date().toISOString();
    await updateBoardActivity({ workspaceRoot: workspace, stateDir: STATE_DIR, boardId: BOARD_ID }, (document) => {
      document.lead_conversation_id = CONVERSATION_ID;
      document.members.push({
        member_id: 'ext:live-worker',
        label: 'live-worker',
        kind: 'external',
        role: 'worker',
        state: 'coding',
        state_at: at,
        updated_at: at,
        logs: [],
      });
    });
    const boards = await scanWorkspaceBoards(workspace, STATE_DIR, signal());
    expect(boards).toHaveLength(1);
    expect(boards[0]).toMatchObject({
      board_id: BOARD_ID,
      active_task_count: 1,
      running_member_count: 1,
      lead_conversation_id: CONVERSATION_ID,
    });
    expect(boards[0]?.archived).toBeUndefined();
  });

  it('prefers the matching conversation, then running, active, and non-empty boards', () => {
    const now = Date.parse('2026-02-01T00:00:00.000Z');
    const at = (offsetMs: number): string => new Date(now + offsetMs).toISOString();
    const convBoard = availableBoard({
      workspace_root: nonTempWorkspace('m2-fixtures', 'conv'),
      board_id: 'conv',
      lead_conversation_id: CONVERSATION_ID,
      updated_at: at(-4000),
    });
    const runningBoard = availableBoard({
      workspace_root: nonTempWorkspace('m2-fixtures', 'running'),
      board_id: 'running',
      running_member_count: 2,
      updated_at: at(3000),
    });
    const activeTaskBoard = availableBoard({
      workspace_root: nonTempWorkspace('m2-fixtures', 'active'),
      board_id: 'active',
      active_task_count: 1,
      updated_at: at(1000),
    });
    const nonEmptyBoard = availableBoard({
      workspace_root: nonTempWorkspace('m2-fixtures', 'non-empty'),
      board_id: 'non-empty',
      task_count: 3,
      updated_at: at(-1000),
    });
    const emptyBoard = availableBoard({
      workspace_root: nonTempWorkspace('m2-fixtures', 'empty'),
      board_id: 'default',
      updated_at: at(9000),
    });
    const choices = [emptyBoard, nonEmptyBoard, activeTaskBoard, runningBoard, convBoard];

    expect(pickPreferredBoard([])).toBeUndefined();
    // The conversation match outranks every other signal, even an older board.
    expect(pickPreferredBoard(choices, { conversationId: CONVERSATION_ID })).toBe(convBoard);
    // Without a conversation hint the board with running members wins.
    expect(pickPreferredBoard(choices)).toBe(runningBoard);
    expect(pickPreferredBoard(choices.filter((board) => board !== convBoard))).toBe(runningBoard);
    expect(pickPreferredBoard(choices.filter((board) => board !== convBoard && board !== runningBoard)))
      .toBe(activeTaskBoard);
    // An empty "default" board never wins over a non-empty one, even when it is newer.
    expect(pickPreferredBoard([emptyBoard, nonEmptyBoard])).toBe(nonEmptyBoard);
    expect(pickPreferredBoard([emptyBoard])).toBe(emptyBoard);
  });

  it('never lets a temp-directory board shadow a real workspace board', () => {
    const tempWorkspace = join(tmpdir(), 'agent-team-m2-temp-shadow');
    const realWorkspace = nonTempWorkspace('examples', 'm2-workspace');
    expect(isTempWorkspacePath(tempWorkspace)).toBe(true);
    expect(isTempWorkspacePath(tmpdir())).toBe(true);
    expect(isTempWorkspacePath(realWorkspace)).toBe(false);

    const tempBoard = availableBoard({
      workspace_root: tempWorkspace,
      board_id: 'default',
      task_count: 1,
      updated_at: '2026-03-01T00:00:00.000Z',
    });
    const realBoard = availableBoard({
      workspace_root: realWorkspace,
      board_id: 'default',
      task_count: 0,
      updated_at: '2026-01-01T00:00:00.000Z',
    });
    const recent = [
      { workspace_root: tempWorkspace, board_id: 'default', updated_at: '2026-03-01T00:00:00.000Z' },
      { workspace_root: realWorkspace, board_id: 'default', updated_at: '2026-01-01T00:00:00.000Z' },
    ];
    // Entry #1 is the temp board and it is newer, yet the real workspace wins.
    expect(pickPreferredBoard([tempBoard, realBoard], { recent })).toBe(realBoard);
    // Without a non-temp choice a temp board is still selectable instead of vanishing.
    expect(pickPreferredBoard([tempBoard], { recent })).toBe(tempBoard);
    // A board of a temp workspace is not automatically archived or hidden.
    expect(pickPreferredBoard([tempBoard, availableBoard({
      workspace_root: realWorkspace,
      board_id: 'b',
      archived: true,
    })])).toBe(tempBoard);
  });
});

/* -------------------------------------------------------------------------- */
/* 4. Killed-member topology                                                  */
/* -------------------------------------------------------------------------- */

interface RuntimeFixture {
  workspace: string;
  board: TaskBoard;
  runtime: ExternalRuntime;
}

function modelEntry(modelId: string): Record<string, unknown> {
  return {
    protocol: 'openai-completions',
    baseUrl: 'http://127.0.0.1:9/v1',
    modelId,
    apiKey: MODEL_KEY_VALUE,
  };
}

function writeModels(workspace: string, models: Record<string, unknown>): void {
  const directory = join(workspace, STATE_DIR);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'models.json'), JSON.stringify({ models }));
}

function runtimeFixture(streamFn: StreamFn): RuntimeFixture {
  const workspace = makeTemp('runtime-ws-');
  writeModels(workspace, { alpha: modelEntry('model-alpha'), beta: modelEntry('model-beta') });
  const board = openBoard(workspace);
  const runtime = new ExternalRuntime({
    policyText: 'You are an authorized workspace teammate on this team board.',
    env: { ...process.env },
    globalConfigPath: join(makeTemp('runtime-global-'), 'models.json'),
    streamFn,
    wakeWriter: async () => undefined,
  });
  OPEN_RUNTIMES.push(runtime);
  return { workspace, board, runtime };
}

const ASSISTANT_USAGE: Usage = {
  input: 10,
  output: 5,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 15,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistantMessage(
  text: string,
  stopReason: 'stop' | 'error' | 'aborted' = 'stop',
  options: { errorMessage?: string } = {},
): AssistantMessage {
  const message: AssistantMessage = {
    role: 'assistant',
    content: text.length === 0 ? [] : [{ type: 'text', text }],
    api: 'openai-completions',
    provider: EXTERNAL_MODEL_PROVIDER_ID,
    model: 'model-alpha',
    usage: ASSISTANT_USAGE,
    stopReason,
    timestamp: Date.now(),
  };
  if (options.errorMessage !== undefined) message.errorMessage = options.errorMessage;
  return message;
}

/** A provider stream that answers one assistant turn without any network. */
function streamText(text: string): StreamFn {
  return () => {
    const stream = createAssistantMessageEventStream();
    const message = assistantMessage(text);
    const partial: AssistantMessage = { ...message, content: [], stopReason: 'pending' };
    stream.push({ type: 'start', partial });
    stream.push({ type: 'done', reason: 'stop', message });
    stream.end(message);
    return stream;
  };
}

/** A provider stream whose first request throws, which the runtime records as a failure. */
function failingStream(reason: string): StreamFn {
  return () => {
    throw new Error(reason);
  };
}

async function spawnWorker(
  fixture: RuntimeFixture,
  name = 'worker',
  modelAlias = 'alpha',
): Promise<string> {
  const spawned = await fixture.runtime.spawn(fixture.board, {
    name,
    modelAlias,
    rolePrompt: 'You do the work assigned on the team board.',
    initialMessage: 'Begin the assigned work.',
  });
  return spawned.member_id;
}

async function waitForIdle(fixture: RuntimeFixture, memberId: string): Promise<MemberSnapshot> {
  let snapshot: MemberSnapshot | undefined;
  await waitFor(async () => {
    snapshot = (await fixture.runtime.status(fixture.board, memberId)) as MemberSnapshot;
    return snapshot.status !== 'running';
  }, 'member ' + memberId + ' to settle');
  if (snapshot === undefined) throw new Error('the member snapshot was never read');
  return snapshot;
}

async function activityMember(workspace: string, memberId: string) {
  const document = await readBoardActivity(workspace, STATE_DIR, BOARD_ID);
  return document?.members.find((member) => member.member_id === memberId);
}

describe('killed-member topology', () => {
  it('reports a member that finished cleanly and was then reaped as completed', async () => {
    const fixture = runtimeFixture(streamText('The assigned work is done.'));
    const memberId = await spawnWorker(fixture);
    const settled = await waitForIdle(fixture, memberId);
    expect(settled.status).toBe('idle');
    expect(settled.last_error).toBeUndefined();

    const killed = await fixture.runtime.kill(fixture.board, memberId);
    expect(killed.status).toBe('killed');

    const member = await activityMember(fixture.workspace, memberId);
    expect(member?.state).toBe('completed');
    expect(member?.state).not.toBe('error');
  });

  it('reports a member whose run truly failed as an error', async () => {
    const fixture = runtimeFixture(failingStream('the provider rejected the request'));
    const memberId = await spawnWorker(fixture);
    await waitFor(async () => {
      const snapshot = (await fixture.runtime.status(fixture.board, memberId)) as MemberSnapshot;
      return snapshot.status === 'failed';
    }, 'the member run to fail');
    const failed = (await fixture.runtime.status(fixture.board, memberId)) as MemberSnapshot;
    expect(failed.status).toBe('failed');
    expect(failed.last_error).toContain('provider rejected');

    await fixture.runtime.kill(fixture.board, memberId);
    const member = await activityMember(fixture.workspace, memberId);
    expect(member?.state).toBe('error');
    expect(member?.state).not.toBe('completed');
  });

  it('keeps live members ahead of finished ones in the persisted activity document', async () => {
    const workspace = makeTemp('activity-order-');
    const board = openBoard(workspace);
    await board.createTask({ subject: 'order fixture', description: 'activity order', caller: 'lead' });
    await board.close();
    const scope = { workspaceRoot: workspace, stateDir: STATE_DIR, boardId: BOARD_ID };
    // A "completed" member is downgraded to idle after four seconds, so the
    // fixtures stay inside that window while keeping distinct update times.
    const now = Date.now();
    await updateBoardActivity(scope, (document) => {
      const at = (offsetMs: number): string => new Date(now + offsetMs).toISOString();
      document.members.push(
        {
          member_id: 'ext:finished-older',
          label: 'finished-older',
          kind: 'external',
          role: 'worker',
          state: 'completed',
          state_at: at(-2_500),
          updated_at: at(-2_500),
          logs: [],
        },
        {
          member_id: 'ext:failed-newer',
          label: 'failed-newer',
          kind: 'external',
          role: 'worker',
          state: 'error',
          state_at: at(-500),
          updated_at: at(-500),
          logs: [],
        },
        {
          member_id: 'native:live',
          label: 'live',
          kind: 'native',
          role: 'worker',
          state: 'thinking',
          state_at: at(0),
          updated_at: at(0),
          logs: [],
        },
      );
    });

    const document = await readBoardActivity(workspace, STATE_DIR, BOARD_ID);
    expect(document).not.toBeNull();
    const order = document?.members.map((member) => member.member_id);
    expect(order).toEqual(['native:live', 'ext:failed-newer', 'ext:finished-older']);
    // Both finished states are grouped behind the live member, newest first.
    const finished = document?.members.slice(1) ?? [];
    expect(finished.map((member) => member.state)).toEqual(['error', 'completed']);
  });
});

/* -------------------------------------------------------------------------- */
/* 5. In-place model routing and external-only retry                          */
/* -------------------------------------------------------------------------- */

interface Capture {
  readonly models: string[];
  readonly contexts: TranscriptContext[];
  readonly streamFn: StreamFn;
}

function capturingStream(text: string): Capture {
  const models: string[] = [];
  const contexts: TranscriptContext[] = [];
  const streamFn: StreamFn = (model, context) => {
    models.push(model.id);
    contexts.push(context);
    const stream = createAssistantMessageEventStream();
    const message = assistantMessage(text);
    const partial: AssistantMessage = { ...message, content: [], stopReason: 'pending' };
    stream.push({ type: 'start', partial });
    stream.push({ type: 'done', reason: 'stop', message });
    stream.end(message);
    return stream;
  };
  return { models, contexts, streamFn };
}

function runEvents(workspace: string): Record<string, unknown>[] {
  const directory = join(workspace, STATE_DIR, BOARD_ID, 'external');
  if (!existsSync(directory)) return [];
  const events: Record<string, unknown>[] = [];
  for (const name of readdirSorted(directory)) {
    const text = readFileSync(join(directory, name), 'utf8');
    for (const line of text.split(/\r?\n/u)) {
      if (line.trim().length === 0) continue;
      try {
        events.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // A partial last line is not an event.
      }
    }
  }
  return events;
}

function readdirSorted(directory: string): string[] {
  return readdirSync(directory).sort();
}

describe('in-place model routing', () => {
  it('switches an idle member in place without clearing its transcript', async () => {
    const capture = capturingStream('Working on it.');
    const fixture = runtimeFixture(capture.streamFn);
    const memberId = await spawnWorker(fixture);
    await waitForIdle(fixture, memberId);
    expect(capture.models).toEqual(['model-alpha']);

    const transcript = new TranscriptStore(fixture.workspace, BOARD_ID, memberId, (text) => text);
    const before = await transcript.read();
    expect(before.entries.length).toBeGreaterThan(0);

    const switched = await fixture.runtime.switchModel(fixture.board, memberId, 'beta');
    expect(switched).toMatchObject({
      member_id: memberId,
      previous_model_alias: 'alpha',
      model_alias: 'beta',
      status: 'idle',
    });
    expect(switched.protocol).toBe('openai-completions');

    await fixture.runtime.message(fixture.board, { memberId, message: 'One more turn, please.' });
    await waitForIdle(fixture, memberId);
    expect(capture.models).toEqual(['model-alpha', 'model-beta']);

    const after = await transcript.read();
    expect(after.entries.length).toBeGreaterThan(before.entries.length);
    expect(after.entries.slice(0, before.entries.length)).toEqual(before.entries);
    expect(JSON.stringify(after.entries)).toContain('Working on it.');

    const switchedEvents = runEvents(fixture.workspace).filter((event) => event.event === 'model_switched');
    expect(switchedEvents).toHaveLength(1);
    expect(switchedEvents[0]).toMatchObject({ previous_model_alias: 'alpha', model_alias: 'beta' });

    await fixture.runtime.kill(fixture.board, memberId);
  });

  it('retries an external task on a new model while keeping the exact task id', async () => {
    const initial = capturingStream('First attempt stopped early.');
    const fixture = runtimeFixture(initial.streamFn);
    const memberId = await spawnWorker(fixture);
    await waitForIdle(fixture, memberId);

    const task = await fixture.board.createTask({
      subject: 'Retry me on another model',
      description: 'Keep the id and the revision chain.',
      writeScopes: ['src/retry.ts'],
      caller: 'lead',
    });
    const claimed = compactView(await fixture.board.updateTask({
      taskId: task.id,
      expectedRevision: task.revision,
      action: 'claim',
      caller: memberId,
      callerRole: 'member',
    }));
    expect(claimed.owner).toBe(memberId);
    const withFailure = await fixture.board.updateTask({
      taskId: task.id,
      expectedRevision: claimed.revision,
      action: 'edit',
      caller: 'lead',
      callerRole: 'lead',
      output: 'previous attempt failed at step 5',
    });

    const retry = capturingStream('Second attempt finished.');
    const result = await fixture.runtime.retryTaskWithModel(fixture.board, {
      taskId: task.id,
      modelAlias: 'beta',
      hint: 'hint-m2-42',
      streamFn: retry.streamFn,
    });
    expect(result.task_id).toBe(task.id);
    expect(result.previous_owner).toBe(memberId);
    expect(result.status).toBe('running');
    expect(result.member_id).toMatch(/^ext:retry-/u);
    expect(result.revision).toBeGreaterThan(withFailure.revision);

    const assigned = await fixture.board.getTask({ taskId: task.id });
    expect(assigned.id).toBe(task.id);
    expect(assigned.owner).toBe(result.member_id);
    expect(assigned.status).toBe('in_progress');
    expect(assigned.revision).toBe(result.revision);

    const previous = (await fixture.runtime.status(fixture.board, memberId)) as MemberSnapshot;
    expect(previous.status).toBe('killed');

    await waitForIdle(fixture, result.member_id);
    expect(retry.models.length).toBeGreaterThan(0);
    expect(retry.models[0]).toBe('model-beta');
    const prompt = JSON.stringify(retry.contexts[0]?.messages ?? []);
    expect(prompt).toContain('上次输出');
    expect(prompt).toContain('previous attempt failed at step 5');
    expect(prompt).toContain('hint-m2-42');
    expect(prompt).toContain(task.id);

    await fixture.runtime.kill(fixture.board, result.member_id);
  });

  it('refuses to retry a native task because the host schedules it', async () => {
    const fixture = runtimeFixture(streamText('noop'));
    const task = await fixture.board.createTask({
      subject: 'Native task',
      description: 'Owned by an Antigravity native teammate.',
      caller: 'lead',
    });
    const claimed = compactView(await fixture.board.updateTask({
      taskId: task.id,
      expectedRevision: task.revision,
      action: 'claim',
      caller: 'team-worker',
      callerRole: 'member',
    }));
    expect(claimed.owner).toBe('team-worker');

    const failure = await failureOf(() => fixture.runtime.retryTaskWithModel(fixture.board, {
      taskId: task.id,
      modelAlias: 'beta',
    }));
    expect(failure.code).toBe('TEAM_INVALID_ARGUMENT');
    expect(failure.message).toContain('原生任务由 Antigravity 宿主调度');

    const unchanged = await fixture.board.getTask({ taskId: task.id });
    expect(unchanged.revision).toBe(claimed.revision);
    expect(unchanged.owner).toBe('team-worker');
  });
});

/* -------------------------------------------------------------------------- */
/* 6. MCP settings tools default to the global scope                          */
/* -------------------------------------------------------------------------- */

let mcpEntryPromise: Promise<string> | undefined;

function mcpPluginDir(): string {
  return join(SESSION_ROOT, 'plugin');
}

async function mcpEntry(): Promise<string> {
  mcpEntryPromise ??= (async () => {
    const entry = join(mcpPluginDir(), 'dist', 'mcp-server', 'index.js');
    await build({
      entryPoints: [resolve('mcp-server/src/index.ts')],
      outfile: entry,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      bundle: true,
    });
    return entry;
  })();
  return mcpEntryPromise;
}

interface McpOptions {
  readonly roots?: readonly string[];
  readonly uiHost?: boolean;
  readonly cwd?: string;
}

async function connectMcp(homeDirectory: string, options: McpOptions = {}): Promise<Client> {
  const client = new Client({ name: 'agent-team-m2-test', version: '1.0.0' }, {
    capabilities: {
      ...(options.roots === undefined ? {} : { roots: {} }),
      ...(options.uiHost === true ? { extensions: { 'io.modelcontextprotocol/ui': {} } } : {}),
    },
  });
  if (options.roots !== undefined) {
    const roots = options.roots.map((path) => ({ uri: pathToFileURL(path).href }));
    client.setRequestHandler(ListRootsRequestSchema, () => ({ roots }));
  }
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [await mcpEntry()],
    cwd: options.cwd ?? mcpPluginDir(),
    env: {
      HOME: homeDirectory,
      USERPROFILE: homeDirectory,
      APPDATA: homeDirectory,
      LOCALAPPDATA: homeDirectory,
      AGENT_TEAM_STATE_DIR: STATE_DIR,
      AGENT_TEAM_MAX_TASKS: '256',
    },
  });
  OPEN_TRANSPORTS.push(transport);
  await client.connect(transport, { timeout: 20_000 });
  return client;
}

function structured(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object') throw new Error('expected structuredContent');
  const content = (value as { structuredContent?: unknown }).structuredContent;
  if (content === null || typeof content !== 'object') throw new Error('expected structuredContent');
  return content as Record<string, unknown>;
}

/** Narrows an updateTask result to the compact view (a delete receipt never has an owner). */
function compactView(value: CompactTaskView | { deleted: true }): CompactTaskView {
  if ((value as { deleted?: unknown }).deleted === true) throw new Error('expected a live task, not a delete receipt');
  return value as CompactTaskView;
}

describe('MCP Apps board cleanup', () => {
  it('keeps accepted boards with live peers, raw idle members or corrupt activity', async () => {
    const workspace = makeTemp('mcp-cleanup-');
    const peerStates = new Map<string, string>([['running-board', 'running'], ['idle-board', 'idle'], ['blocked-board', 'blocked']]);
    const protectedIds = [...peerStates.keys(), 'corrupt-board', 'damaged-member', 'raw-idle'];
    const archivedIds = ['finished', 'old-completed'];
    for (const boardId of [...protectedIds, ...archivedIds]) {
      const board = openBoard(workspace, boardId);
      const task = await board.createTask({ subject: 'Finished work', description: 'Accepted before cleanup.', caller: 'lead' });
      const claimed = await board.updateTask({
        taskId: task.id, expectedRevision: task.revision, action: 'claim', caller: 'lead', callerRole: 'lead',
      });
      await board.updateTask({
        taskId: claimed.id, expectedRevision: claimed.revision, action: 'complete', caller: 'lead', callerRole: 'lead', output: 'checks passed',
      });
      await board.close();
    }
    writeFileSync(join(workspace, STATE_DIR, 'corrupt-board', ACTIVITY_FILE_NAME), '{');
    writeFileSync(join(workspace, STATE_DIR, 'damaged-member', ACTIVITY_FILE_NAME), JSON.stringify({
      members: [{ kind: 'external', state: 'coding' }],
    }));
    const oldAt = new Date(Date.now() - 2 * ACTIVITY_COMPLETED_MS).toISOString();
    for (const boardId of ['old-completed', 'raw-idle']) {
      const completed = boardId === 'old-completed';
      await updateBoardActivity({ workspaceRoot: workspace, stateDir: STATE_DIR, boardId }, (document) => {
        document.members.push({
          member_id: completed ? 'ext:worker' : 'native-worker',
          label: 'Worker',
          kind: completed ? 'external' : 'native',
          role: 'worker',
          state: completed ? 'completed' : 'idle',
          state_at: oldAt,
          updated_at: oldAt,
          logs: [],
        });
      });
    }
    for (const boardId of peerStates.keys()) {
      expect(existsSync(join(workspace, STATE_DIR, boardId, ACTIVITY_FILE_NAME))).toBe(false);
    }

    // The Apps tool runs in the child MCP process. Only this parent process's
    // real loopback descriptor reports the live members; there is no activity fallback.
    const peer = await startRuntimeControlServer({
      home, workspaceRoot: workspace, stateDir: STATE_DIR, version: '1.0.0',
      handler: async () => ({}),
      describe: (query) => {
        const boardId = query.boardId;
        const status = boardId === undefined ? undefined : peerStates.get(boardId);
        if (boardId === undefined || status === undefined) return undefined;
        return { board_id: boardId, workspace_root: workspace, members: [{ member_id: 'ext:peer', status }] };
      },
    });
    try {
      const client = await connectMcp(home, { roots: [workspace], uiHost: true });
      const opened = await client.callTool({
        name: 'team_ui_open', arguments: { workspace_root: workspace, board_id: 'finished' },
      });
      expect(opened.isError).not.toBe(true);
      const viewToken = opened._meta?.view_token;
      expect(typeof viewToken).toBe('string');
      const result = await client.callTool({ name: 'team_ui_boards_cleanup', arguments: { view_token: viewToken } });
      expect(result.isError).not.toBe(true);
      const cleanup = structured(result);
      expect(cleanup).toMatchObject({ archived: expect.arrayContaining(archivedIds), skipped: expect.arrayContaining(protectedIds) });
      expect(cleanup.archived).toHaveLength(archivedIds.length);
      expect(cleanup.skipped).toHaveLength(protectedIds.length);
      for (const boardId of archivedIds) expect(existsSync(join(workspace, STATE_DIR, boardId, 'archive.json'))).toBe(true);
      for (const boardId of protectedIds) expect(existsSync(join(workspace, STATE_DIR, boardId, 'archive.json'))).toBe(false);
    } finally {
      await peer.close();
    }
  });
});

describe('MCP settings tools default to the global scope', () => {
  it('reads and writes global settings when scope is omitted', async () => {
    const workspace = makeTemp('mcp-scope-ws-');
    const client = await connectMcp(home, { roots: [workspace], uiHost: true });
    const opened = await client.callTool({
      name: 'team_ui_open',
      arguments: { workspace_root: workspace, board_id: 'scope-board' },
    });
    expect(opened.isError).not.toBe(true);
    const meta = opened._meta as { view_token?: unknown } | undefined;
    const viewToken = typeof meta?.view_token === 'string' ? meta.view_token : undefined;
    if (viewToken === undefined) throw new Error('the app view token is missing');

    const tools = await client.listTools();
    const modelsTool = tools.tools.find((tool) => tool.name === 'team_ui_models_list');
    const scopeSchema = (modelsTool?.inputSchema.properties as Record<string, { default?: unknown }> | undefined)?.scope;
    expect(scopeSchema?.default).toBe('global');

    const initial = await client.callTool({ name: 'team_ui_models_list', arguments: { view_token: viewToken } });
    expect(initial.isError).not.toBe(true);
    expect(structured(initial).providers).toEqual([]);

    const saved = await client.callTool({
      name: 'team_ui_models_save',
      arguments: {
        view_token: viewToken,
        draft: {
          id: 'm2-fixture',
          displayName: 'M2 fixture provider',
          protocol: 'openai-completions',
          baseUrl: 'http://127.0.0.1:9/v1',
          models: [{ id: 'm2-model' }],
        },
      },
    });
    expect(saved.isError).not.toBe(true);

    // Omitting `scope` must read the global layer the save just wrote.
    const globalList = await client.callTool({ name: 'team_ui_models_list', arguments: { view_token: viewToken } });
    const globalProviders = (structured(globalList).providers ?? []) as { id?: string }[];
    expect(globalProviders.map((provider) => provider.id)).toContain('m2-fixture');
    const workspaceList = await client.callTool({
      name: 'team_ui_models_list',
      arguments: { view_token: viewToken, scope: 'workspace' },
    });
    expect(structured(workspaceList).providers).toEqual([]);
    // The global file lives in the isolated home, never in the real user profile.
    expect(existsSync(join(realpathSync(home), '.gemini', 'config', 'agent-team', 'models.json'))).toBe(true);

    const implicitWeb = await client.callTool({ name: 'team_ui_web_config_get', arguments: { view_token: viewToken } });
    expect(implicitWeb.isError).not.toBe(true);
    const explicitWeb = await client.callTool({
      name: 'team_ui_web_config_get',
      arguments: { view_token: viewToken, scope: 'global' },
    });
    expect(explicitWeb.isError).not.toBe(true);
    expect(structured(implicitWeb)).toEqual(structured(explicitWeb));
    expect(structured(implicitWeb)).toMatchObject({ routes: expect.any(Object) });
  }, 60_000);

  it('bootstraps the remembered temp board without leaking or shadowing boards', async () => {
    const workspace = makeTemp('mcp-recent-ws-');
    const board = openBoard(workspace);
    await board.createTask({ subject: 'remembered work', description: 'found via recent boards', caller: 'lead' });
    await board.close();
    const recentDirectory = join(home, '.gemini', 'config', 'agent-team');
    mkdirSync(recentDirectory, { recursive: true });
    const now = new Date();
    writeFileSync(join(recentDirectory, 'recent-boards.json'), JSON.stringify({
      boards: [
        { workspace_root: workspace, board_id: BOARD_ID, updated_at: now.toISOString() },
        {
          workspace_root: nonTempWorkspace('examples', 'm2-imaginary-workspace'),
          board_id: BOARD_ID,
          updated_at: new Date(now.getTime() - 5_000).toISOString(),
        },
      ],
    }));

    const client = await connectMcp(home, { uiHost: true });
    const bootstrap = await client.callTool({ name: 'team_ui_bootstrap', arguments: {} });
    expect(bootstrap.isError).not.toBe(true);
    const body = structured(bootstrap);
    expect(body.board_id).toBe(BOARD_ID);
    expect(body.workspace_root).toBe(realpathSync(workspace));
    const boards = (body.boards ?? []) as { board_id?: string; workspace_root?: string; task_count?: number }[];
    expect(boards).toHaveLength(1);
    expect(boards[0]).toMatchObject({ board_id: BOARD_ID, workspace_root: realpathSync(workspace), task_count: 1 });
  }, 60_000);

  it('reports needs_selection on a fresh profile with no remembered board', async () => {
    const freshHome = makeTemp('mcp-empty-home-');
    const client = await connectMcp(freshHome, { uiHost: true, cwd: makeTemp('mcp-empty-cwd-') });
    const bootstrap = await client.callTool({ name: 'team_ui_bootstrap', arguments: {} });
    expect(bootstrap.isError).not.toBe(true);
    const body = structured(bootstrap);
    expect(body.boards).toEqual([]);
    expect(body.needs_selection).toBe(true);
    expect(existsSync(join(freshHome, '.gemini', 'config', 'agent-team', 'recent-boards.json'))).toBe(false);
  }, 60_000);
});
