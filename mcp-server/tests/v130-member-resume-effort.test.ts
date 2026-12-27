import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TURN_REASONING_EFFORTS } from '../src/external/config.js';
import {
  MEMBER_TURN_REASONING_EFFORTS, memberBudgetSummaryOf, memberCapability, promptUsageBudgetOf,
  reasoningEffortOf, replaceMemberRuntimeEvidence, type MemberCapabilitySource, type MemberRuntimeEvidence,
} from '../src/external/member-capabilities.js';
import { memberFileName } from '../src/external/runtime-run-file.js';
import { ExternalRuntime, type MemberSnapshot, type SwitchModelOptions } from '../src/external/runtime.js';
import { probeRuntimeBoardMembers, startRuntimeControlServer } from '../src/runtime-control.js';
import { TaskBoard } from '../src/task-board.js';
import type { ToolContext } from '../src/tools/context.js';
import { registerUiControls } from '../src/tools/ui-controls.js';
import { applyLiveMemberCapabilities } from '../src/tools/ui-tools.js';
import type { UiNode } from '../src/ui/contract.js';

const roots: string[] = [];
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  try {
    while (cleanup.length) await cleanup.pop()!();
  } finally {
    vi.unstubAllGlobals();
    while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), 'v130-member-'));
  roots.push(root);
  return root;
}

const fixtureView = "v".repeat(43);
const createdAt = 1_700_000_000_000;
const blocked: MemberCapabilitySource = {
  member_id: 'ext:worker', created_at: createdAt, status: 'blocked', block_reason: 'budget_limit_reached',
  reasoning_effort: 'minimal',
  budget: {
    exhausted: ['tokens', 'cost'], can_continue: true,
    tokens: { used: 15, limit: 10, exhausted: true }, cost: { used: 0.02, limit: 0.01, exhausted: true },
  },
};
const worker: UiNode = {
  id: blocked.member_id, kind: 'external', label: 'Worker', state: 'blocked', model_alias: 'worker',
  created_at: new Date(createdAt).toISOString(), avatar_key: 'worker', task_ids: [], logs: [],
};

const readerModule = '../ui/snapshot-reader.ts';
const memberModule = '../ui/member-view.ts';
const localeModule = '../ui/i18n/index.ts';

