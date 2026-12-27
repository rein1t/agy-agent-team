import { lstat, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { updateBoardActivity, type ActivityMember, type ActivityModelUsage } from '../src/activity.js';
import { generateBoardSummary, type BoardSummaryLiveMember } from '../src/board-summary.js';
import { TaskBoard } from '../src/task-board.js';
import { registerBoardTools } from '../src/tools/board-tools.js';
import { createToolContext } from '../src/tools/context.js';
import { registerUiTools } from '../src/tools/ui-tools.js';
import type { TaskBoardSnapshot } from '../src/types.js';
import * as recovery from '../src/ui/board-recovery.js';

const now = () => new Date('2026-01-01T12:00:00.000Z');
const identity = (text: string) => text;
const usage = { input_tokens: 75, output_tokens: 10, cache_read_tokens: 25, cache_write_tokens: 2 };

let workspace: string;
let board: TaskBoard;
function boardDir() { return join(board.stateDir, board.boardId); }

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'board-summary-'));
  board = new TaskBoard({ workspaceRoot: workspace, boardId: 'delivery' });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await board.close();
  await rm(workspace, { recursive: true, force: true });
});

function member(member_id: string, patch: Partial<ActivityMember> = {}): ActivityMember {
  return { member_id, label: member_id, kind: 'external', role: 'worker', state: 'idle',
    state_at: now().toISOString(), updated_at: now().toISOString(), logs: [], ...patch };
}

function model(model_alias: string, patch: Partial<ActivityModelUsage> = {}): ActivityModelUsage {
  return { model_alias, protocol: 'openai-responses', requests: 1, total_tokens: 112, ...usage, priced: false, ...patch };
}

async function claim(subject: string, caller: string, verifyCmd?: string, reviewModel?: string) {
  const task = await board.createTask({ subject, description: 'Work description', verifyCmd, reviewModel,
    ...(reviewModel === undefined ? {} : { maxReviewRounds: 2 }) });
  return board.updateTask({ taskId: task.id, expectedRevision: task.revision, action: 'claim', caller });
}

