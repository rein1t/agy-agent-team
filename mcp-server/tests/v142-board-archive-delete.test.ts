import { spawnSync } from 'node:child_process';
import { lstatSync, renameSync, rmdirSync, unlinkSync } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACTIVITY_STALE_MS, type ActivityKind, type ActivityMember, type ActivityState } from '../src/activity.js';
import { EXECUTION_SCHEMA, executionDirectory, executionFileName, executionTtlMs, isProcessAlive, processInstance, type ExecutionSnapshot } from '../src/external/execution-registry.js';
import type { BoardState, MemberRecord, WorkspaceLease } from '../src/external/runtime-state.js';
import * as runtimeControl from '../src/runtime-control.js';
import { createToolContext } from '../src/tools/context.js';
import { registerUiTools } from '../src/tools/ui-tools.js';
import { archiveBoard, deleteArchivedBoard, recentBoards, rememberActiveWorkspace } from '../src/ui/board-recovery.js';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, lstatSync: vi.fn(fs.lstatSync), renameSync: vi.fn(fs.renameSync), rmdirSync: vi.fn(fs.rmdirSync), unlinkSync: vi.fn(fs.unlinkSync) };
});

const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
const app = { extensions: { 'com.google.antigravity/ui': {} } };
const signal = new AbortController().signal;
const junction = process.platform === 'win32' ? 'junction' : 'dir';
const cleanup: Array<() => Promise<unknown>> = [];

function quarantineEntries(stateDir: string): Promise<string[]> {
  return readdir(stateDir).then(entries => entries.filter(name => name.startsWith('.deleting-')));
}