describe('v1.3 prompt-window and reasoning evidence', () => {
  it('keeps token and cost grants independent of turn-only and rejects unsupported blocker states', () => {
    expect(memberCapability(blocked)).toMatchObject({
      can_continue_budget: true, can_continue: false, can_continue_reason: 'budget_cost_requires_lead',
      reasoning_effort: 'minimal', budget_cost_reason: 'exhausted',
      prompt_tokens_used: 15, prompt_tokens_limit: 10, prompt_cost_used: 0.02, prompt_cost_limit: 0.01,
    });
    const tokens = memberCapability({ ...blocked, budget: { exhausted: ['tokens'] } });
    expect(tokens).toMatchObject({ can_continue_budget: true, can_continue: false, can_continue_reason: 'budget_tokens_requires_lead' });
    expect(memberCapability({ ...blocked, budget: { exhausted: ['turns'] } })).toMatchObject({ can_continue: true });
    for (const source of [
      { ...blocked, status: 'running' }, { ...blocked, status: 'killed' },
      { ...blocked, block_reason: 'compaction_failed' }, { ...blocked, block_reason: undefined },
      { ...blocked, budget: { exhausted: ['turns'] } }, { ...blocked, budget: null },
      { ...blocked, budget: { exhausted: ['tokens'], can_continue: false } },
      { ...blocked, budget: { exhausted: ['cost'], can_continue: false } },
    ]) expect(memberCapability(source)).not.toHaveProperty('can_continue_budget');
    expect(MEMBER_TURN_REASONING_EFFORTS).toEqual(TURN_REASONING_EFFORTS);
    expect(reasoningEffortOf('not an effort')).toBeUndefined();
  });

  it('keeps only safe numeric counters, drops stale fields, and never ships raw cost detail', async () => {
    expect(promptUsageBudgetOf({
      prompt_tokens_used: 2.5, prompt_tokens_limit: Number.MAX_SAFE_INTEGER + 1,
      prompt_cost_used: NaN, prompt_cost_limit: -1,
    })).toEqual({});
    expect(promptUsageBudgetOf({
      prompt_tokens_used: 0, prompt_tokens_limit: 1, prompt_cost_used: 0, prompt_cost_limit: 1e-7,
    })).toEqual({ prompt_tokens_used: 0, prompt_tokens_limit: 1, prompt_cost_used: 0, prompt_cost_limit: 1e-7 });
    const detail = 'internal pricing diagnostics';
    const unpriced = { ...blocked, budget: {
      exhausted: ['cost'], can_continue: false, cost: { exhausted: true, used: 0, limit: 0.01, detail },
    } };
    const unpricedCapability = memberCapability(unpriced);
    expect(unpricedCapability).toMatchObject({ budget_cost_reason: 'unmeasurable', prompt_cost_used: 0 });
    expect(unpricedCapability).not.toHaveProperty('can_continue_budget');
    expect(JSON.stringify([unpricedCapability, memberBudgetSummaryOf(unpriced.budget)])).not.toContain(detail);
    const evidence: MemberRuntimeEvidence = {};
    replaceMemberRuntimeEvidence(evidence, memberCapability(blocked));
    expect(evidence).toMatchObject({ can_continue_budget: true, reasoning_effort: 'minimal', prompt_cost_limit: 0.01 });
    replaceMemberRuntimeEvidence(evidence);
    expect(evidence).toEqual({});

    const { readSnapshot } = await import(readerModule) as { readSnapshot(value: unknown): { nodes: UiNode[] } | null };
    const node = { ...worker };
    expect(applyLiveMemberCapabilities(node, { ...blocked, created_at: createdAt + 1 })).toBe(false);
    expect(applyLiveMemberCapabilities(node, blocked)).toBe(true);
    expect(readSnapshot({ board_id: 'default', nodes: [node] })?.nodes[0]).toMatchObject({
      can_continue_budget: true, prompt_tokens_used: 15, prompt_tokens_limit: 10,
      prompt_cost_used: 0.02, prompt_cost_limit: 0.01, reasoning_effort: 'minimal',
    });
    const sanitized = readSnapshot({ board_id: 'default', nodes: [{ ...node, runtime_live: false,
      reasoning_effort: detail, prompt_tokens_used: -1, prompt_tokens_limit: 0, prompt_cost_used: Infinity, prompt_cost_limit: '1',
    }] })?.nodes[0];
    expect(sanitized).toBeDefined();
    for (const field of ['can_continue_budget', 'reasoning_effort', 'prompt_tokens_used', 'prompt_tokens_limit', 'prompt_cost_used', 'prompt_cost_limit']) {
      expect(sanitized).not.toHaveProperty(field);
    }
  });

  it('sanitizes the loopback probe and keeps the grant veto across the wire', async () => {
    const root = tempRoot();
    const home = tempRoot();
    const { budget, block_reason, ...fields } = blocked;
    const source = { ...fields, block_reason: block_reason ?? undefined };
    const ambiguous = { exhausted: ['cost'], can_continue: false, cost: { used: 0, limit: 1, exhausted: false } };
    const handle = await startRuntimeControlServer({
      version: '1.3.0', home, workspaceRoot: root, stateDir: '.agent-team', handler: async () => ({}),
      describe: () => ({ board_id: 'default', workspace_root: root, members: [
        { ...source, ...promptUsageBudgetOf({ budget }), budget: memberBudgetSummaryOf(budget!) },
        { ...source, member_id: 'ext:vetoed', prompt_cost_limit: -1, prompt_tokens_used: 2.5,
          budget: { ...memberBudgetSummaryOf(ambiguous), cost: { detail: 'do not ship this' } } },
      ] }),
    });
    cleanup.push(() => handle.close());
    const probe = await probeRuntimeBoardMembers({ home, workspaceRoot: root, boardId: 'default', stateDir: '.agent-team' });
    expect(probe.connected).toBe(true);
    const live = probe.members.find(member => member.member_id === worker.id)!;
    expect(live).toMatchObject({ reasoning_effort: 'minimal', prompt_tokens_used: 15, prompt_cost_limit: 0.01 });
    expect(memberCapability(live).can_continue_budget).toBe(true);
    const veto = probe.members.find(member => member.member_id === 'ext:vetoed')!;
    expect(veto.budget).toEqual({ exhausted: ['cost'], grant_blocked: true });
    expect(veto).not.toHaveProperty('prompt_cost_limit');
    expect(veto).not.toHaveProperty('prompt_tokens_used');
    expect(memberCapability(veto).can_continue_budget).toBeUndefined();
    expect(JSON.stringify(probe)).not.toContain('do not ship this');
  });
});