describe('generateBoardSummary', () => {
  it.each([
    ['handover', 'zh-CN', '交付交接报告', '概览', '分工与验收', 'Token / 成本 / 缓存命中率', '未完成、阻塞或未验证事项'],
    ['handover', 'en', 'Delivery Handover Report', 'Overview', 'Division & Acceptance', 'Token / Cost / Cache Hit Rate', 'Open Items'],
    ['pr', 'zh-CN', 'PR 描述', '摘要', '变更与验证', '资源用量', '未完成、阻塞或未验证事项'],
    ['pr', 'en', 'PR Description', 'Summary', 'Changes & Verification', 'Resource Usage', 'Open Items'],
  ] as const)('renders %s in %s with stable counts and recorded plan metadata', async (format, locale, title, overview, divide, resource, open) => {
    const plan = await board.proposePlan({ tasks: [{ key: 'one', subject: 'Planned task', description: 'Plan text' }] }, true);
    const options = { format, locale, redact: identity, now };
    const result = await generateBoardSummary(board, options);
    expect(result).toEqual(await generateBoardSummary(board, options));
    expect(result).toMatchObject({ board_id: 'delivery', generated_at: now().toISOString(), format, locale, truncated: false });
    expect(result.byte_length).toBe(Buffer.byteLength(result.markdown, 'utf8'));
    expect(result.markdown.startsWith(`# ${title}\n`)).toBe(true);
    for (const heading of [overview, divide, resource, open]) expect(result.markdown).toContain(`## ${heading}\n`);
    expect(result.markdown).toContain(`${plan.status} (${locale === 'en' ? 'revision' : '修订'} ${plan.revision})`);
    expect(result.markdown).toContain('completed: 0 · in_progress: 0 · pending: 1 · blocked: 0 · interrupted: 0');
    expect(result.markdown).toContain('Planned task');
  });

  it('does not create state, the missing board directory, journal, or activity file', async () => {
    const result = await generateBoardSummary(board, { redact: identity, now });
    expect(result).toMatchObject({ format: 'handover', locale: 'zh-CN', truncated: false });
    expect(await readdir(workspace)).toEqual([]);
    await mkdir(board.stateDir);
    await generateBoardSummary(board, { redact: identity, now });
    expect(await readdir(board.stateDir)).toEqual([]);
    for (const path of [boardDir(), join(boardDir(), 'journal.jsonl'), join(boardDir(), 'activity.json')]) {
      await expect(lstat(path)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });

  it('shows exact executor evidence, latest verification, review, references, and reasons to follow up', async () => {
    const task = await claim('Delivered | done', 'ext:worker', 'check', 'audit-model');
    const failed = await board.recordVerifyFailure({ taskId: task.id, expectedRevision: task.revision,
      caller: 'ext:worker', summary: 'verify_cmd failed (exit 1, 3ms)', maxFailures: 3 });
    const completed = await board.updateTask({ taskId: task.id, expectedRevision: failed.task.revision, action: 'complete',
      caller: 'ext:worker', artifactPaths: ['src/implemented.ts'], verifyAttempts: 2, verifySummary: 'verify_cmd passed (exit 0, 3ms)' });
    await board.updateTask({ taskId: task.id, expectedRevision: completed.revision, action: 'review', caller: 'lead',
      callerRole: 'lead', reviewVerdict: 'approved', reviewOutput: 'Independent tests confirmed' });
    const unseen = await claim('Needs follow-up', 'ext:model-sounding-name', 'check');
    await board.recordVerifyFailure({ taskId: unseen.id, expectedRevision: unseen.revision, caller: 'ext:model-sounding-name',
      summary: 'verify_cmd failed (exit 2, 4ms)', maxFailures: 1 });
    const native = await claim('Native task', 'native:reported');
    await updateBoardActivity(board, doc => {
      doc.members.push(member('ext:worker', { model_alias: 'worker-alias', usage_by_model: [model('bucket-alias')] }));
      doc.members.push(member('native:reported', { kind: 'native', model_name: 'reported-name' }));
      doc.members.push(member('ext:different', { label: 'ext:model-sounding-name', model_alias: 'must-not-match-label' }));
    });

    const { markdown } = await generateBoardSummary(board, { locale: 'en', redact: identity, now });
    expect(markdown).toContain(`| ${task.id} | Delivered &#124; done | completed | ext:worker | worker-alias, bucket-alias | pass (attempts: 2, failures: 1) | audit-model · rounds: 1/2 · approved · passed | src/implemented.ts |`);
    expect(markdown).toContain(`| ${native.id} | Native task | in_progress | native:reported | reported-name | none (attempts: 0, failures: 0) |`);
    expect(markdown).toContain(`| ${unseen.id} | Needs follow-up | blocked | ext:model-sounding-name | unknown | fail (attempts: 1, failures: 1) |`);
    expect(markdown).not.toContain('must-not-match-label');
    expect(markdown).toContain('passed: 1 · caught_and_fixed: 0 · in_review: 0 · changes_requested: 0 · pending: 0');
    expect(markdown).toContain('accepted: 1 · unaccepted: 2');
    const open = markdown.split('## Open Items')[1];
    expect(open).toContain(`- ${unseen.id}: blocked · unaccepted · verification failed · model unknown`);
    expect(open).not.toContain(task.id);
  });

  it.each([
    ['en', 'effort', 'unknown'], ['zh-CN', '档位', '未知'],
  ] as const)('labels exact live effort in %s without guessing the model', async (locale, label, unknown) => {
    const matched = await claim('Recorded executor', 'ext:worker');
    const liveOnly = await claim('Live-only executor', 'ext:live-only');
    await updateBoardActivity(board, doc => {
      doc.members.push(member('ext:worker', { created_at: now().toISOString(), model_alias: 'worker|model' }));
    });
    const liveMembers = [
      { member_id: 'ext:worker', created_at: now().getTime(), reasoning_effort: 'high' },
      { member_id: 'ext:live-only', reasoning_effort: 'high' },
    ] as const;
    const { markdown } = await generateBoardSummary(board, { locale, redact: identity, now, liveMembers });
    expect(markdown).toContain(`| ${matched.id} | Recorded executor | in_progress | ext:worker | worker&#124;model (${label}: high) |`);
    expect(markdown).toContain(`| ${liveOnly.id} | Live-only executor | in_progress | ext:live-only | ${unknown} (${label}: high) |`);
  });

  it('keeps the offline report byte-identical for stale, ambiguous, or invalid live evidence', async () => {
    const created_at = now().toISOString();
    const createdAt = now().getTime();
    for (const id of ['stale', 'no-generation', 'non-finite', 'invalid-effort', 'absent-effort', 'wrong-id']) {
      await claim(id, `ext:${id}`);
    }
    await updateBoardActivity(board, doc => {
      for (const id of ['stale', 'non-finite', 'invalid-effort', 'absent-effort']) {
        doc.members.push(member(`ext:${id}`, { created_at, model_alias: `${id}-model` }));
      }
      doc.members.push(member('ext:no-generation', { model_alias: 'legacy-model' }));
    });
    const liveMembers: readonly BoardSummaryLiveMember[] = [
      { member_id: 'ext:stale', created_at: createdAt + 1, reasoning_effort: 'high' },
      { member_id: 'ext:no-generation', created_at: createdAt, reasoning_effort: 'high' },
      { member_id: 'ext:non-finite', created_at: Infinity, reasoning_effort: 'high' },
      { member_id: 'ext:invalid-effort', created_at: createdAt, reasoning_effort: 'unexpected' as BoardSummaryLiveMember['reasoning_effort'] },
      { member_id: 'ext:absent-effort', created_at: createdAt },
      { member_id: 'ext:wrong-id-suffix', reasoning_effort: 'high' },
    ];
    const options = { locale: 'en', redact: identity, now } as const;
    expect(await generateBoardSummary(board, { ...options, liveMembers })).toEqual(await generateBoardSummary(board, options));
  });

  it('reports aggregate and per-model usage without double counting or zero-filling an unknown or partial cost', async () => {
    await updateBoardActivity(board, doc => {
      doc.members.push(member('ext:priced', { usage, cost_usd: 2, usage_by_model: [model('paid', { priced: true, cost_usd: 2 })] }));
      doc.members.push(member('ext:partial', { usage, cost_usd: 0, usage_by_model: [model('unpriced', { cost_usd: 0 })] }));
      doc.members.push(member('ext:unknown', { usage }));
      doc.members.push(member('ext:bucket-only', { usage_by_model: [model('bucket', { priced: true, cost_usd: 1 })] }));
    });
    const { markdown } = await generateBoardSummary(board, { locale: 'en', redact: identity, now });
    expect(markdown).toContain('| Board total | 300 | 40 | 100 | 8 | 448 | 25.00% | partial ($3) |');
    expect(markdown).toContain('| ext:priced | 75 | 10 | 25 | 2 | 112 | 25.00% | $2 |');
    expect(markdown).toContain('| ext:partial | 75 | 10 | 25 | 2 | 112 | 25.00% | partial |');
    expect(markdown).toContain('| ext:unknown | 75 | 10 | 25 | 2 | 112 | 25.00% | unknown |');
    expect(markdown).toContain('| ext:bucket-only | 75 | 10 | 25 | 2 | 112 | 25.00% | partial ($1) |');
    expect(markdown).toContain('| ext:partial | unpriced (openai-responses) | 75 | 10 | 25 | 2 | 112 | 25.00% | partial |');
    expect(markdown).not.toContain('$0');
    const zh = await generateBoardSummary(board, { redact: identity, now });
    expect(zh.markdown).toContain('部分已知 ($3)');
    expect(zh.markdown).toContain('| ext:unknown | 75 | 10 | 25 | 2 | 112 | 25.00% | 未知 |');
  });

  it('redacts before compacting a UTF-8 report with emoji at the field boundary and preserves core sections', async () => {
    const snapshot = await board.readSnapshot();
    const confidential = ['😀', 'board-summary-test-marker'].join('');
    const fakeCredential = ['sk', 'NeverExposeThisFixture'].join('-');
    const prefix = 'a'.repeat(43);
    const subject = `${prefix}${confidential}😀\n| ${fakeCredential}`;
    const owner = 'ext:unregistered'.padEnd(90, 'a');
    const liveMembers = [{ member_id: owner, created_at: now().getTime(), reasoning_effort: 'high' }] as const;
    await updateBoardActivity(board, doc => {
      doc.members.push(member(owner, { created_at: now().toISOString(), model_alias: `model|${'中'.repeat(24)}` }));
    });
    const tasks: TaskBoardSnapshot['tasks'] = Array.from({ length: 256 }, (_, index) => ({
      id: `task-${index + 1}`, revision: 1, subject: index === 0 ? subject : '中😀'.repeat(95),
      status: 'pending', owner, blocked_by: [], ready: true, write_scopes: [],
      review_model: 'reviewer'.padEnd(100, 'b'), max_review_rounds: 2,
      artifact_paths: [`src/${'档😀'.repeat(60)}.ts`], updated_at: now().toISOString(),
    }));
    vi.spyOn(board, 'readSnapshot').mockResolvedValue({ ...snapshot, tasks });
    const redact = vi.fn((text: string) => text.replaceAll(confidential, '!'));
    const report = await generateBoardSummary(board, { locale: 'en', redact, now, liveMembers });
    expect(redact).toHaveBeenCalledWith(subject);
    expect(report).toMatchObject({ truncated: true });
    expect(report.byte_length).toBe(Buffer.byteLength(report.markdown, 'utf8'));
    expect(report.byte_length).toBeLessThanOrEqual(65_536);
    expect(report.markdown).toContain(`| task-1 | ${prefix}!… |`);
    expect(report.markdown).toContain(`| model&#124;${'中'.repeat(13)}… (effort: high) |`);
    expect(report.markdown).not.toMatch(/board-summary-test-marker|NeverExposeThisFixture|\p{Surrogate}|\uFFFD/u);
    expect(report.markdown).toContain('## Overview');
    expect(report.markdown).toContain('## Division & Acceptance');
    expect(report.markdown).toContain('| Task ID | Subject |');
    expect(report.markdown).toContain('| Board total |');
    expect(report.markdown).toContain('## Open Items\n\n- task-1: pending');
    expect(report.markdown).toContain('- task-256: pending');
    expect(report.markdown).not.toContain('| task-256 |');
    expect(report.markdown).toContain('Summary truncated (64 KiB limit).');
  });

  it('does not expose absolute paths, injected Markdown or credential-shaped text in short reports', async () => {
    const fakeCredential = ['sk', 'NeverExposeThisFixture'].join('-');
    const privatePath = join(board.workspaceRoot, 'private', 'test.txt');
    await board.createTask({ subject: `Review | <b>x</b>\n${privatePath} ${fakeCredential}`, description: 'ignored' });
    const { markdown } = await generateBoardSummary(board, { locale: 'en', redact: identity, now });
    expect(markdown).toContain('Review &#124; &#60;b&#62;x&#60;/b&#62;');
    expect(markdown).not.toContain(privatePath);
    expect(markdown).not.toContain(board.workspaceRoot);
    expect(markdown).not.toContain(fakeCredential);
  });
});

it('dispatches the model and view-bound app tools with strict arguments and read-only summary calls', async () => {
  const server = new Server({ name: 'test', version: '1' });
  vi.spyOn(server, 'getClientCapabilities').mockReturnValue({ extensions: { 'io.modelcontextprotocol/ui': {} } });
  const remember = vi.spyOn(recovery, 'rememberBoard').mockResolvedValue(undefined);
  const unarchive = vi.spyOn(recovery, 'unarchiveBoardIfArchived');
  const context = createToolContext(server, true);
  const signal = new AbortController().signal;
  const args = { workspace_root: workspace, board_id: board.boardId };
  const { dispatchTaskTool } = registerBoardTools(context);
  const { dispatchUiTool } = registerUiTools(context);
  try {
    await expect(dispatchTaskTool('team_board_summary', { ...args, format: 'pdf' }, signal)).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' });
    await expect(dispatchTaskTool('team_board_summary', { ...args, format: 'pr', locale: 'en' }, signal)).resolves.toMatchObject({
      board_id: board.boardId, format: 'pr', locale: 'en', markdown: expect.stringContaining('# PR Description'),
    });
    expect(context.currentRuntime).toBeUndefined();
    expect(await readdir(workspace)).toEqual([]);
    expect(remember).not.toHaveBeenCalled();
    expect(unarchive).not.toHaveBeenCalled();

    const opened = await dispatchUiTool('team_ui_open', args, signal);
    const view_token = opened._meta?.view_token;
    expect(typeof view_token).toBe('string');
    const journal = join(workspace, context.stateDir, board.boardId, 'journal.jsonl');
    const before = await readFile(journal);
    const filesBefore = await readdir(workspace, { recursive: true });
    const result = await dispatchUiTool('team_ui_board_summary', { view_token, format: 'handover', locale: 'zh-CN' }, signal);
    expect(result.structuredContent).toMatchObject({ board_id: board.boardId, locale: 'zh-CN', format: 'handover',
      markdown: expect.stringContaining('# 交付交接报告') });
    expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(result.structuredContent) }]);
    expect(context.currentRuntime).toBeUndefined();
    expect((await readdir(workspace, { recursive: true })).sort()).toEqual(filesBefore.sort());
    await claim('Cold external task', 'ext:worker');
    const withTask = await readFile(journal);
    await expect(dispatchTaskTool('team_board_summary', args, signal)).resolves.toMatchObject({
      markdown: expect.stringContaining('| Cold external task | in_progress | ext:worker |'),
    });
    expect(context.currentRuntime).toBeUndefined();
    expect((await readdir(workspace, { recursive: true })).sort()).toEqual(filesBefore);
    expect(await readFile(journal)).toEqual(withTask);
    await expect(lstat(join(workspace, context.stateDir, board.boardId, 'activity.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(dispatchUiTool('team_ui_board_summary', { view_token, board_id: 'other' }, signal)).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' });
    await expect(dispatchUiTool('team_ui_board_summary', { view_token: 'a'.repeat(43) }, signal)).rejects.toMatchObject({ code: 'TEAM_UI_VIEW_EXPIRED' });
  } finally {
    await context.closeBoards();
    await server.close();
  }
});