afterEach(async () => {
  try {
    for (const dispose of cleanup.splice(0).reverse()) await dispose();
  } finally {
    vi.mocked(lstatSync).mockReset();
    vi.mocked(renameSync).mockReset();
    vi.mocked(rmdirSync).mockReset();
    vi.mocked(unlinkSync).mockReset();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function token(result: CallToolResult): string {
  const value = result._meta?.view_token;
  if (typeof value !== 'string') throw new Error('Expected an app view');
  return value;
}

async function fixture() {
  const scratch = await mkdtemp(join(tmpdir(), 'team-board-delete-'));
  cleanup.push(() => rm(scratch, { recursive: true, force: true }));
  const root = await realpath(scratch);
  const home = join(root, 'home');
  const original = join(root, 'original');
  const other = join(root, 'other');
  const unknown = join(root, 'not advertised');
  await Promise.all([home, original, other, unknown].map(path => mkdir(path)));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('AGENT_TEAM_WORKSPACE_ROOT', undefined);
  vi.spyOn(process, 'cwd').mockReturnValue(original);
  const server = new Server({ name: 'board-delete-fixture', version: '1.0.0' });
  const capabilities = vi.spyOn(server, 'getClientCapabilities').mockReturnValue(app);
  const context = createToolContext(server, false);
  cleanup.push(() => context.closeBoards());
  const { dispatchUiTool } = registerUiTools(context);
  const run = (name: string, args: Record<string, unknown>) => dispatchUiTool(name, args, signal);
  async function seed(board_id: string, workspace_root = original, select = true) {
    const scope = { workspace_root, board_id };
    const board = await context.boardFor(scope, signal);
    await board.initializeForOpen();
    const view = select ? token(await run('team_ui_open', scope)) : undefined;
    const path = join(board.stateDir, board.boardId);
    return {
      ...scope, scope, board, path, view,
      archive: () => archiveBoard(workspace_root, context.stateDir, board_id, true),
      remove: (view_token = view, confirm_board_id = board_id) =>
        run('team_ui_board_delete', { ...scope, view_token, confirm_board_id }),
    };
  }
  return { home, original, other, unknown, server, capabilities, context, run, seed };
}

const externalMemberId = 'ext:worker';

function memberActivity(member_id: string, kind: ActivityKind, state: ActivityState, updated_at: string): ActivityMember {
  return { member_id, label: member_id, kind, role: kind === 'lead' ? 'lead' : 'worker', state, state_at: updated_at, updated_at, logs: [] };
}

function executionSnapshot(
  target: { board_id: string; workspace_root: string; board: { stateDir: string } },
  overrides: Partial<ExecutionSnapshot> = {},
): ExecutionSnapshot {
  const now = Date.now();
  const at = new Date(now).toISOString();
  return {
    schema: EXECUTION_SCHEMA, board_key: 'fixture', board_id: target.board_id, member_id: externalMemberId,
    workspace_root: target.workspace_root, state_root: target.board.stateDir, instance_id: processInstance().instanceId,
    pid: process.pid, generation: now, started_at: at, heartbeat_at: at, status: 'terminated', workspace_mode: 'inherit',
    ...overrides,
  };
}

async function writeExecution(boardPath: string, snapshot: ExecutionSnapshot): Promise<void> {
  const directory = executionDirectory(boardPath);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, executionFileName(snapshot.member_id)), JSON.stringify(snapshot));
}

describe('archived board deletion', () => {
  it('targets the original project after a rootless active-workspace change, without authorizing arbitrary paths', async () => {
    const { home, original, other, unknown, run, seed } = await fixture();
    const first = await seed('first');
    const previous = await seed('original-history');
    const current = await seed('current', other);
    const outsider = await seed('outside', unknown, false);
    // Simulate a sidecar changing the active-workspace.json value while the app is open.
    await rememberActiveWorkspace(other, { home });
    const body = await run('team_ui_bootstrap', { view_token: first.view });
    expect(body.structuredContent).toMatchObject({ active_workspace_root: other, workspace_changed: true });
    await expect(run('team_ui_board_archive', { ...previous.scope, view_token: current.view }))
      .resolves.toMatchObject({ structuredContent: { board_id: previous.board_id, archived: true } });
    await expect(run('team_ui_board_archive', { ...outsider.scope, view_token: current.view }))
      .rejects.toMatchObject({ code: 'TEAM_UNAUTHORIZED' });
    await outsider.archive();
    await expect(outsider.remove(current.view)).rejects.toMatchObject({ code: 'TEAM_UNAUTHORIZED' });
    const selected = await run('team_ui_select_board', { ...first.scope, view_token: current.view });
    expect(selected.structuredContent).toMatchObject({ ...first.scope, active_workspace_root: original });
  });

  it('requires an app host, a current view, matching confirmation, and an archived board within the approved roots', async () => {
    const { original, other, server, capabilities, context, run, seed } = await fixture();
    const target = await seed('target');
    const outside = await seed('outside', other);
    await outside.archive();
    capabilities.mockReturnValue({ ...app, roots: {} });
    vi.spyOn(server, 'listRoots').mockResolvedValue({ roots: [{ uri: pathToFileURL(original).href }] });
    await expect(outside.remove(target.view)).rejects.toMatchObject({ code: 'TEAM_UNAUTHORIZED' });
    await expect(target.remove(target.view, 'different')).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' });
    await expect(target.remove('z'.repeat(43))).rejects.toMatchObject({ code: 'TEAM_UI_VIEW_EXPIRED' });
    await expect(target.remove()).rejects.toMatchObject({ code: 'TEAM_CONFLICT', message: expect.stringContaining('archive marker') });
    await writeFile(join(target.path, 'archive.json'), '{');
    await expect(target.remove()).rejects.toMatchObject({ code: 'TEAM_CONFLICT' });
    expect(await context.boardFor(target.scope, signal)).toBe(target.board);
    await expect(run('team_ui_get_snapshot', { view_token: target.view })).resolves.toMatchObject({ structuredContent: { board_id: 'target' } });
    capabilities.mockReturnValue({});
    await expect(target.remove()).rejects.toMatchObject({ code: 'TEAM_UNAUTHORIZED' });
  });

  it('requires the exact option ID even if Windows resolves case-insensitive aliases', async () => {
    const { run, seed } = await fixture();
    const target = await seed('Case-Target');
    await target.archive();
    await expect(run('team_ui_board_delete', { ...target.scope, view_token: target.view, confirm_board_id: 'case-target' }))
      .rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' });
    if (process.platform === 'win32') {
      await expect(run('team_ui_board_delete', { ...target.scope, board_id: 'case-target', view_token: target.view, confirm_board_id: 'case-target' }))
        .rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' });
    }
  });

  it('rejects a shared archive marker even when its contents are valid', async () => {
    const { other, seed } = await fixture();
    const target = await seed('shared-marker');
    await target.archive();
    const exported = join(other, 'archive.json');
    await link(join(target.path, 'archive.json'), exported);
    await expect(target.remove()).rejects.toMatchObject({ code: 'TEAM_CONFLICT', message: expect.stringContaining('archive marker') });
    expect((await lstat(exported)).nlink).toBe(2);
  });

  it('never deletes shared state entries or follows a board junction', async () => {
    const { original, other, context, seed } = await fixture();
    const view = await seed('viewer');
    const artifacts = await seed('artifacts', original, false);
    await artifacts.archive(); // Even deliberately board-shaped shared state is not a deletion target.
    await expect(artifacts.remove(view.view)).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' });
    const configPath = join(view.board.stateDir, 'config.json');
    await writeFile(configPath, '{}');
    const direct = (boardId: string, stateDir = context.stateDir) => deleteArchivedBoard({
      workspaceRoot: original, stateDir, boardId, signal,
    });
    await expect(direct('config.json')).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' });
    const outside = await seed('redirected', other, false);
    await outside.archive();
    const link = join(view.board.stateDir, outside.board_id);
    await symlink(outside.path, link, junction);
    await expect(direct(outside.board_id)).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' });
    const redirectedState = join(original, 'redirected-state');
    await symlink(outside.board.stateDir, redirectedState, junction);
    await expect(direct(outside.board_id, redirectedState)).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' });
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await readFile(configPath, 'utf8')).toBe('{}');
    expect((await lstat(outside.path)).isDirectory()).toBe(true);
  });

  it.each(['running', 'idle', 'blocked', 'member-lease', 'pending-handover', 'adopting-handover'] as const)(
    'keeps a cached board open while its runtime has %s evidence', async evidence => {
      const { context, seed } = await fixture();
      const target = await seed('Runtime-Target');
      await target.archive();
      const runtime = await context.externalRuntime();
      cleanup.push(() => runtime.close());
      await runtime.status(target.board); // Materialize an empty runtime shell without starting a provider.
      const testRuntime = runtime as unknown as { boards: Map<string, BoardState>; handover: {
        pendingHandovers: Map<string, { lease: WorkspaceLease }>; handoverLeases: Map<string, WorkspaceLease>;
      } };
      const state = [...testRuntime.boards.values()][0]!;
      const lease: WorkspaceLease = { path: target.workspace_root, mode: 'worktree', references: 1, cleanup: async () => ({ removed: false }) };
      try {
        if (evidence === 'pending-handover') testRuntime.handover.pendingHandovers.set(`${state.key}\0task-1`, { lease });
        else if (evidence === 'adopting-handover') testRuntime.handover.handoverLeases.set(`${state.key}\0ext:worker`, lease);
        else state.members.set('ext:worker', {
          killed: evidence === 'member-lease',
          workspaceLease: evidence === 'member-lease' ? lease : null,
          runPromise: evidence === 'running' ? Promise.resolve() : null,
          blocked: evidence === 'blocked',
        } as unknown as MemberRecord);
        expect(runtime.protectedBoardIdsForWorkspace(target.workspace_root)).toEqual(new Set(['runtime-target']));
        await expect(target.remove()).rejects.toMatchObject({ code: 'TEAM_CONFLICT' });
        expect(await context.boardFor(target.scope, signal)).toBe(target.board);
      } finally {
        state.members.clear();
        testRuntime.handover.pendingHandovers.clear();
        testRuntime.handover.handoverLeases.clear();
      }
    },
  );

  it('deletes an archived board with idle or stale activity and no live runtime evidence', async () => {
    const { seed } = await fixture();
    const target = await seed('activity-target');
    await target.archive();
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const at = new Date(now).toISOString();
    const stale = new Date(now - ACTIVITY_STALE_MS - 1).toISOString();
    await writeFile(join(target.path, 'activity.json'), JSON.stringify({
      board_id: target.board_id,
      members: [
        memberActivity('lead', 'lead', 'idle', at),
        memberActivity('native-idle', 'native', 'idle', at),
        memberActivity(externalMemberId, 'external', 'idle', at),
        memberActivity('previous-lead', 'lead', 'thinking', stale),
        memberActivity('native-stale', 'native', 'reading', stale),
        memberActivity('ext:stale', 'external', 'coding', stale),
        memberActivity('native-completed', 'native', 'completed', at),
        memberActivity('native-error', 'native', 'error', at),
        memberActivity('ext:blocked', 'external', 'blocked', stale),
      ],
    }));
    await expect(target.remove()).resolves.toMatchObject({ structuredContent: { deleted: true } });
    await expect(lstat(target.path)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([
    ['lead', 'thinking', 0],
    ['native', 'reading', 0],
    ['external', 'coding', 0],
    ['native', 'running_cmd', ACTIVITY_STALE_MS],
    ['lead', 'messaging', -60_000],
    ['lead', 'blocked', 0],
    ['lead', 'blocked', ACTIVITY_STALE_MS + 1],
    ['native', 'blocked', 0],
    ['native', 'blocked', ACTIVITY_STALE_MS + 1],
  ] as const)('blocks %s:%s activity aged %d ms without proof of death', async (kind, state, age) => {
    const { seed } = await fixture();
    const target = await seed('activity-target');
    await target.archive();
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const member = memberActivity('worker', kind, state, new Date(now - age).toISOString());
    // An older state transition does not outweigh a recent update.
    member.state_at = new Date(now - ACTIVITY_STALE_MS - 1).toISOString();
    await writeFile(join(target.path, 'activity.json'), JSON.stringify({ board_id: target.board_id, members: [member] }));
    await expect(target.remove()).rejects.toMatchObject({ code: 'TEAM_CONFLICT', message: expect.stringContaining('member activity') });
    expect((await lstat(target.path)).isDirectory()).toBe(true);
  });

  it.each([
    ['native', 'coding', 'fresh', 0],
    ['native', 'coding', 'future', 60_000],
    ['external', 'blocked', 'fresh', 0],
    ['external', 'blocked', 'future', 60_000],
  ] as const)('blocks %s:%s activity with a %s state_at despite stale updated_at', async (kind, state, _timing, offset) => {
    const { seed } = await fixture();
    const target = await seed('activity-target');
    await target.archive();
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const member = memberActivity('worker', kind, state, new Date(now - ACTIVITY_STALE_MS - 1).toISOString());
    member.state_at = new Date(now + offset).toISOString();
    await writeFile(join(target.path, 'activity.json'), JSON.stringify({ board_id: target.board_id, members: [member] }));
    await expect(target.remove()).rejects.toMatchObject({ code: 'TEAM_CONFLICT', message: expect.stringContaining('member activity') });
    expect((await lstat(target.path)).isDirectory()).toBe(true);
  });

  it.each(Object.entries({
    'damaged JSON': '{',
    'non-object document': '[]',
    'missing roster': '{"board_id":"activity-target"}',
    'non-array roster': '{"board_id":"activity-target","members":{}}',
    'wrong board ID': '{"board_id":"other-board","members":[]}',
  }))('blocks activity with %s', async (_kind, text) => {
    const { seed } = await fixture();
    const target = await seed('activity-target');
    await target.archive();
    await writeFile(join(target.path, 'activity.json'), text);
    await expect(target.remove()).rejects.toMatchObject({ code: 'TEAM_CONFLICT', message: expect.stringContaining('member activity') });
  });

  it.each([
    ['member_id', 'invalid id'], ['label', ''], ['kind', 'unknown'], ['role', 'unknown'],
    ['state', 'unknown'], ['state_at', 'invalid time'], ['updated_at', 'invalid time'], ['logs', {}],
  ] as const)('rejects invalid member %s even with a terminated snapshot', async (field, value) => {
    const { seed } = await fixture();
    const target = await seed('activity-target');
    await target.archive();
    await writeExecution(target.path, executionSnapshot(target));
    const member = memberActivity(externalMemberId, 'external', 'idle', new Date().toISOString());
    await writeFile(join(target.path, 'activity.json'), JSON.stringify({
      board_id: target.board_id, members: [{ ...member, [field]: value }],
    }));
    await expect(target.remove()).rejects.toMatchObject({ code: 'TEAM_CONFLICT', message: expect.stringContaining('member activity') });
  });

  it('deletes after a fresh terminated snapshot from this still-live MCP process', async () => {
    const { seed } = await fixture();
    const target = await seed('execution-target');
    await target.archive();
    await writeExecution(target.path, executionSnapshot(target));
    await expect(target.remove()).resolves.toMatchObject({ structuredContent: { deleted: true } });
    await expect(lstat(target.path)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('deletes after an ungraceful exit even with a fresh non-terminal snapshot', async () => {
    const { seed } = await fixture();
    const target = await seed('execution-target');
    await target.archive();
    const child = spawnSync(process.execPath, ['-e', 'process.exit(1)'], { timeout: 5_000, windowsHide: true });
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(1);
    expect(child.pid).toBeGreaterThan(0);
    expect(isProcessAlive(child.pid)).toBe(false);
    await writeExecution(target.path, executionSnapshot(target, { instance_id: 'exited-child', pid: child.pid, status: 'blocked' }));
    await expect(target.remove()).resolves.toMatchObject({ structuredContent: { deleted: true } });
    await expect(lstat(target.path)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['coding', 'blocked'] as const)('requires a matching dead execution snapshot to override fresh external:%s activity', async state => {
    const { seed } = await fixture();
    const target = await seed('external-activity-target');
    await target.archive();
    await writeFile(join(target.path, 'activity.json'), JSON.stringify({
      board_id: target.board_id, members: [memberActivity(externalMemberId, 'external', state, new Date().toISOString())],
    }));
    const activityConflict = { code: 'TEAM_CONFLICT', message: expect.stringContaining('member activity') };
    await expect(target.remove()).rejects.toMatchObject(activityConflict);
    await writeExecution(target.path, executionSnapshot(target, { member_id: 'ext:unrelated' }));
    await expect(target.remove()).rejects.toMatchObject(activityConflict);
    await writeExecution(target.path, executionSnapshot(target));
    await expect(target.remove()).resolves.toMatchObject({ structuredContent: { deleted: true } });
    await expect(lstat(target.path)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each((['running', 'idle', 'blocked', 'failed'] as const).flatMap(status =>
    (['fresh', 'stale', 'future'] as const).map(timing => [status, timing] as const),
  ))('blocks a live peer with a %s snapshot and %s heartbeat', async (status, timing) => {
    const { seed } = await fixture();
    const target = await seed('execution-target');
    await target.archive();
    const offset = timing === 'stale' ? -executionTtlMs() - 60_000 : timing === 'future' ? 60_000 : 0;
    const heartbeat_at = new Date(Date.now() + offset).toISOString();
    await writeExecution(target.path, executionSnapshot(target, { instance_id: 'live-peer', status, heartbeat_at }));
    await expect(target.remove()).rejects.toMatchObject({ code: 'TEAM_CONFLICT', message: expect.stringContaining('execution evidence') });
  });

  it('blocks an owned non-terminated snapshot regardless of heartbeat age', async () => {
    const { seed } = await fixture();
    const target = await seed('execution-target');
    await target.archive();
    const heartbeat_at = new Date(Date.now() - executionTtlMs() - 60_000).toISOString();
    await writeExecution(target.path, executionSnapshot(target, { status: 'running', heartbeat_at }));
    await expect(target.remove()).rejects.toMatchObject({ code: 'TEAM_CONFLICT', message: expect.stringContaining('execution evidence') });
  });

  it.each(['corrupt', 'unexpected-name', 'mismatched-filename', 'locked'] as const)('blocks %s execution evidence', async kind => {
    const { seed } = await fixture();
    const target = await seed('execution-target');
    await target.archive();
    const directory = executionDirectory(target.path);
    await mkdir(directory);
    const name = kind === 'unexpected-name' ? 'worker.json' : executionFileName(kind === 'mismatched-filename' ? 'ext:other' : externalMemberId);
    await writeFile(join(directory, name), kind === 'corrupt' ? '{' : JSON.stringify(executionSnapshot(target)));
    if (kind === 'locked') await mkdir(join(directory, `${name}.lock`));
    await expect(target.remove()).rejects.toMatchObject({ code: 'TEAM_CONFLICT', message: expect.stringContaining('execution snapshot') });
  });

  it.each(['board_id', 'workspace_root', 'state_root', 'started_at', 'heartbeat_at'] as const)(
    'rejects terminated execution evidence with invalid %s', async field => {
      const { other, seed } = await fixture();
      const target = await seed('execution-target');
      await target.archive();
      await writeExecution(target.path, executionSnapshot(target, { [field]: field.endsWith('_root') ? other : 'invalid' }));
      await expect(target.remove()).rejects.toMatchObject({ code: 'TEAM_CONFLICT', message: expect.stringContaining('execution evidence') });
    },
  );

  it.each(['ambiguous', 'capability_mismatch', 'capability_unsupported', 'unsupported-in-scope', 'failed-member'] as const)(
    'blocks %s cross-process runtime evidence', async evidence => {
      const { seed } = await fixture();
      const target = await seed('peer-target');
      await target.archive();
      const peer = vi.spyOn(runtimeControl, 'probeRuntimeCapabilities');
      if (evidence === 'failed-member') {
        peer.mockResolvedValue({ connected: true, available: true, board: {
          ...target.scope, members: [{ member_id: externalMemberId, status: 'failed' }],
        } });
      } else if (evidence === 'unsupported-in-scope') {
        peer.mockResolvedValue({ connected: true, available: false, reason: 'no_match', candidates: [{
          instanceId: 'peer', pid: process.pid, port: 1, version: 'fixture', capabilitySupported: false,
          workspaceRoot: target.workspace_root, stateDir: target.board.stateDir,
        }] });
      } else {
        peer.mockResolvedValue({ connected: true, available: false, reason: evidence });
      }
      await expect(target.remove()).rejects.toMatchObject({ code: 'TEAM_CONFLICT', message: expect.stringContaining('member inactivity') });
    },
  );

  it.each(['activity', 'execution'] as const)('rechecks %s evidence after the beforeRemove callback', async evidence => {
    const { context, seed } = await fixture();
    const target = await seed('changed-evidence');
    await target.archive();
    const activityPath = join(target.path, 'activity.json');
    await writeFile(activityPath, JSON.stringify({ board_id: target.board_id, members: [] }));
    await writeExecution(target.path, executionSnapshot(target));
    const file = evidence === 'activity' ? activityPath : join(executionDirectory(target.path), executionFileName(externalMemberId));
    await expect(deleteArchivedBoard({ workspaceRoot: target.workspace_root, stateDir: context.stateDir,
      boardId: target.board_id, signal, beforeRemove: () => writeFile(file, '{') }))
      .rejects.toMatchObject({ code: 'TEAM_CONFLICT', message: expect.stringContaining('evidence changed') });
    expect(await readFile(file, 'utf8')).toBe('{');
    expect(await quarantineEntries(target.board.stateDir)).toEqual([]);
  });

  it.each(['file', 'directory', 'redirected-path'] as const)('blocks a verify lease %s', async kind => {
    const { other, seed } = await fixture();
    const target = await seed('verify-target');
    await target.archive();
    const leases = join(target.board.stateDir, 'verify-leases');
    const dir = join(leases, target.board_id);
    if (kind === 'redirected-path') {
      await mkdir(leases);
      await symlink(other, dir, junction);
    } else {
      await mkdir(dir, { recursive: true });
      const path = join(dir, 'task-1-r2-attempt.lock');
      if (kind === 'file') await writeFile(path, 'legacy');
      else await mkdir(path);
    }
    await expect(target.remove()).rejects.toMatchObject({ code: 'TEAM_CONFLICT' });
    expect((await lstat(target.path)).isDirectory()).toBe(true);
  });

  it.each(['journal.jsonl', 'tasks.jsonl'])('refuses a locked %s and rechecks before rename', async journal => {
    const { context, seed } = await fixture();
    const target = await seed('journal-target');
    await target.archive();
    const lock = join(target.path, `${journal}.lock`);
    await mkdir(lock);
    await expect(target.remove()).rejects.toMatchObject({ code: 'TEAM_CONFLICT' });
    expect(await context.boardFor(target.scope, signal)).toBe(target.board);
    await rm(lock, { recursive: true });
    await expect(deleteArchivedBoard({ workspaceRoot: target.workspace_root, stateDir: context.stateDir,
      boardId: target.board_id, signal, beforeRemove: () => mkdir(lock).then(() => {}) }))
      .rejects.toMatchObject({ code: 'TEAM_CONFLICT' });
    expect((await lstat(target.path)).isDirectory()).toBe(true);
  });

  it('rechecks directory identities after eviction and never sweeps a replacement', async () => {
    const { context, seed } = await fixture();
    const target = await seed('replace-target');
    await target.archive();
    const backup = `${target.path}.backup`;
    const marker = await readFile(join(target.path, 'archive.json'));
    await expect(deleteArchivedBoard({ workspaceRoot: target.workspace_root, stateDir: context.stateDir,
      boardId: target.board_id, signal, beforeRemove: async () => {
        await rename(target.path, backup);
        await mkdir(target.path);
        await writeFile(join(target.path, 'archive.json'), marker);
      } }))
      .rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' });
    expect(await readFile(join(backup, 'archive.json'))).toEqual(marker);
    expect(await readFile(join(target.path, 'archive.json'))).toEqual(marker);
    expect(await quarantineEntries(target.board.stateDir)).toEqual([]);
  });

  it('does not create a quarantine when beforeRemove fails', async () => {
    const { context, seed } = await fixture();
    const target = await seed('hook-failure');
    await target.archive();
    const failure = new Error('Cache drain failed');
    await expect(deleteArchivedBoard({ workspaceRoot: target.workspace_root, stateDir: context.stateDir,
      boardId: target.board_id, signal, beforeRemove: () => { throw failure; } })).rejects.toBe(failure);
    expect((await lstat(target.path)).isDirectory()).toBe(true);
    expect(await quarantineEntries(target.board.stateDir)).toEqual([]);
  });

  it('cleans up the private quarantine parent if the board rename fails', async () => {
    const { context, seed } = await fixture();
    const target = await seed('rename-failure');
    await target.archive();
    let parentMode: number | undefined;
    vi.mocked(renameSync).mockImplementation((from, to) => {
      if (from !== target.path || !basename(dirname(String(to))).startsWith('.deleting-')) return realFs.renameSync(from, to);
      parentMode = realFs.lstatSync(dirname(String(to))).mode;
      throw Object.assign(new Error('Rename failed'), { code: 'EBUSY' });
    });
    await expect(deleteArchivedBoard({ workspaceRoot: target.workspace_root, stateDir: context.stateDir,
      boardId: target.board_id, signal })).rejects.toMatchObject({ code: 'TEAM_TASK_PERSISTENCE_UNCONFIRMED' });
    expect(parentMode).toBeDefined();
    if (process.platform !== 'win32') expect(parentMode! & 0o077).toBe(0);
    expect((await lstat(target.path)).isDirectory()).toBe(true);
    expect(await quarantineEntries(target.board.stateDir)).toEqual([]);
  });

  it('unlinks a nested file symlink without modifying the external file', async ({ skip }) => {
    const { other, seed } = await fixture();
    const target = await seed('file-link');
    await target.archive();
    const external = join(other, 'sentinel.txt');
    const nested = join(target.path, 'nested', 'child');
    await writeFile(external, 'external file');
    await mkdir(nested, { recursive: true });
    try {
      await symlink(external, join(nested, 'file-link'), 'file');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
        skip(`Windows file symlink creation is unavailable: ${code}`);
        return;
      }
      throw error;
    }
    await expect(target.remove()).resolves.toMatchObject({ structuredContent: { deleted: true } });
    await expect(lstat(target.path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(external, 'utf8')).toBe('external file');
    expect(await quarantineEntries(target.board.stateDir)).toEqual([]);
  });

  it('removes a nested directory link without traversing into the external directory', async () => {
    const { other, seed } = await fixture();
    const target = await seed('directory-link');
    await target.archive();
    const nested = join(target.path, 'nested', 'child');
    const external = join(other, 'outside');
    await mkdir(nested, { recursive: true });
    await mkdir(external);
    await writeFile(join(external, 'sentinel.txt'), 'external directory');
    await symlink(external, join(nested, 'linked-dir'), junction);
    if (process.platform === 'win32') {
      // Exercise the junction fallback even if this Windows host can unlink it.
      vi.mocked(unlinkSync).mockImplementation(path => {
        if (basename(String(path)) === 'linked-dir') throw Object.assign(new Error('Cannot unlink junction'), { code: 'EPERM' });
        realFs.unlinkSync(path);
      });
    }
    await expect(target.remove()).resolves.toMatchObject({ structuredContent: { deleted: true } });
    await expect(lstat(target.path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readdir(external)).toEqual(['sentinel.txt']);
    expect(await readFile(join(external, 'sentinel.txt'), 'utf8')).toBe('external directory');
    expect(await quarantineEntries(target.board.stateDir)).toEqual([]);
  });

  it.skipIf(process.platform !== 'win32')('retries a busy quarantine parent after the staged board is gone', async () => {
    const { seed } = await fixture();
    const target = await seed('busy-quarantine');
    await target.archive();
    let attempts = 0;
    vi.mocked(rmdirSync).mockImplementation(path => {
      if (basename(String(path)).startsWith('.deleting-') && ++attempts === 1) {
        throw Object.assign(new Error('Quarantine busy'), { code: 'EBUSY' });
      }
      realFs.rmdirSync(path);
    });
    await expect(target.remove()).resolves.toMatchObject({ structuredContent: { deleted: true } });
    expect(attempts).toBe(2);
    expect(await quarantineEntries(target.board.stateDir)).toEqual([]);
  });

  it.skipIf(process.platform !== 'win32')('keeps a nested directory pinned across a transient removal failure', async () => {
    const { context, seed } = await fixture();
    const target = await seed('busy-child');
    await target.archive();
    await mkdir(join(target.path, 'pinned-child'));
    let pinnedPath: string | undefined;
    vi.mocked(rmdirSync).mockImplementation(path => {
      if (basename(String(path)) === 'pinned-child' && pinnedPath === undefined) {
        pinnedPath = String(path);
        throw Object.assign(new Error('Directory busy'), { code: 'EBUSY' });
      }
      realFs.rmdirSync(path);
    });
    vi.mocked(lstatSync).mockImplementation((path, options) => {
      const stat = realFs.lstatSync(path, options);
      if (pinnedPath !== undefined && path === pinnedPath && stat !== undefined && typeof stat.ino === 'bigint') {
        // Inject a different identity on retry without changing the fixture.
        stat.ino += 1n;
      }
      return stat;
    });
    await expect(deleteArchivedBoard({ workspaceRoot: target.workspace_root, stateDir: context.stateDir,
      boardId: target.board_id, signal })).rejects.toMatchObject({
      code: 'TEAM_TASK_PERSISTENCE_UNCONFIRMED', details: { path: expect.stringContaining('pinned-child') },
    });
    expect((await lstat(pinnedPath!)).isDirectory()).toBe(true);
  });

  it('blocks local opens, runtime calls and view operations while the cached board drains', async () => {
    const { context, run, seed } = await fixture();
    const target = await seed('evict-target');
    await target.archive();
    const runtime = await context.externalRuntime();
    cleanup.push(() => runtime.close());
    const close = target.board.close.bind(target.board);
    const started = deferred();
    const gate = deferred();
    vi.spyOn(target.board, 'close').mockImplementationOnce(async () => {
      started.resolve();
      await gate.promise;
      await close();
    });
    const removal = target.remove();
    try {
      await Promise.race([started.promise, removal]);
      await expect(context.boardFor(target.scope, signal)).rejects.toMatchObject({ code: 'TEAM_CONFLICT' });
      await expect(runtime.status(target.board)).rejects.toMatchObject({ code: 'TEAM_CONFLICT' });
      await expect(run('team_ui_get_snapshot', { view_token: target.view })).rejects.toMatchObject({ code: 'TEAM_CONFLICT' });
    } finally {
      gate.resolve();
    }
    await expect(removal).resolves.toMatchObject({ structuredContent: { deleted: true } });
  });

  it.each([true, false])('physically deletes the board and every bound session (deleted_current = %s)', async deletedCurrent => {
    const { context, home, other, run, seed } = await fixture();
    const target = await seed('delete-me');
    const extraView = token(await run('team_ui_open', target.scope));
    const keep = await seed('delete-me', other);
    await target.archive();
    // Ensure runtime shells are detached too, and external directories survive deletion.
    const runtime = await context.externalRuntime();
    cleanup.push(() => runtime.close());
    await runtime.status(target.board);
    await writeFile(join(other, 'sentinel.txt'), 'do not remove');
    await symlink(other, join(target.path, 'unrelated-directory'), junction);
    const outcomes = join(target.board.stateDir, 'verify-leases', target.board_id);
    await mkdir(outcomes, { recursive: true });
    await writeFile(join(outcomes, 'settled.json'), '{}');
    const activeFile = join(home, '.gemini', 'config', 'agent-team', 'active-workspace.json');
    const baseline = await readFile(activeFile, 'utf8');
    expect(recentBoards(home)).toHaveLength(2);
    await expect(target.remove(deletedCurrent ? target.view : keep.view)).resolves.toMatchObject({
      structuredContent: { ...target.scope, deleted: true, deleted_current: deletedCurrent },
    });
    await expect(lstat(target.path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readdir(target.board.stateDir)).toEqual(['verify-leases']);
    expect(await readFile(join(other, 'sentinel.txt'), 'utf8')).toBe('do not remove');
    expect(await readFile(join(outcomes, 'settled.json'), 'utf8')).toBe('{}');
    expect(recentBoards(home)).toEqual([expect.objectContaining(keep.scope)]);
    expect(await readFile(activeFile, 'utf8')).toBe(baseline);
    for (const view_token of [target.view, extraView]) {
      await expect(run('team_ui_get_snapshot', { view_token })).rejects.toMatchObject({ code: 'TEAM_UI_VIEW_EXPIRED' });
    }
    await expect(run('team_ui_get_snapshot', { view_token: keep.view })).resolves.toMatchObject({ structuredContent: { board_id: keep.board_id } });
    await expect(runtime.status(target.board)).rejects.toMatchObject({ code: 'TEAM_CONFLICT' });
    const reopened = await context.boardFor(target.scope, signal);
    expect(reopened).not.toBe(target.board);
    await expect(runtime.status(reopened)).resolves.toEqual({ members: [] });
  });
});