function runtimeFixture({ metered = true, hold = [] as number[] } = {}) {
  const root = tempRoot();
  const globalConfigPath = join(root, 'models.json');
  const envName = 'V130_FIXTURE_PROVIDER';
  const model = { protocol: 'openai-completions', baseUrl: 'https://api.example.test/v1', apiKeyEnv: envName, maxTurns: 10 };
  writeFileSync(globalConfigPath, JSON.stringify({ models: {
    worker: { ...model, modelId: 'fixture-a', reasoningEffort: 'minimal' },
    other: { ...model, modelId: 'fixture-b', reasoningEffort: 'medium' },
  } }));
  const board = new TaskBoard({ workspaceRoot: root });
  const calls: { model: string; effort?: string; finish(): void }[] = [];
  const streamFn: StreamFn = (model, _context, options) => {
    const stream = createAssistantMessageEventStream();
    const message: AssistantMessage = {
      role: 'assistant', api: model.api, provider: model.provider, model: model.id,
      content: [{ type: 'text', text: 'Synthetic fixture response.' }], stopReason: 'stop', timestamp: Date.now(),
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
        cost: { input: 0, output: metered ? 0.02 : 0, cacheRead: 0, cacheWrite: 0, total: metered ? 0.02 : 0 } },
    };
    const finish = () => stream.end(message);
    calls.push({ model: model.id, effort: options?.reasoning, finish });
    if (!hold.includes(calls.length)) finish();
    return stream;
  };
  const runtime = new ExternalRuntime({ policyText: 'You are a test fixture.', globalConfigPath, home: root, env: { [envName]: ['fixture', 'value'].join('-') }, streamFn });
  cleanup.push(async () => { await board.close(); }, async () => { await runtime.close(); });
  const controls = registerUiControls({ currentRuntime: Promise.resolve(runtime), assertActive: () => {}, boardFor: async () => board } as unknown as ToolContext, () => board);
  const action = (name: 'team_ui_member_action' | 'team_ui_member_switch_model', args: Record<string, unknown>) =>
    controls.dispatchUiControl(name, { view_token: fixtureView, member_id: worker.id, ...args }, new AbortController().signal);
  const status = () => runtime.status(board, worker.id) as Promise<MemberSnapshot>;
  const waitFor = async (state: MemberSnapshot['status']) => {
    await vi.waitFor(async () => expect((await status()).status).toBe(state), { timeout: 5_000 });
    return status();
  };
  const spawn = (extra: Partial<Parameters<ExternalRuntime['spawn']>[1]> = {}) => runtime.spawn(board, {
    name: 'worker', modelAlias: 'worker', rolePrompt: 'Act as a test fixture.', initialMessage: 'Begin.',
    workspaceMode: 'inherit', allowedTools: [], ...extra,
  });
  return { root, board, runtime, calls, status, waitFor, spawn, action };
}

