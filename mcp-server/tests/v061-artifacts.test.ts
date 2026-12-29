/** v0.6.1: unified current-board artifact policy (review #1) and squash cleanup guidance (review #7). */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { prepareWorkspace, resolveManagedWorktreeRoot } from '../src/external/workspace-tools.js';
import { createTeamTools } from '../src/external/team-tools-bridge.js';
import { TaskBoard } from '../src/task-board.js';
import { toModelTaskListPage } from '../src/task-view.js';
import { ARTIFACT_REFERENCE_NOTE, TeamError } from '../src/types.js';
import { isBoardArtifactRelativePath } from '../src/write-scope-policy.js';
import { checkWorktreeMergeConflicts, gcStaleWorktrees, mergeWorktreeIntoWorkspace } from '../src/worktree-merge.js';

const temp = realpathSync(tmpdir());
const fixtures: string[] = [];
const redact = (text: string) => text;

function fixture(): string {
  const dir = mkdtempSync(join(temp, 'v061-fixture-'));
  fixtures.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of fixtures.splice(0).reverse()) {
    const name = basename(dir);
    expect(name).toMatch(/^(?:agent-team-)?v061-fixture-[a-zA-Z0-9]+$/u);
    expect(dirname(dir)).toBe(name.startsWith('agent-team-') ? realpathSync.native(resolveManagedWorktreeRoot()) : temp);
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false',
    '-c', 'core.hooksPath=', ...args,
  ], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function repository(): string {
  const root = fixture();
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(root, '.gitignore'), '.agent-team/\n');
  writeFileSync(join(root, 'src.txt'), 'baseline\n');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'base');
  return root;
}

async function managed(workspaceRoot: string) {
  const prepared = await prepareWorkspace({ workspaceRoot, mode: 'worktree', memberId: 'v061-fixture', redact });
  fixtures.push(dirname(prepared.path));
  return prepared;
}

function commitArtifact(worktreePath: string, artifact: string): void {
  mkdirSync(dirname(join(worktreePath, artifact)), { recursive: true });
  writeFileSync(join(worktreePath, artifact), 'report\n');
  git(worktreePath, 'add', '-f', '--', artifact);
  git(worktreePath, 'commit', '-m', 'handoff artifact');
}

describe('copying a board artifact path', () => {
  it.each(['modern', 'absent', 'denied', 'legacy failure'])('returns the correct result with a %s clipboard', async mode => {
    class ElementStub {
      isConnected = true;
      focus = vi.fn();
    }
    const previous = new ElementStub();
    const area = Object.assign(new ElementStub(), { value: '', readOnly: false, tabIndex: 0, setAttribute: vi.fn(), select: vi.fn(), remove: vi.fn() });
    const append = vi.fn((_area: typeof area) => {});
    const execCommand = vi.fn(() => {
      if (mode === 'legacy failure') throw new Error('copy not permitted');
      return true;
    });
    const writeText = vi.fn(async (_text: string) => { if (mode !== 'modern') throw new Error('permission denied'); });
    const path = '.agent-team/artifacts/board1/report.md';
    vi.stubGlobal('navigator', mode === 'absent' ? {} : { clipboard: { writeText } });
    vi.stubGlobal('document', { activeElement: previous, body: { append }, createElement: () => area, execCommand });
    vi.stubGlobal('HTMLElement', ElementStub);
    try {
      const modulePath = '../ui/view-utils.ts';
      const { copyText } = await import(modulePath) as { copyText(text: string): Promise<boolean> };
      await expect(copyText(path)).resolves.toBe(mode !== 'legacy failure');
      if (mode === 'absent') expect(writeText).not.toHaveBeenCalled();
      else expect(writeText).toHaveBeenCalledWith(path);
      if (mode === 'modern') expect(append).not.toHaveBeenCalled();
      else {
        expect(append.mock.calls[0]?.[0]).toBe(area);
        expect([area.value, area.readOnly, area.tabIndex]).toEqual([path, true, -1]);
        expect(area.setAttribute).toHaveBeenCalledWith('style', 'position: fixed; top: -9999px; left: -9999px; opacity: 0; pointer-events: none');
        expect(area.focus).toHaveBeenCalledWith({ preventScroll: true });
        expect(area.select).toHaveBeenCalledOnce();
        expect(execCommand).toHaveBeenCalledWith('copy');
        expect(area.remove).toHaveBeenCalledOnce();
        expect(previous.focus).toHaveBeenCalledWith({ preventScroll: true });
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('isBoardArtifactRelativePath', () => {
  it('accepts only normal files below the current board artifact directory', () => {
    expect(isBoardArtifactRelativePath('worker', '.agent-team/artifacts/worker/report.md')).toBe(true);
    expect(isBoardArtifactRelativePath('worker', '.agent-team/artifacts/worker/deep/dir/report.md')).toBe(true);
    expect(isBoardArtifactRelativePath('worker', String.raw`.agent-team\artifacts\worker\report.md`)).toBe(true);
    expect(isBoardArtifactRelativePath('worker', './.agent-team/artifacts/worker/report.md')).toBe(true);
    expect(isBoardArtifactRelativePath('golden-board', '.agent-team/artifacts/golden-board/report.md')).toBe(true);
    const rejected: ReadonlyArray<readonly [string | undefined, string]> = [
      ['worker', '.agent-team/artifacts/other/report.md'],
      ['worker', '.agent-team/artifacts/WORKER/report.md'],
      ['worker', '.agent-team/artifacts/worker'],
      ['worker', '.agent-team/artifacts/worker/'],
      ['worker', '.agent-team/artifacts/worker/../other/report.md'],
      ['worker', '.agent-team/artifacts/worker/../worker/report.md'],
      ['worker', '.agent-team/models.json'],
      ['worker', '.agent-team/artifacts/worker/.env'],
      ['worker', '.agent-team/artifacts/worker/.git/config'],
      ['worker', '.agent-team/artifacts/worker/sub/.agent-team/activity.json'],
      ['worker', '/.agent-team/artifacts/worker/report.md'],
      ['worker', 'C:/tmp/report.md'],
      ['worker', 'src/report.md'],
      ['artifacts', '.agent-team/artifacts/artifacts/report.md'],
      ['external', '.agent-team/artifacts/external/report.md'],
      ['transcripts', '.agent-team/artifacts/transcripts/report.md'],
      ['spill', '.agent-team/artifacts/spill/report.md'],
      ['journal.jsonl', '.agent-team/artifacts/journal.jsonl/report.md'],
      ['bad id', '.agent-team/artifacts/bad id/report.md'],
      [undefined, '.agent-team/artifacts/worker/report.md'],
    ];
    for (const [boardId, path] of rejected) {
      expect(isBoardArtifactRelativePath(boardId, path), boardId + ':' + path).toBe(false);
    }
  });
});

describe('worktree merge accepts only current-board artifacts outside write scopes', () => {
  it('passes the current board handoff while other boards and source changes stay blocked', async () => {
    const workspaceRoot = repository();
    const tree = await managed(workspaceRoot);
    const worktreePath = tree.path;
    const artifact = '.agent-team/artifacts/board1/report.md';
    commitArtifact(worktreePath, artifact);
    const base = { workspaceRoot, worktreePath, writeScopes: ['docs'], redact };
    const allowed = await checkWorktreeMergeConflicts({ ...base, artifactBoardId: 'board1' });
    expect(allowed).toMatchObject({ available: true, ok: true, can_merge: true, out_of_scope_files: [] });
    expect(allowed.changed_files).toEqual([artifact]);
    for (const other of ['board2', undefined]) {
      const blocked = await checkWorktreeMergeConflicts(other === undefined ? base : { ...base, artifactBoardId: other });
      expect(blocked.can_merge).toBe(false);
      expect(blocked.out_of_scope_files).toEqual([artifact]);
      expect(blocked.message).toContain(artifact);
    }
    await expect(mergeWorktreeIntoWorkspace({ ...base, artifactBoardId: 'board2', strategy: 'merge', confirmed: true }))
      .rejects.toMatchObject({ code: 'TEAM_INVALID_WRITE_SCOPE' });
    expect(existsSync(join(workspaceRoot, artifact))).toBe(false);
    const merged = await mergeWorktreeIntoWorkspace({ ...base, artifactBoardId: 'board1', strategy: 'merge', confirmed: true });
    expect(merged).toMatchObject({ merged: true, manual_cleanup_required: false, worktree_path: resolve(worktreePath) });
    expect(readFileSync(join(workspaceRoot, artifact), 'utf8')).toBe('report\n');
  }, 30_000);

  it('still fails closed for source changes outside the task write scopes', async () => {
    const workspaceRoot = repository();
    const tree = await managed(workspaceRoot);
    writeFileSync(join(tree.path, 'src.txt'), 'changed\n');
    git(tree.path, 'commit', '-am', 'outside scope');
    const options = { workspaceRoot, worktreePath: tree.path, writeScopes: ['docs'], artifactBoardId: 'board1', redact };
    const preflight = await checkWorktreeMergeConflicts(options);
    expect(preflight).toMatchObject({ ok: true, can_merge: false });
    expect(preflight.out_of_scope_files).toEqual(['src.txt']);
    await expect(mergeWorktreeIntoWorkspace({ ...options, strategy: 'merge', confirmed: true }))
      .rejects.toMatchObject({ code: 'TEAM_INVALID_WRITE_SCOPE' });
  }, 30_000);
});

describe('squash merges keep the fail-closed GC and report manual cleanup', () => {
  it('keeps the non-ancestor checkout and points the operator to manual removal', async () => {
    const workspaceRoot = repository();
    const tree = await managed(workspaceRoot);
    const worktreePath = tree.path;
    const artifact = '.agent-team/artifacts/board1/report.md';
    commitArtifact(worktreePath, artifact);
    const merged = await mergeWorktreeIntoWorkspace({
      workspaceRoot, worktreePath, writeScopes: ['docs'], artifactBoardId: 'board1', strategy: 'squash', confirmed: true,
    });
    expect(merged).toMatchObject({ merged: true, manual_cleanup_required: true, worktree_path: resolve(worktreePath) });
    expect(merged.message).toContain('squash');
    expect(merged.message).toContain('尚未提交');
    expect(merged.message).toContain('git worktree remove');
    expect(existsSync(join(workspaceRoot, artifact))).toBe(true);
    git(workspaceRoot, 'commit', '-m', 'squash handoff');
    expect(git(workspaceRoot, 'status', '--porcelain')).toBe('');
    // Fail-closed cleanup keeps the checkout since its HEAD moved and a squash merge leaves no
    // ancestry relation; both reasons are positive refusals, never an assumed cleanup.
    const released = await tree.cleanup();
    expect(released).toMatchObject({ removed: false });
    expect(released.warning).toMatch(/HEAD moved|not known to be merged into the workspace/u);
    expect(existsSync(worktreePath)).toBe(true);
    // GC reaches the ancestry check (no starting HEAD) and skips the squash-merged checkout.
    const gc = await gcStaleWorktrees({ workspaceRoot });
    expect(gc).toMatchObject({ pruned: false, removed_paths: [] });
    expect(gc.skipped_paths.map((p) => resolve(p))).toContain(resolve(worktreePath));
    expect(existsSync(worktreePath)).toBe(true);
    // The merge result tells the operator how to finish cleanup after the squash is committed.
    git(workspaceRoot, 'worktree', 'remove', worktreePath);
    expect(existsSync(worktreePath)).toBe(false);
  }, 30_000);
});

describe('P1-4 (R17): explicit artifact replacement, provenance, reopen history & legacy journal replay', () => {
  const eightRoundOne = Array.from({ length: 8 }, (_, i) => `.agent-team/artifacts/r17/round1-${i + 1}.md`);
  const twoRoundTwo = ['.agent-team/artifacts/r17/round2-a.md', '.agent-team/artifacts/r17/round2-b.md'];

  it('rejects overflow by default, refuses silent clear on replace=true, and preserves prior history + provenance across reopen and reload', async () => {
    const ws = fixture();
    const board = new TaskBoard({ workspaceRoot: ws, boardId: 'r17', stateDir: '.agent-team' });
    const created = await board.createTask({ subject: 'R17 artifacts', description: 'track rounds', writeScopes: ['docs'] });
    const claimed = await board.updateTask({
      taskId: created.id, expectedRevision: created.revision, action: 'claim', caller: 'ext:worker-a', callerRole: 'member',
    });
    if ('deleted' in claimed) throw new Error('unexpected delete');

    // Fill all 8 artifact slots in round 1 from an isolated worktree.
    const filled = await board.updateTask({
      taskId: created.id,
      expectedRevision: claimed.revision,
      action: 'complete',
      caller: 'ext:worker-a',
      callerRole: 'member',
      output: 'round 1 complete',
      artifactPaths: eightRoundOne,
      artifactWorkspaceMode: 'worktree',
    });
    if ('deleted' in filled) throw new Error('unexpected delete');
    expect(filled.artifact_paths).toEqual(eightRoundOne);
    expect(filled.artifact_reference_note).toBe(ARTIFACT_REFERENCE_NOTE);
    expect(filled.artifact_sources).toHaveLength(8);
    expect(filled.artifact_sources?.[0]).toMatchObject({
      path: eightRoundOne[0],
      recorded_by: 'ext:worker-a',
      revision: filled.revision,
      workspace_mode: 'worktree',
    });

    // Reopen preserves old 8 references and snapshots them into artifact_history(reason="reopened").
    const reopened = await board.updateTask({
      taskId: created.id,
      expectedRevision: filled.revision,
      action: 'reopen',
      caller: 'lead',
      callerRole: 'lead',
      output: 'reopen for round 2',
    });
    if ('deleted' in reopened) throw new Error('unexpected delete');
    expect(reopened.artifact_paths).toEqual(eightRoundOne);
    expect(reopened.artifact_history).toEqual([
      expect.objectContaining({
        artifact_paths: eightRoundOne,
        recorded_by: 'ext:worker-a',
        revision: filled.revision,
        workspace_mode: 'worktree',
        reason: 'reopened',
      }),
    ]);

    const claimed2 = await board.updateTask({
      taskId: created.id, expectedRevision: reopened.revision, action: 'claim', caller: 'ext:worker-b', callerRole: 'member',
    });
    if ('deleted' in claimed2) throw new Error('unexpected delete');

    // Reproduce overflow: without replaceArtifactPaths, registering a 9th path still fails (never silently drops).
    await expect(board.updateTask({
      taskId: created.id,
      expectedRevision: claimed2.revision,
      action: 'edit',
      caller: 'ext:worker-b',
      callerRole: 'member',
      artifactPaths: [twoRoundTwo[0]!],
      artifactWorkspaceMode: 'main',
    })).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' });

    // Explicit replace without paths or with empty array MUST fail (never silently clear).
    await expect(board.updateTask({
      taskId: created.id,
      expectedRevision: claimed2.revision,
      action: 'edit',
      caller: 'ext:worker-b',
      callerRole: 'member',
      replaceArtifactPaths: true,
    })).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' });

    await expect(board.updateTask({
      taskId: created.id,
      expectedRevision: claimed2.revision,
      action: 'edit',
      caller: 'ext:worker-b',
      callerRole: 'member',
      replaceArtifactPaths: true,
      artifactPaths: [],
    })).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' });

    // Confirm failed attempts did not mutate the board or clear existing artifacts.
    const unchanged = await board.getTask({ taskId: created.id });
    expect(unchanged.revision).toBe(claimed2.revision);
    expect(unchanged.artifact_paths).toEqual(eightRoundOne);

    // Explicit replacement succeeds, switches active artifacts to round 2 (main workspace),
    // and keeps round 1 references queryable in artifact_history.
    const replaced = await board.updateTask({
      taskId: created.id,
      expectedRevision: claimed2.revision,
      action: 'edit',
      caller: 'ext:worker-b',
      callerRole: 'member',
      output: 'round 2 artifacts',
      artifactPaths: twoRoundTwo,
      replaceArtifactPaths: true,
      artifactWorkspaceMode: 'main',
    });
    if ('deleted' in replaced) throw new Error('unexpected delete');
    expect(replaced.artifact_paths).toEqual(twoRoundTwo);
    expect(replaced.artifact_sources).toEqual([
      expect.objectContaining({ path: twoRoundTwo[0], recorded_by: 'ext:worker-b', revision: replaced.revision, workspace_mode: 'main' }),
      expect.objectContaining({ path: twoRoundTwo[1], recorded_by: 'ext:worker-b', revision: replaced.revision, workspace_mode: 'main' }),
    ]);
    expect(replaced.artifact_history?.some((h) => h.reason === 'replaced' && h.artifact_paths.length === 8)).toBe(true);
    expect(replaced.artifact_reference_note).toBe(ARTIFACT_REFERENCE_NOTE);

    // Restart / reload from JSONL journal preserves full provenance and history.
    const reloaded = new TaskBoard({ workspaceRoot: ws, boardId: 'r17', stateDir: '.agent-team' });
    const fetched = await reloaded.getTask({ taskId: created.id });
    expect(fetched.artifact_paths).toEqual(twoRoundTwo);
    expect(fetched.artifact_sources).toEqual(replaced.artifact_sources);
    expect(fetched.artifact_history).toEqual(replaced.artifact_history);
    expect(fetched.artifact_reference_note).toBe(ARTIFACT_REFERENCE_NOTE);

    // R14 model-facing task list stays compact: keeps artifact_paths but omits verbose provenance/history.
    const modelList = toModelTaskListPage(await reloaded.listTasks());
    expect(modelList.tasks[0]?.artifact_paths).toEqual(twoRoundTwo);
    expect('artifact_sources' in (modelList.tasks[0] as unknown as Record<string, unknown>)).toBe(false);
    expect('artifact_history' in (modelList.tasks[0] as unknown as Record<string, unknown>)).toBe(false);
  });

  it('distinguishes worktree vs inherit workspace_mode through external team-tools-bridge and replays legacy journals untouched', async () => {
    const ws = fixture();
    const board = new TaskBoard({ workspaceRoot: ws, boardId: 'r17-bridge', stateDir: '.agent-team' });
    const t1 = await board.createTask({ subject: 'worktree task', description: 'desc', writeScopes: ['src'] });
    const t2 = await board.createTask({ subject: 'main task', description: 'desc', writeScopes: ['docs'] });

    const wtTools = createTeamTools(board, 'ext:wt-worker', redact, { workspaceMode: 'worktree' });
    const mainTools = createTeamTools(board, 'ext:main-worker', redact, { workspaceMode: 'inherit' });
    const wtUpdate = wtTools.find((t) => t.name === 'team_task_update')!;
    const mainUpdate = mainTools.find((t) => t.name === 'team_task_update')!;

    await wtUpdate.execute('c1', { task_id: t1.id, expected_revision: t1.revision, action: 'claim' });
    await wtUpdate.execute('c2', {
      task_id: t1.id, expected_revision: t1.revision + 1, action: 'edit',
      artifact_paths: ['.agent-team/artifacts/r17-bridge/wt-out.md'],
    });
    await mainUpdate.execute('c3', { task_id: t2.id, expected_revision: t2.revision, action: 'claim' });
    await mainUpdate.execute('c4', {
      task_id: t2.id, expected_revision: t2.revision + 1, action: 'edit',
      artifact_paths: ['.agent-team/artifacts/r17-bridge/main-out.md'],
    });

    const g1 = await board.getTask({ taskId: t1.id });
    const g2 = await board.getTask({ taskId: t2.id });
    expect(g1.artifact_sources?.[0]?.workspace_mode).toBe('worktree');
    expect(g2.artifact_sources?.[0]?.workspace_mode).toBe('main');

    // Verify legacy JSONL without artifact_sources / artifact_history replays cleanly and untouched.
    const legacyDir = join(ws, '.agent-team', 'legacy-r17');
    mkdirSync(legacyDir, { recursive: true });
    const legacyJournalPath = join(legacyDir, 'journal.jsonl');
    const legacyContent = [
      JSON.stringify({
        v: 1, type: 'task', at: '2026-01-01T00:00:00.000Z',
        task: {
          id: 'task-1', revision: 1, subject: 'legacy', description: 'old',
          status: 'pending', ownerId: null, ownerName: null,
          blockedBy: [], writeScopes: [], artifact_paths: ['.agent-team/artifacts/legacy-r17/old.md'],
          createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
        },
      }),
    ].join('\n') + '\n';
    writeFileSync(legacyJournalPath, legacyContent, 'utf8');
    const legacyBoard = new TaskBoard({ workspaceRoot: ws, boardId: 'legacy-r17', stateDir: '.agent-team' });
    const legacyTask = await legacyBoard.getTask({ taskId: 'task-1' });
    expect(legacyTask.artifact_paths).toEqual(['.agent-team/artifacts/legacy-r17/old.md']);
    expect(legacyTask.artifact_sources).toBeUndefined();
    expect(legacyTask.artifact_history).toBeUndefined();
    expect(readFileSync(legacyJournalPath, 'utf8')).toBe(legacyContent);

    // Appending [old, new] to a legacy task must NOT misattribute the legacy path to the new caller.
    const legacyClaimed = await legacyBoard.updateTask({
      taskId: 'task-1', expectedRevision: legacyTask.revision, action: 'claim', caller: 'ext:worker-b', callerRole: 'member',
    });
    if ('deleted' in legacyClaimed) throw new Error('unexpected delete');
    const legacyAppended = await legacyBoard.updateTask({
      taskId: 'task-1',
      expectedRevision: legacyClaimed.revision,
      action: 'edit',
      caller: 'ext:worker-b',
      callerRole: 'member',
      artifactPaths: ['.agent-team/artifacts/legacy-r17/old.md', '.agent-team/artifacts/legacy-r17/new.md'],
      artifactWorkspaceMode: 'main',
    });
    if ('deleted' in legacyAppended) throw new Error('unexpected delete');
    expect(legacyAppended.artifact_paths).toEqual([
      '.agent-team/artifacts/legacy-r17/old.md',
      '.agent-team/artifacts/legacy-r17/new.md',
    ]);
    expect(legacyAppended.artifact_sources).toEqual([
      expect.objectContaining({
        path: '.agent-team/artifacts/legacy-r17/new.md',
        recorded_by: 'ext:worker-b',
        workspace_mode: 'main',
      }),
    ]);
    expect(TeamError).toBeDefined();
  });

  it('rejects replace_artifact_paths on actions other than edit/complete without changing revision or artifacts', async () => {
    const ws = fixture();
    const board = new TaskBoard({ workspaceRoot: ws, boardId: 'r17-action-guard', stateDir: '.agent-team' });
    const created = await board.createTask({ subject: 'Guard replace action', description: 'desc', writeScopes: ['src'] });
    const claimed = await board.updateTask({
      taskId: created.id, expectedRevision: created.revision, action: 'claim', caller: 'ext:worker-a', callerRole: 'member',
    });
    if ('deleted' in claimed) throw new Error('unexpected delete');
    const edited = await board.updateTask({
      taskId: created.id,
      expectedRevision: claimed.revision,
      action: 'edit',
      caller: 'ext:worker-a',
      callerRole: 'member',
      artifactPaths: ['.agent-team/artifacts/r17-action-guard/keep.md'],
      artifactWorkspaceMode: 'main',
    });
    if ('deleted' in edited) throw new Error('unexpected delete');

    for (const action of ['claim', 'release', 'reassign', 'set_dependencies', 'reopen', 'delete'] as const) {
      await expect(board.updateTask({
        taskId: created.id,
        expectedRevision: edited.revision,
        action,
        caller: 'lead',
        callerRole: 'lead',
        ...(action === 'set_dependencies' ? { blockedBy: [] } : {}),
        artifactPaths: ['.agent-team/artifacts/r17-action-guard/overwrite.md'],
        replaceArtifactPaths: true,
      })).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' });
    }

    const after = await board.getTask({ taskId: created.id });
    expect(after.revision).toBe(edited.revision);
    expect(after.artifact_paths).toEqual(['.agent-team/artifacts/r17-action-guard/keep.md']);
    expect(after.artifact_history).toBeUndefined();
  });

  it('preserves artifact provenance and history across verify failures, interrupts, resume, review verdicts and cold reload, and keeps per-path attribution on handoff replacement', async () => {
    const ws = fixture();
    const board = new TaskBoard({ workspaceRoot: ws, boardId: 'r17-preserve', stateDir: '.agent-team' });
    const created = await board.createTask({
      subject: 'Full lifecycle provenance',
      description: 'Verify review/verify/interrupt transitions keep artifact provenance',
      writeScopes: ['src'],
      reviewModel: 'reviewer',
      maxReviewRounds: 2,
    });
    const claimedA = await board.updateTask({
      taskId: created.id, expectedRevision: created.revision, action: 'claim', caller: 'ext:worker-a', callerRole: 'member',
    });
    if ('deleted' in claimedA) throw new Error('unexpected delete');

    // Member A registers path-a in an isolated worktree.
    const editedA = await board.updateTask({
      taskId: created.id,
      expectedRevision: claimedA.revision,
      action: 'edit',
      caller: 'ext:worker-a',
      callerRole: 'member',
      artifactPaths: ['.agent-team/artifacts/r17-preserve/path-a.md'],
      artifactWorkspaceMode: 'worktree',
    });
    if ('deleted' in editedA) throw new Error('unexpected delete');

    // Verify failure, interrupt, and resume must NOT erase artifact provenance.
    const strike = await board.recordVerifyFailure({
      taskId: created.id,
      expectedRevision: editedA.revision,
      caller: 'ext:worker-a',
      output: 'verify failed',
      summary: 'verify failed',
      maxFailures: 3,
    });
    const interrupted = await board.markTaskInterrupted({
      taskId: created.id,
      expectedRevision: strike.task.revision,
      expectedOwner: 'ext:worker-a',
      reason: 'budget_limit_reached',
    });
    expect(interrupted?.artifact_sources).toEqual([
      expect.objectContaining({ path: '.agent-team/artifacts/r17-preserve/path-a.md', recorded_by: 'ext:worker-a', workspace_mode: 'worktree' }),
    ]);
    const resumed = await board.resumeTask({
      taskId: created.id,
      expectedRevision: interrupted!.revision,
      expectedOwner: 'ext:worker-a',
      expectedStatusReason: 'budget_limit_reached',
    });
    expect(resumed?.artifact_sources).toEqual(interrupted?.artifact_sources);

    // Member B takes over in main workspace, appends path-b, then completes and passes automated review.
    const reassignedB = await board.updateTask({
      taskId: created.id, expectedRevision: resumed!.revision, action: 'reassign', caller: 'lead', callerRole: 'lead', owner: 'ext:worker-b',
    });
    if ('deleted' in reassignedB) throw new Error('unexpected delete');
    const completedB = await board.updateTask({
      taskId: created.id,
      expectedRevision: reassignedB.revision,
      action: 'complete',
      caller: 'ext:worker-b',
      callerRole: 'member',
      output: 'done by B',
      artifactPaths: ['.agent-team/artifacts/r17-preserve/path-b.md'],
      artifactWorkspaceMode: 'main',
    });
    if ('deleted' in completedB) throw new Error('unexpected delete');

    const approved = await board.recordReviewOutcome({
      taskId: created.id,
      expectedRevision: completedB.revision,
      reviewStatus: 'passed',
      reviewVerdict: 'approved',
      reviewRounds: 1,
      reviewOutput: 'APPROVED: checked',
      model: 'reviewer',
    });
    expect(approved?.artifact_sources).toEqual([
      expect.objectContaining({ path: '.agent-team/artifacts/r17-preserve/path-a.md', recorded_by: 'ext:worker-a', revision: editedA.revision, workspace_mode: 'worktree' }),
      expect.objectContaining({ path: '.agent-team/artifacts/r17-preserve/path-b.md', recorded_by: 'ext:worker-b', revision: completedB.revision, workspace_mode: 'main' }),
    ]);

    // Reopen and explicitly replace: history entry must preserve per-path A(worktree) and B(main)
    // without misattributing path-a to worker-b!
    const reopened = await board.updateTask({
      taskId: created.id, expectedRevision: approved!.revision, action: 'reopen', caller: 'lead', callerRole: 'lead',
    });
    if ('deleted' in reopened) throw new Error('unexpected delete');
    expect(reopened.artifact_history?.[0]).toMatchObject({
      reason: 'reopened',
      recorded_by: null,
      revision: null,
      workspace_mode: 'unknown',
      artifact_paths: ['.agent-team/artifacts/r17-preserve/path-a.md', '.agent-team/artifacts/r17-preserve/path-b.md'],
    });
    expect(reopened.artifact_history?.[0]?.sources).toEqual([
      expect.objectContaining({ path: '.agent-team/artifacts/r17-preserve/path-a.md', recorded_by: 'ext:worker-a', revision: editedA.revision, workspace_mode: 'worktree' }),
      expect.objectContaining({ path: '.agent-team/artifacts/r17-preserve/path-b.md', recorded_by: 'ext:worker-b', revision: completedB.revision, workspace_mode: 'main' }),
    ]);

    // Cold reload from disk preserves exact per-path provenance and history.
    const cold = new TaskBoard({ workspaceRoot: ws, boardId: 'r17-preserve', stateDir: '.agent-team' });
    const reloaded = await cold.getTask({ taskId: created.id });
    expect(reloaded.artifact_sources).toEqual(reopened.artifact_sources);
    expect(reloaded.artifact_history).toEqual(reopened.artifact_history);
  });
});