describe('v1.3 runtime controls', () => {
  it('binds grant to the member generation and atomically extends both exhausted dimensions for the user', async () => {
    const f = runtimeFixture();
    await f.spawn({ maxTotalTokens: 10, maxCostUsd: 0.01 });
    const paused = await f.waitFor('blocked');
    expect(paused).toMatchObject({ prompt_tokens_used: 15, prompt_tokens_limit: 10, prompt_cost_used: 0.02, prompt_cost_limit: 0.01 });
    const grant = { action: 'continue', expected_created_at: paused.created_at, extra_turns: 2, extra_tokens: 50, extra_cost_usd: 0.1 };
    await expect(f.action('team_ui_member_action', { ...grant, expected_created_at: paused.created_at + 1 })).rejects.toMatchObject({ code: 'TEAM_CONFLICT' });
    await expect(f.action('team_ui_member_action', { ...grant, extra_cost_usd: undefined })).rejects.toMatchObject({ code: 'TEAM_CONFLICT' });
    await expect(f.runtime.continueMember(f.board, worker.id, { extraTurns: 2, source: 'leader' })).rejects.toMatchObject({ code: 'TEAM_CONFLICT' });
    expect(await f.status()).toEqual(paused);
    expect(f.calls).toHaveLength(1);
    await expect(f.action('team_ui_member_action', grant)).resolves.toMatchObject({ structuredContent: { member_id: worker.id } });
    const resumed = await f.waitFor('idle');
    expect(resumed).toMatchObject({ created_at: paused.created_at, prompt_tokens_used: 30, prompt_tokens_limit: 65, auto_continue_count: 0 });
    expect(resumed.prompt_cost_limit).toBeCloseTo(0.12);
    expect(resumed.prompt_cost_used).toBeCloseTo(0.04);
  });

  it('does not reopen an unmeasurable USD window for a user grant', async () => {
    const f = runtimeFixture({ metered: false });
    await f.spawn({ maxCostUsd: 0.01 });
    const paused = await f.waitFor('blocked');
    expect(memberCapability(paused)).toMatchObject({ budget_cost_reason: 'unmeasurable', can_continue: false });
    expect(memberCapability(paused).can_continue_budget).toBeUndefined();
    await expect(f.action('team_ui_member_action', { action: 'continue', expected_created_at: paused.created_at,
      extra_turns: 2, extra_cost_usd: 1,
    })).rejects.toMatchObject({ code: 'TEAM_CONFLICT' });
    expect(await f.status()).toEqual(paused);
    expect(f.calls).toHaveLength(1);
  });

  it('keeps explicit effort until a model change without effort, and omits effort from legacy switch results/events', async () => {
    const f = runtimeFixture({ hold: [2, 4] });
    await f.spawn();
    const ready = await f.waitFor('idle');
    expect(ready.reasoning_effort).toBe('minimal');
    const target = { model_alias: 'worker', expected_created_at: ready.created_at };
    await expect(f.action('team_ui_member_switch_model', { ...target, reasoning_effort: 'minimal' })).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' });
    await expect(f.runtime.switchModel(f.board, worker.id, 'worker', { reasoningEffort: 'minimal' } as unknown as SwitchModelOptions)).rejects.toMatchObject({ code: 'TEAM_INVALID_ARGUMENT' });
    await expect(f.action('team_ui_member_switch_model', { ...target, expected_created_at: ready.created_at + 1, reasoning_effort: 'high' })).rejects.toMatchObject({ code: 'TEAM_CONFLICT' });
    await expect(f.action('team_ui_member_switch_model', { ...target, reasoning_effort: 'high' })).resolves.toMatchObject({ structuredContent: {
      model_alias: 'worker', previous_model_alias: 'worker', previous_reasoning_effort: 'minimal', reasoning_effort: 'high', default_effort: 'minimal',
    } });
    expect(await f.status()).toMatchObject({ created_at: ready.created_at, reasoning_effort: 'high' });
    await f.runtime.message(f.board, { memberId: worker.id, message: 'Use an explicit override.', reasoningEffort: 'low' });
    await vi.waitFor(() => expect(f.calls).toHaveLength(2));
    await expect(f.runtime.switchModel(f.board, worker.id, 'worker', { reasoningEffort: 'max' })).rejects.toMatchObject({ code: 'TEAM_CONFLICT' });
    await f.runtime.message(f.board, { memberId: worker.id, message: 'Use the switched effort.', deliveryMode: 'steering' });
    f.calls[1]!.finish();
    await f.waitFor('idle');
    expect(f.calls.map(call => call.effort)).toEqual(['minimal', 'low', 'high']);

    await expect(f.runtime.switchModel(f.board, worker.id, 'other')).resolves.toStrictEqual({
      member_id: worker.id, previous_model_alias: 'worker', model_alias: 'other', protocol: 'openai-completions',
      status: 'idle', max_turns: 10, default_effort: 'medium',
    });
    expect(await f.status()).toMatchObject({ reasoning_effort: 'medium' });
    await f.runtime.message(f.board, { memberId: worker.id, message: 'Follow the new model default.' });
    await vi.waitFor(() => expect(f.calls).toHaveLength(4));
    expect(f.calls[3]).toMatchObject({ model: 'fixture-b', effort: 'medium' });
    await f.runtime.message(f.board, { memberId: worker.id, message: 'Use the new default for steering too.', deliveryMode: 'steering' });
    f.calls[3]!.finish();
    await f.waitFor('idle');
    expect(f.calls).toHaveLength(5);
    expect(f.calls[4]).toMatchObject({ model: 'fixture-b', effort: 'medium' });
    const path = join(f.root, '.agent-team', f.board.boardId, 'external', memberFileName(worker.id));
    await vi.waitFor(() => {
      const events = readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
        .filter(event => event.event === 'model_switched');
      expect(events).toHaveLength(2);
      expect(events[0]).toMatchObject({ previous_reasoning_effort: 'minimal', reasoning_effort: 'high' });
      expect(events[1]).not.toHaveProperty('previous_reasoning_effort');
      expect(events[1]).not.toHaveProperty('reasoning_effort');
    });
  });
});

// The root tsconfig has no DOM lib. The live browser modules are loaded dynamically.
class TestDocument {
  activeElement: TestElement | null = null;
  documentElement = this.createElement('html');
  body = this.createElement('body');
  constructor() { this.documentElement.append(this.body); }
  createElement(tag: string) { return new TestElement(this, tag); }
  createElementNS(_namespace: string, tag: string) { return this.createElement(tag); }
  createTextNode(text: string) { const node = this.createElement('#text'); node.textContent = text; return node; }
  querySelector(selector: string) { return this.documentElement.querySelector(selector); }
}

class TestElement extends EventTarget {
  tagName: string;
  children: TestElement[] = [];
  parentElement: TestElement | null = null;
  attributes = new Map<string, string>();
  dataset: Record<string, string> = {};
  className = '';
  id = '';
  name = '';
  value = '';
  disabled = false;
  hidden = false;
  scrollTop = 0;
  #text = '';
  style = { setProperty() {}, removeProperty() {} };
  constructor(readonly ownerDocument: TestDocument, tag: string) { super(); this.tagName = tag.toUpperCase(); }
  get textContent(): string { return this.#text + this.children.map(child => child.textContent).join(''); }
  set textContent(value: string) { this.replaceChildren(); this.#text = value; }
  get valueAsNumber() { return this.value === '' ? NaN : Number(this.value); }
  get childElementCount() { return this.children.length; }
  get firstElementChild(): TestElement | null { return this.children[0] ?? null; }
  get isConnected() { return this.ownerDocument.documentElement.contains(this); }
  classList = {
    contains: (name: string) => this.className.split(/\s+/u).includes(name),
    toggle: (name: string, active = !this.classList.contains(name)) => {
      this.className = this.className.split(/\s+/u).filter(part => part && part !== name).concat(active ? [name] : []).join(' ');
    },
    add: (...names: string[]) => names.forEach(name => this.classList.toggle(name, true)),
    remove: (name: string) => this.classList.toggle(name, false),
  };
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  removeAttribute(name: string) { this.attributes.delete(name); }
  toggleAttribute(name: string, active = !this.attributes.has(name)) {
    if (active) this.setAttribute(name, ""); else this.removeAttribute(name);
    return active;
  }
  contains(node: unknown): boolean { return this === node || this.children.some(child => child.contains(node)); }
  matches(selector: string): boolean {
    if (selector.includes(',')) return selector.split(',').some(part => this.matches(part.trim()));
    if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    const action = /^\[data-member-action="([^"]+)"\]$/u.exec(selector);
    if (action) return this.dataset.memberAction === action[1];
    if (selector === '[data-member-action]') return this.dataset.memberAction !== undefined;
    if (selector.startsWith('[')) return this.attributes.has(selector.slice(1, -1));
    return this.tagName === selector.toUpperCase();
  }
  closest(selector: string): TestElement | null { return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null; }
  querySelectorAll(selector: string): TestElement[] {
    return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
  insertBefore(child: TestElement, before: TestElement | null) {
    if (before && !this.children.includes(before)) throw new Error('invalid insertion anchor');
    child.remove();
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, child);
    child.parentElement = this;
  }
  append(...nodes: (string | TestElement)[]) {
    for (const node of nodes) this.insertBefore(typeof node === 'string' ? this.ownerDocument.createTextNode(node) : node, null);
  }
  replaceChildren(...nodes: TestElement[]) { this.#text = ''; for (const child of [...this.children]) child.remove(); this.append(...nodes); }
  remove() {
    const parent = this.parentElement;
    if (!parent) return;
    parent.children.splice(parent.children.indexOf(this), 1);
    this.parentElement = null;
    if (this.contains(this.ownerDocument.activeElement)) this.ownerDocument.activeElement = null;
  }
  focus() { this.ownerDocument.activeElement = this; }
  click() { if (!this.disabled) this.dispatchEvent(new Event('click', { cancelable: true })); }
  input(value: string) { this.value = value; this.dispatchEvent(new Event('input')); }
  change(value: string) { this.value = value; this.dispatchEvent(new Event('change')); }
  submit() { this.dispatchEvent(new Event('submit', { cancelable: true })); }
}

interface Reply { isError?: boolean; structuredContent?: Record<string, unknown> }
async function mountMember(initialNode: UiNode, reply: (name: string) => Reply | Promise<Reply> = () => ({})) {
  const document = new TestDocument();
  vi.stubGlobal('document', document);
  vi.stubGlobal('window', Object.assign(new EventTarget(), { setTimeout, clearTimeout }));
  vi.stubGlobal('HTMLElement', TestElement);
  vi.stubGlobal('HTMLButtonElement', TestElement);
  vi.stubGlobal('Element', TestElement);
  vi.stubGlobal('Node', TestElement);
  const { setLocale } = await import(localeModule) as { setLocale(locale: string): void };
  setLocale('en');
  cleanup.push(() => { setLocale('zh-CN'); });
  const { createMemberView } = await import(memberModule) as {
    createMemberView(context: object, actions: object): { renderMemberView(force?: boolean): void; closeMember(): void };
  };
  const all = new Map<string, TestElement>();
  const get = (key: string) => {
    if (!all.has(key)) {
      const element = document.createElement('div');
      document.body.append(element);
      all.set(key, element);
    }
    return all.get(key)!;
  };
  get('viewMember').append(get('memberMini'), get('memberBack'), get('memberBody'), get('memberActions'));
  const elements = new Proxy({}, { get: (_target, key: string) => key === 'memberTabs' ? [] : get(key) });
  const state = {
    surface: 'member', selectedNodeId: initialNode.id, selectedTaskId: null, boardId: 'default', ['token']: fixtureView,
    readingExpanded: false, destroyed: false, sessionGeneration: 1, statusKind: 'none', memberTab: 'overview',
    sending: false, sidecarBridge: null, standaloneMember: null, showManualWorktreeMerge: false,
    killArmedNodeId: null, availableModelAliases: [{ alias: 'worker' }, { alias: 'other' }],
    snapshot: { runtime_connected: true, tasks: [], nodes: [initialNode] },
  };
  const callServerTool = vi.fn(async (name: string, _args: Record<string, unknown>) => reply(name));
  const runPoll = vi.fn(async () => {});
  const view = createMemberView({ elements, state, app: {}, avatarFor: () => undefined,
    findNode: (id: string) => state.snapshot.nodes.find(node => id === node.id), findTask: () => undefined,
    callServerTool, showToast: vi.fn(),
  }, { runPoll });
  cleanup.push(() => view.closeMember());
  view.renderMemberView();
  const update = (node: UiNode) => { state.snapshot.nodes = [node]; view.renderMemberView(); };
  const toolbar = get('memberActions');
  const requests = (name: string) => callServerTool.mock.calls.filter(([tool]) => tool === name).map(([, args]) => args);
  return { document, view, state, update, toolbar, requests, runPoll };
}

describe('v1.3 member detail affordances', () => {
  it('preserves focused amounts across polls, rejects invalid values, deduplicates submission and shows an inline conflict', async () => {
    const node = { ...worker };
    applyLiveMemberCapabilities(node, blocked);
    let complete!: (reply: Reply) => void;
    const f = await mountMember(node, name => name === 'team_ui_member_action'
      ? new Promise<Reply>(resolve => { complete = resolve; }) : {});
    const form = f.toolbar.querySelector('.member-budget-grant')!;
    expect(form.textContent).toContain('15 / 10 tokens');
    expect(form.textContent).toContain('0.02 / 0.01 USD');
    expect(form.textContent).toContain('Grant Budget & Continue');
    expect(f.toolbar.querySelector('[data-member-action="continue"]')).toBeNull();
    const [turns, tokens, cost] = form.querySelectorAll('input');
    expect([turns!.name, tokens!.name, cost!.name]).toEqual(['extra_turns', 'extra_tokens', 'extra_cost_usd']);
    turns!.input('2'); tokens!.input('2.5'); cost!.input('0.25');
    form.submit();
    expect(f.requests('team_ui_member_action')).toHaveLength(0);
    expect(form.querySelector('.member-budget-error')?.textContent).toContain('whole number');
    tokens!.input('50');
    tokens!.focus();
    f.update({ ...node, prompt_tokens_used: 16 });
    expect(f.document.activeElement).toBe(tokens);
    expect(tokens!.value).toBe('50');
    expect(form.textContent).toContain('16 / 10 tokens');
    form.submit(); form.submit();
    expect(form.querySelector('button')?.disabled).toBe(true);
    expect(f.requests('team_ui_member_action')).toEqual([{
      view_token: fixtureView, member_id: node.id, expected_created_at: createdAt, action: 'continue',
      extra_turns: 2, extra_tokens: 50, extra_cost_usd: 0.25,
    }]);
    complete({ isError: true, structuredContent: { error: { code: 'TEAM_CONFLICT', message: 'Stale budget window.' } } });
    await vi.waitFor(() => expect(form.querySelector('.member-budget-error')?.textContent).toBe('Stale budget window.'));
    expect([turns!.value, tokens!.value, cost!.value]).toEqual(['2', '50', '0.25']);
    expect(form.querySelector('button')?.disabled).toBe(false);
    form.submit();
    complete({});
    await vi.waitFor(() => expect(f.runPoll).toHaveBeenCalledTimes(1));
    f.view.renderMemberView();
    expect(f.toolbar.querySelector('.member-budget-grant')).toBeNull();
    f.update({ ...node, budget_exhausted: ['tokens'], prompt_tokens_limit: 65 });
    expect(f.toolbar.querySelector('.member-budget-grant')?.querySelectorAll('input').map(input => input.name)).toEqual(['extra_turns', 'extra_tokens']);
  });

  it('never grants an unmeasurable cost window and binds drafts to the member and board generation', async () => {
    const node = { ...worker };
    applyLiveMemberCapabilities(node, { ...blocked, budget: { exhausted: ['cost'], can_continue: true } });
    const f = await mountMember(node);
    const old = f.toolbar.querySelector('.member-budget-grant')!;
    const cost = old.querySelectorAll('input')[1]!;
    expect(cost.name).toBe('extra_cost_usd');
    cost.input('0.03');
    f.update({ ...node, budget_cost_reason: 'unmeasurable' });
    expect(f.toolbar.querySelector('.member-budget-grant')).toBeNull();
    old.submit();
    expect(f.requests('team_ui_member_action')).toHaveLength(0);
    f.update({ ...node, created_at: new Date(createdAt + 1).toISOString() });
    expect(f.toolbar.querySelector('.member-budget-grant')?.querySelectorAll('input')[1]?.value).toBe('');
    f.toolbar.querySelector('.member-budget-grant')?.querySelectorAll('input')[1]?.input('0.04');
    f.state.sessionGeneration++;
    f.view.renderMemberView();
    expect(f.toolbar.querySelector('.member-budget-grant')?.querySelectorAll('input')[1]?.value).toBe('');
  });

  it('echoes read-only minimal, disables unchanged Apply, and sends only a selected change', async () => {
    const node = { ...worker, can_switch_model: true, reasoning_effort: 'minimal' as const };
    const f = await mountMember(node);
    const request = () => f.requests('team_ui_member_switch_model');
    const effort = f.toolbar.querySelector('.member-effort-select')!;
    const alias = f.toolbar.querySelector('.member-model-select')!;
    const apply = f.toolbar.querySelector('[data-member-action="switch-model"]')!;
    expect(effort.value).toBe('minimal');
    expect(effort.querySelectorAll('option').filter(option => !option.disabled).map(option => option.value)).toEqual(['', ...TURN_REASONING_EFFORTS]);
    expect(apply.disabled).toBe(true);
    alias.change('other');
    apply.click();
    await vi.waitFor(() => expect(f.state.sending).toBe(false));
    expect(request()).toEqual([{ view_token: fixtureView, member_id: node.id, expected_created_at: createdAt, model_alias: 'other' }]);
    alias.change('worker');
    effort.change('xhigh');
    expect(apply.disabled).toBe(false);
    apply.click();
    await vi.waitFor(() => expect(f.state.sending).toBe(false));
    expect(request()[1]).toEqual({ view_token: fixtureView, member_id: node.id, expected_created_at: createdAt, model_alias: 'worker', reasoning_effort: 'xhigh' });
  });
});
