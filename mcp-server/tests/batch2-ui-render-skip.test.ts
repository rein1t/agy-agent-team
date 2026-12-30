import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UI_REFRESH_MS, type AvatarAsset, type UiEdge, type UiNode, type UiSnapshot, type UiTask } from "../src/ui/contract.js";
import { setLocale, t } from "../ui/i18n/index.js";
import { SnapshotPolling, type SnapshotPollReply } from "../ui/snapshot-poll.js";

// Load the real browser implementations at runtime without pulling DOM types
// into the server TypeScript project. These are only the test harness surfaces.
interface TestView<State> {
  render(state: State): void;
  dispose(): void;
}
interface TaskBoardState {
  tasks: readonly UiTask[];
  nodes: readonly UiNode[];
  focusedMemberId: string | null;
  focusedTaskId: string | null;
  taskCount?: number;
  avatarRevision?: number;
}
interface TopologyState {
  nodes: readonly UiNode[];
  tasks: readonly UiTask[];
  edges: readonly UiEdge[];
  ownerNodeId: string | null;
  selectedNodeId: string | null;
  compact: boolean;
  avatarRevision?: number;
}
const boardViewModule = "../ui/board-view.ts";
const topologyModule = "../ui/topology.ts";
const snapshotReaderModule = "../ui/snapshot-reader.ts";
const { createTaskBoardView } = await import(boardViewModule) as {
  createTaskBoardView(options: object): TestView<TaskBoardState> & { refreshLocale(): void; resize(): void };
};
const { createTopology } = await import(topologyModule) as {
  createTopology(options: object): TestView<TopologyState>;
};
const { readSnapshot } = await import(snapshotReaderModule) as {
  readSnapshot(value: unknown): UiSnapshot | null;
};

// Instrument the real views: count writes even when a browser could elide them,
// and count geometry reads separately rather than benchmarking wall-clock time.
function mountDom() {
  const writes: Array<[string, string]> = [];
  const rect = vi.fn(() => ({ x: 0, y: 0, top: 0, bottom: 24, left: 0, right: 100, width: 100, height: 24 }));
  const offsets = vi.fn();
  const animate = vi.fn(() => ({ cancel() {} }));
  const frames = new Map<number, () => void>();
  let nextFrame = 0;
  let kanban = false;
  let onResize: (() => void) | undefined;
  class Element extends EventTarget {
    readonly ownerDocument = doc;
    id = "";
    className = "";
    readonly children: Element[] = [];
    parentElement: Element | null = null;
    scrollTop = 0;
    private attrs = new Map<string, string>();
    private text = "";
    private isHidden = false;
    private tooltip = "";
    get textContent() { return this.text; }
    set textContent(value: string) { this.record("text"); this.text = value; }
    get hidden() { return this.isHidden; }
    set hidden(value: boolean) { this.record("hidden"); this.isHidden = value; }
    get title() { return this.tooltip; }
    set title(value: string) { this.record("title"); this.tooltip = value; }
    readonly dataset = new Proxy({} as Record<string, string>, {
      set: (data, name, value) => { this.record(String(name)); return Reflect.set(data, name, value); },
      deleteProperty: (data, name) => { this.record(String(name)); return Reflect.deleteProperty(data, name); },
    });
    readonly style = {
      setProperty: (name: string, value: string) => { this.record(name); this.attrs.set(name, value); },
      getPropertyValue: (name: string) => this.attrs.get(name) ?? "",
    };
    readonly classList = {
      contains: (name: string) => this.className.split(/\s+/u).includes(name),
      add: (name: string) => this.classList.toggle(name, true),
      toggle: (name: string, enabled: boolean) => {
        this.record("class");
        const classes = new Set(this.className.split(/\s+/u).filter(Boolean));
        if (enabled) classes.add(name); else classes.delete(name);
        this.className = [...classes].join(" ");
      },
    };
    private record(kind: string) { writes.push([this.className.split(" ")[0] ?? "", kind]); }
    get firstElementChild(): Element | null { return this.children[0] ?? null; }
    get nextElementSibling(): Element | null { return this.parentElement?.children[this.parentElement.children.indexOf(this) + 1] ?? null; }
    get isConnected() { return doc.documentElement.contains(this); }
    get offsetWidth() { offsets(); return 100; }
    get offsetHeight() { offsets(); return 24; }
    get offsetLeft() { offsets(); return (this.parentElement?.children.indexOf(this) ?? 0) * 100; }
    get offsetTop() { offsets(); return 0; }
    setAttribute(name: string, value: string) { this.record(name); this.attrs.set(name, value); }
    getAttribute(name: string) { return this.attrs.get(name) ?? null; }
    toggleAttribute(name: string, enabled: boolean) {
      if (enabled) this.setAttribute(name, ""); else this.attrs.delete(name);
    }
    contains(target: unknown): boolean { return this === target || this.children.some(child => child.contains(target)); }
    matches(selector: string) {
      if (selector === "[hidden]") return this.hidden;
      if (selector === "[data-compact=true]") return this.dataset.compact === "true";
      if (selector === ".kanban-col[data-col-key]") return this.classList.contains("kanban-col") && !!this.dataset.colKey;
      return selector.startsWith(".") && this.classList.contains(selector.slice(1));
    }
    closest(selector: string): Element | null { return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null; }
    querySelectorAll(selector: string): Element[] {
      return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
    }
    querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
    append(...children: (Element | string)[]) {
      for (const child of children) if (child instanceof Element) this.insertBefore(child, null);
    }
    prepend(child: Element) { this.insertBefore(child, this.firstElementChild); }
    replaceChildren(...children: (Element | string)[]) {
      for (const child of [...this.children]) child.remove();
      this.append(...children);
    }
    insertBefore(child: Element, before: Element | null) {
      this.record("insertBefore");
      child.remove();
      this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, child);
      child.parentElement = this;
    }
    remove() {
      const parent = this.parentElement;
      if (!parent) return;
      this.record("remove");
      if (this.contains(doc.activeElement)) doc.activeElement = null;
      parent.children.splice(parent.children.indexOf(this), 1);
      this.parentElement = null;
    }
    focus() { doc.activeElement = this; }
    click() { this.dispatchEvent(new Event("click")); }
    scrollIntoView() {}
    getBoundingClientRect = rect;
    animate = animate;
  }
  const doc = Object.assign(new EventTarget(), {
    documentElement: undefined as unknown as Element, activeElement: null as Element | null, hidden: false,
    createElement: () => new Element(), createElementNS: () => new Element(),
  });
  doc.documentElement = new Element();
  const raf = vi.fn((draw: () => void) => { frames.set(++nextFrame, draw); return nextFrame; });
  vi.stubGlobal("document", doc);
  vi.stubGlobal("HTMLElement", Element);
  vi.stubGlobal("HTMLButtonElement", Element);
  vi.stubGlobal("Node", Element);
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { onResize = callback; }
    observe() {} unobserve() {} disconnect() {}
  });
  vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => (kanban ? "1" : "0") }));
  vi.stubGlobal("window", {
    addEventListener() {}, removeEventListener() {},
    matchMedia: () => Object.assign(new EventTarget(), { matches: false }),
    setTimeout, clearTimeout, requestAnimationFrame: raf, cancelAnimationFrame: (id: number) => frames.delete(id),
  });
  return { doc, writes, rect, offsets, raf, animate, setKanban: () => { kanban = true; }, resize: () => onResize?.(),
    make: () => new Element(),
    flush: () => { for (const [id, draw] of [...frames]) { frames.delete(id); draw(); } },
    reset: () => { writes.length = 0; rect.mockClear(); offsets.mockClear(); raf.mockClear(); animate.mockClear(); },
  };
}

const at = "2026-04-02T00:00:00.000Z";
const lead: UiNode = { id: "lead", kind: "lead", label: "Lead", state: "idle", avatar_key: "lead", task_ids: [], logs: [] };
const worker: UiNode = { id: "ext:worker", kind: "external", label: "Worker", state: "coding", avatar_key: "worker", task_ids: ["task-1"], logs: [], updated_at: at };
const task: UiTask = { id: "task-1", subject: "Original", status: "in_progress", revision: 1, owner: worker.id,
  ready: true, blocked_by: [], write_scopes: [], has_overlap: false };
const sprite = (): AvatarAsset => ({ label: "Worker", accent: "#fa1", mode: "single", src: "", size: 48, displayMode: "sprite" });

function mountBoard() {
  const dom = mountDom();
  const board = dom.make(), filters = dom.make(), layoutToggle = dom.make();
  const focusRow = dom.make(), focusLabel = dom.make(), clearFocus = dom.make();
  dom.doc.documentElement.append(board, filters, layoutToggle, focusRow, focusLabel, clearFocus);
  let asset: AvatarAsset | undefined;
  const onTask = vi.fn();
  const options = { board, filters, layoutToggle, focusRow, focusLabel, clearFocus, onTask,
    onMember: vi.fn(), onClearFocus: vi.fn(), avatarFor: () => asset };
  const view = createTaskBoardView(options);
  return { ...dom, board, filters, layoutToggle, onTask, view, setAsset: (next: AvatarAsset) => { asset = next; } };
}

function mountTopology() {
  const dom = mountDom();
  const shell = dom.make(), canvas = dom.make(), leadTier = dom.make(), teammateTier = dom.make();
  const empty = dom.make(), edges = dom.make(), flow = dom.make();
  dom.doc.documentElement.append(shell);
  shell.append(canvas);
  canvas.append(leadTier, teammateTier, edges, empty, flow);
  const onSelect = vi.fn();
  let asset: AvatarAsset | undefined;
  const options = { shell, canvas, leadTier, teammateTier, empty, edges, flow, onSelect,
    avatarFor: (node: UiNode) => node.id === worker.id ? asset : undefined };
  const view = createTopology(options);
  return { ...dom, edges, flow, teammateTier, onSelect, view, setAsset: (next: AvatarAsset) => { asset = next; } };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setLocale("zh-CN");
});

describe("snapshot rendering invalidation", () => {
  it("keeps cloned board polls write-free and click handlers bound to the newest DTO", () => {
    const f = mountBoard();
    const state = { tasks: [task], nodes: [worker], focusedMemberId: null, focusedTaskId: null };
    f.view.render(state);
    const button = f.board.querySelector(".task-main")!;
    button.focus();
    f.reset();
    for (let i = 0; i < 25; ++i) f.view.render(structuredClone(state));
    const next = structuredClone(state);
    next.tasks[0]!.output = "New nonvisual output";
    next.nodes[0]!.updated_at = "2026-04-02T00:01:00.000Z";
    f.view.render(next);
    expect(f.writes).toEqual([]);
    expect(f.rect).not.toHaveBeenCalled();
    expect(f.offsets).not.toHaveBeenCalled();
    expect(f.doc.activeElement).toBe(button);
    button.click();
    expect(f.onTask.mock.calls[0]?.[0]).toBe(next.tasks[0]);
    f.resize(); // The observer still remeasures the pill, without a repaint.
    expect(f.offsets).toHaveBeenCalled();
    expect(f.writes).toEqual([]);
    f.view.dispose();
  });

  it("invalidates board for visible data, count, focus, locale, compact, assets, filter and layout", () => {
    const f = mountBoard();
    f.setKanban();
    f.resize();
    const state = { tasks: [task], nodes: [worker], focusedMemberId: null, focusedTaskId: null };
    f.view.render(state);
    const row = f.board.querySelector(".task-card")!;
    const subject = row.querySelector(".task-subject")!;
    const avatar = row.querySelector(".task-owner-avatar")!;
    const filters = f.filters.querySelectorAll(".board-filter");
    const focused = { ...state, tasks: [{ ...task, subject: "Edited" }], focusedMemberId: worker.id,
      focusedTaskId: task.id, taskCount: 10 };
    f.view.render(focused);
    expect(subject.textContent).toBe("Edited");
    expect(row.classList.contains("is-member-focus")).toBe(true);
    expect(row.classList.contains("is-focus")).toBe(true);
    expect(f.board.children.find(el => el.id === "board-truncated")?.hidden).toBe(false);

    const prevLabel = filters[0]!.querySelector(".board-filter-label")?.textContent;
    const prevAvatarLabel = avatar.querySelector(".state-badge")?.getAttribute("aria-label");
    setLocale("en");
    f.view.render(focused);
    expect(filters[0]!.querySelector(".board-filter-label")?.textContent).not.toBe(prevLabel);
    expect(avatar.querySelector(".state-badge")?.getAttribute("aria-label")).not.toBe(prevAvatarLabel);
    f.doc.documentElement.dataset.compact = "true";
    f.view.render(focused);
    expect(filters[0]!.title).toBe(t("board.filter.all"));

    const asset = sprite();
    f.setAsset(asset);
    f.view.render(focused);
    expect(avatar.dataset.display).toBe("sprite");
    asset.displayMode = "portrait";
    f.view.render({ ...focused, avatarRevision: 1 });
    expect(avatar.dataset.display).toBe("portrait");

    const pending = filters.find(el => el.dataset.filter === "pending")!;
    row.querySelector(".task-main")!.focus();
    f.reset();
    pending.click();
    expect(f.board.querySelector(".task-card")).toBeNull();
    expect(f.doc.activeElement).toBe(pending);
    expect(f.animate).toHaveBeenCalled();
    filters[0]!.click();
    expect(f.board.querySelector(".task-card")).toBe(row);
    f.layoutToggle.click();
    expect(f.board.dataset.layout).toBe("list");
    f.reset();
    f.view.refreshLocale();
    expect(f.writes).toContainEqual(["task-main", "aria-label"]);
    f.reset();
    f.view.resize();
    expect(f.writes).toContainEqual(["task-main", "aria-label"]);
    f.view.dispose();
  });

  it("does no writes or layout reads for unchanged topology polls and ticks only portrait elapsed text", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(at));
    const f = mountTopology();
    const state = { nodes: [lead, worker], tasks: [task], edges: [], ownerNodeId: null, selectedNodeId: null, compact: false };
    f.view.render(state);
    f.flush();
    expect(f.rect).toHaveBeenCalled();
    const card = f.teammateTier.querySelector(".node")!;
    const elapsed = card.querySelector(".node-elapsed")!;
    expect(elapsed.textContent).toBe("0m 00s");
    f.reset();
    for (let i = 0; i < 25; ++i) f.view.render(structuredClone(state));
    f.flush();
    expect(f.writes).toEqual([]);
    expect(f.raf).not.toHaveBeenCalled();
    expect(f.rect).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1_000); // No snapshot is needed for a visible clock tick.
    f.flush();
    expect(elapsed.textContent).toBe("0m 01s");
    expect(f.writes).toEqual([["node-elapsed", "text"]]);
    expect(f.rect).not.toHaveBeenCalled();

    f.doc.hidden = true;
    f.doc.dispatchEvent(new Event("visibilitychange"));
    f.reset();
    vi.advanceTimersByTime(2_000);
    expect(f.writes).toEqual([]);
    f.doc.hidden = false;
    f.doc.dispatchEvent(new Event("visibilitychange"));
    expect(elapsed.textContent).toBe("0m 03s");
    expect(f.raf).not.toHaveBeenCalled();

    f.setAsset(sprite());
    f.view.render(state);
    f.flush();
    expect(card.dataset.display).toBe("sprite");
    expect(elapsed.textContent).toBe("");
    f.reset();
    vi.advanceTimersByTime(1_000);
    f.view.render(state);
    expect(f.writes).toEqual([]);
    expect(f.raf).not.toHaveBeenCalled();
    f.view.dispose();
  });

  it("redraws topology for node/edge/selection/focus/locale/avatar/compact changes, resize and queued packets", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(at));
    const f = mountTopology();
    type State = Parameters<typeof f.view.render>[0];
    let state: State = { nodes: [lead, worker], tasks: [task], edges: [], ownerNodeId: null, selectedNodeId: null, compact: false };
    const render = (change: Partial<State> = {}, measures = true) => {
      f.reset();
      state = { ...state, ...change };
      f.view.render(state);
      expect(f.raf).toHaveBeenCalledOnce();
      f.flush();
      if (measures) expect(f.rect).toHaveBeenCalled();
    };
    render();
    const card = f.teammateTier.querySelector(".node")!;
    card.focus();
    render({ selectedNodeId: worker.id });
    expect(card.getAttribute("aria-pressed")).toBe("true");
    expect(f.doc.activeElement).toBe(card);
    card.click();
    expect(f.onSelect).toHaveBeenCalledWith(worker.id);
    render({ ownerNodeId: worker.id });
    expect(card.classList.contains("is-owner-focus")).toBe(true);
    render({ tasks: [{ ...task, subject: "Edited topology subject" }] });
    expect(card.querySelector(".node-task")?.textContent).toContain("Edited topology subject");
    const oldDescription = card.getAttribute("aria-label");
    setLocale("en");
    render();
    expect(card.getAttribute("aria-label")).not.toBe(oldDescription);
    const asset = sprite();
    f.setAsset(asset);
    render();
    asset.displayMode = "portrait";
    render({ avatarRevision: 1 });
    expect(card.dataset.display).toBe("portrait");

    render({ ownerNodeId: null });
    const message = { id: "msg", kind: "message" as const, from: lead.id, to: worker.id, at };
    render({ edges: [message] });
    const packet = f.flow.querySelector(".edge-packet")!;
    expect(packet.dataset.edgeId).toBe("msg");
    const path = f.edges.children.find(el => el.dataset.edgeId === "msg")!;
    expect(path.getAttribute("class")).toContain("is-recent");
    expect(path.getAttribute("d")).toBeTruthy();
    const priorGeometry = path.getAttribute("d");
    const measure = f.rect.getMockImplementation()!;
    f.rect.mockImplementation(() => ({ ...measure(), width: 128, right: 128 }));
    f.reset();
    f.resize();
    f.flush();
    expect(path.getAttribute("d")).not.toBe(priorGeometry);
    expect(packet.style.getPropertyValue("--packet-path")).toBe(`path("${path.getAttribute("d")}")`);
    vi.advanceTimersByTime(5_001);
    render();
    expect(path.getAttribute("class")).not.toContain("is-recent");
    expect(f.flow.children).toHaveLength(0);

    const assigned = { ...task, id: "task-2", status: "pending" as const };
    render({ tasks: [...state.tasks, assigned] }); // Same displayed task; only the assignment packet needs a frame.
    expect(f.flow.querySelector(".edge-packet")?.dataset.edgeId).toBe(`team:${lead.id}:${worker.id}`);
    render({ compact: true }, false);
    expect(card.querySelector(".node-elapsed")?.textContent).toBe("");
    expect(f.edges.children).toHaveLength(0);
    expect(f.flow.children).toHaveLength(0);
    render({ compact: false });
    f.reset();
    f.resize();
    f.flush();
    expect(f.rect).toHaveBeenCalled();
    expect(f.writes).toEqual([]);
    const second = { ...worker, id: "ext:second", label: "Second", created_at: at, task_ids: [] };
    render({ nodes: [lead, worker, second] });
    expect(f.teammateTier.firstElementChild?.dataset.nodeId).toBe(second.id);
    card.focus();
    render({ nodes: [lead, { ...worker, created_at: "2026-04-01T00:00:00.000Z" }, second] });
    expect(f.teammateTier.firstElementChild).toBe(card);
    expect(f.doc.activeElement).toBe(card);
    render({ nodes: [lead], edges: [] }, false);
    expect(f.teammateTier.querySelector(".node")).toBeNull();
    expect(f.edges.children).toHaveLength(0);
    f.view.dispose();
  });
});

// main.ts boots immediately in a browser. Execute the actual selected declarations
// (including timers), like the existing coordinator tests, without mounting unrelated panes.
const mainSource = ts.createSourceFile("main.ts", readFileSync(new URL("../ui/main.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
function loadMain<A>(names: string[], exports: string[], context: object): A {
  const chunks = mainSource.statements.filter(statement => {
    if (ts.isFunctionDeclaration(statement)) return names.includes(statement.name?.text ?? "");
    return ts.isVariableStatement(statement) && statement.declarationList.declarations.some(decl => names.includes(decl.name.getText(mainSource)));
  }).map(statement => statement.getText(mainSource));
  const source = transformSync(chunks.join("\n"), { loader: "ts" }).code;
  return runInNewContext(source + `\n({${exports.join(",")}})`, context) as A;
}

function liveSync() {
  const state = { token: "view", workspaceRoot: "/project", boardId: "test-board", snapshot: null as object | null, statusKind: "none" };
  const doc = Object.assign(new EventTarget(), { hidden: false });
  const fetchSnapshot = vi.fn<(_token: string, _signal: AbortSignal, _since?: string) => Promise<SnapshotPollReply>>(async () => ({}));
  const exports = ["startLiveSync", "stopLiveSync", "runPoll", "activatePolling"];
  const applySnapshot = vi.fn((snapshot: object) => { state.snapshot = snapshot; });
  const api = loadMain<{ startLiveSync(): void; stopLiveSync(): void; runPoll(): Promise<void>; activatePolling(): void }>([
    ...exports, "clearPollTimer", "startPolling", "stopPolling", "schedulePoll", "pollDelay",
    "TOKEN_EXPIRED_MESSAGE", "snapshotPolling", "pollToken", "pollDueAt",
    "pollTimer", "pollStopped", "pollInFlight", "pollAbort", "pollGeneration",
  ], exports, { state, document: doc, window: { setTimeout, clearTimeout }, Date, AbortController, UI_REFRESH_MS, SnapshotPolling,
    fetchSnapshot, applySnapshot, showSyncError: vi.fn(), showToast: vi.fn(), t, renderDrawer: vi.fn() });
  return { api, state, doc, fetchSnapshot, applySnapshot };
}

it("removes every boot-owned document listener on host teardown", async () => {
  const documentElement = { dataset: { navigation: "" } };
  const doc = Object.assign(new EventTarget(), { documentElement, hidden: true });
  const registrations = vi.spyOn(doc, "addEventListener");
  const noop = () => {};
  const app = { connect: async () => {}, getHostContext: noop, onteardown: async (): Promise<object> => ({}) };
  const context = {
    app, state: { token: "view-a", surface: "member", destroyed: false }, document: doc, AbortController,
    Node: class {}, ResizeObserver: class { observe() {} disconnect() {} }, HostPostMessageTransport: class {}, window: {}, performance,
    MANUAL_WORKTREE_EVENT: "manual-worktree",
    elements: { viewMember: { classList: { add: noop } }, memberShell: { append: noop }, viewModeButtons: [], topologyCompactBtn: new EventTarget() },
    bindSplitter: () => noop, renderLayout: noop, renderTopology: noop, renderBoard: noop, renderActivity: noop, renderStatus: noop,
    updateHeader: noop, updateHostContext: noop, onLocaleChange: () => noop, refreshLocale: noop, bindDisplayLanguage: noop,
    updateWidth: noop, calibrateSurfaceStyle: noop, resetSharedTransition: noop, disposeSettings: noop, cancelBootstrap: noop,
    closeMember: noop, invalidateAvatarRequest: noop, handleToolResult: noop,
    drawer: { dispose: noop }, taskBoardView: { dispose: noop }, topology: { dispose: noop },
    activatePolling: vi.fn(), onDocumentKeydown: vi.fn(), syncMemberWorktree: vi.fn(), stopLiveSync: vi.fn(),
  };
  await loadMain<{ boot(): Promise<void> }>(["boot"], ["boot"], context).boot();
  const expected = [
    ["pointerdown", false], ["manual-worktree", false], ["keydown", true], ["keydown", false],
    ["pointerdown", true], ["keydown", true], ["change", true], ["visibilitychange", false],
  ];
  const options = registrations.mock.calls.map(([, , options]) => typeof options === "object" ? options : undefined);
  const signal = options[0]?.signal;
  expect(signal).toBeInstanceOf(AbortSignal);
  expect(options.every(option => option?.signal === signal)).toBe(true);
  expect(registrations.mock.calls.map(([name], i) => [name, options[i]?.capture ?? false])).toEqual(expected);
  const dispatch = (name: string) => doc.dispatchEvent(new Event(name));
  dispatch("pointerdown");
  expect(documentElement.dataset.navigation).toBe("pointer");
  dispatch("keydown");
  expect(documentElement.dataset.navigation).toBe("keyboard");
  for (const name of ["manual-worktree", "change", "visibilitychange"]) dispatch(name);
  expect(context.activatePolling).toHaveBeenCalledTimes(3);
  expect(context.onDocumentKeydown).toHaveBeenCalledOnce();
  expect(context.syncMemberWorktree).toHaveBeenCalledOnce();
  expect(context.stopLiveSync).toHaveBeenCalledOnce();

  await app.onteardown();
  expect(signal?.aborted).toBe(true);
  documentElement.dataset.navigation = "untouched";
  for (const [name] of expected) dispatch(String(name));
  expect(documentElement.dataset.navigation).toBe("untouched");
  expect(context.activatePolling).toHaveBeenCalledTimes(3);
  expect(context.onDocumentKeydown).toHaveBeenCalledOnce();
  expect(context.syncMemberWorktree).toHaveBeenCalledOnce();
  expect(context.stopLiveSync).toHaveBeenCalledTimes(2); // The teardown itself stops sync once.
});

describe("main live sync and snapshot fan-out", () => {
  it("suspends polling while hidden and retains MCP failure backoff", async () => {
    vi.useFakeTimers();
    const f = liveSync();
    f.doc.hidden = true;
    f.api.startLiveSync();
    await vi.advanceTimersByTimeAsync(7_000);
    expect(f.fetchSnapshot).not.toHaveBeenCalled();
    f.doc.hidden = false;
    f.api.startLiveSync();
    f.fetchSnapshot.mockRejectedValueOnce(new Error("unavailable"));
    await vi.advanceTimersByTimeAsync(UI_REFRESH_MS);
    expect(f.fetchSnapshot).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_199);
    expect(f.fetchSnapshot).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.fetchSnapshot).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(UI_REFRESH_MS);
    expect(f.fetchSnapshot).toHaveBeenCalledTimes(3);
    f.api.stopLiveSync();
  });

  it("uses exponential error backoff after the 5s idle deadline and then recovers with a full snapshot", async () => {
    vi.useFakeTimers();
    const f = liveSync();
    const reply = { version: "v1", nextRefreshMs: 5_000 };
    const recovered = { version: "v2", nextRefreshMs: 5_000 };
    f.fetchSnapshot.mockResolvedValueOnce(reply);
    for (let i = 0; i < 3; i++) f.fetchSnapshot.mockResolvedValueOnce({ ...reply, unchanged: true });
    for (let i = 0; i < 5; i++) f.fetchSnapshot.mockRejectedValueOnce(new Error("temporary outage"));
    f.fetchSnapshot.mockResolvedValueOnce(recovered);
    f.api.startLiveSync();
    await f.api.runPoll();
    const nextAt = async (delay: number) => {
      const calls = f.fetchSnapshot.mock.calls.length;
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(f.fetchSnapshot).toHaveBeenCalledTimes(calls);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.fetchSnapshot).toHaveBeenCalledTimes(calls + 1);
      return f.fetchSnapshot.mock.lastCall?.[2];
    };
    for (const delay of [800, 1_600, 3_200, 5_000]) expect(await nextAt(delay)).toBe("v1");
    for (const delay of [1_200, 2_400, 4_800, 6_000, 6_000]) expect(await nextAt(delay)).toBeUndefined();
    expect(f.applySnapshot.mock.lastCall?.[0]).toBe(recovered);
    expect(await nextAt(UI_REFRESH_MS)).toBe("v2");
    f.api.stopLiveSync();
  });

  it.each(["interaction", "visibility"] as const)("resets a retry on %s without using the failed version", async trigger => {
    vi.useFakeTimers();
    const f = liveSync();
    f.fetchSnapshot.mockResolvedValueOnce({ version: "v1", nextRefreshMs: 5_000 });
    f.fetchSnapshot.mockRejectedValueOnce(new Error("unavailable"));
    f.fetchSnapshot.mockRejectedValueOnce(new Error("unavailable"));
    f.api.startLiveSync();
    await f.api.runPoll();
    await vi.advanceTimersByTimeAsync(800 + 1_200);
    expect(f.fetchSnapshot).toHaveBeenCalledTimes(3);

    if (trigger === "interaction") {
      f.api.activatePolling();
      await vi.advanceTimersByTimeAsync(UI_REFRESH_MS - 1);
      expect(f.fetchSnapshot).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1);
    } else {
      // Same stop/start + immediate poll used by the visibility listener.
      f.doc.hidden = true;
      f.api.stopLiveSync();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(f.fetchSnapshot).toHaveBeenCalledTimes(3);
      f.doc.hidden = false;
      f.api.startLiveSync();
      await f.api.runPoll();
    }
    expect(f.fetchSnapshot).toHaveBeenCalledTimes(4);
    expect(f.fetchSnapshot.mock.lastCall?.[2]).toBeUndefined();
    f.api.stopLiveSync();
  });

  it("honors a sub-800ms deadline and avoids an already-expired retry loop", async () => {
    vi.useFakeTimers();
    const f = liveSync();
    f.fetchSnapshot.mockResolvedValueOnce({ version: "v1", nextRefreshMs: 250 });
    f.api.startLiveSync();
    await f.api.runPoll();
    await vi.advanceTimersByTimeAsync(249);
    expect(f.fetchSnapshot).toHaveBeenCalledTimes(1);
    f.fetchSnapshot.mockResolvedValueOnce({ version: "v2", nextRefreshMs: 0 });
    await vi.advanceTimersByTimeAsync(1);
    expect(f.fetchSnapshot.mock.lastCall?.[2]).toBe("v1");
    await vi.advanceTimersByTimeAsync(799);
    expect(f.fetchSnapshot).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.fetchSnapshot.mock.lastCall?.[2]).toBe("v2");
    f.api.stopLiveSync();
  });

  it("lets an active 800ms snapshot finish across repeated keydowns", async () => {
    vi.useFakeTimers();
    const f = liveSync();
    let finish!: (result: SnapshotPollReply) => void;
    f.fetchSnapshot.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    f.doc.addEventListener("keydown", f.api.activatePolling);
    f.api.startLiveSync();
    await vi.advanceTimersByTimeAsync(UI_REFRESH_MS);
    const signal = f.fetchSnapshot.mock.lastCall![1];
    for (let i = 0; i < 5; i++) {
      f.doc.dispatchEvent(new Event("keydown"));
      await vi.advanceTimersByTimeAsync(100);
      expect(signal.aborted).toBe(false);
    }
    expect(f.fetchSnapshot).toHaveBeenCalledOnce();
    const reply = { version: "v1", nextRefreshMs: 5_000 };
    finish(reply);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.applySnapshot).toHaveBeenCalledWith(reply, true);
    await vi.advanceTimersByTimeAsync(UI_REFRESH_MS);
    expect(f.fetchSnapshot.mock.lastCall?.[2]).toBe("v1");
    f.api.stopLiveSync();
  });

  it("backs off after unchanged, fences an interacting request, and starts a switched board unconditionally", async () => {
    vi.useFakeTimers();
    const f = liveSync();
    const unchanged = { unchanged: true, version: "v1", nextRefreshMs: 5_000 };
    f.fetchSnapshot.mockResolvedValueOnce({ version: "v1", nextRefreshMs: 5_000 });
    f.fetchSnapshot.mockResolvedValueOnce(unchanged);
    let resolveLate!: (reply: SnapshotPollReply) => void;
    f.fetchSnapshot.mockImplementationOnce(() => new Promise(resolve => { resolveLate = resolve; }));
    f.api.startLiveSync();
    await f.api.runPoll();
    await vi.advanceTimersByTimeAsync(800);
    expect(f.applySnapshot.mock.lastCall?.[0]).toBe(f.state.snapshot);
    await vi.advanceTimersByTimeAsync(1599);
    expect(f.fetchSnapshot).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.fetchSnapshot.mock.lastCall?.[2]).toBe("v1");
    f.api.activatePolling();
    expect(f.fetchSnapshot.mock.lastCall?.[1].aborted).toBe(true);
    f.api.stopLiveSync();
    f.state.token = "next-board";
    f.state.snapshot = null;
    f.api.startLiveSync();
    resolveLate(unchanged);
    await vi.advanceTimersByTimeAsync(799);
    expect(f.applySnapshot).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.fetchSnapshot.mock.lastCall).toMatchObject(["next-board", expect.any(AbortSignal), undefined]);
    f.api.stopLiveSync();
  });

  it("skips stable activity, status and settings linkage without suppressing toasts or auto-follow", () => {
    const state = { snapshot: null, boardId: "test-board", statusKind: "loading", dismissedAttentionKeys: new Set(),
      surface: "main", autoFollowLatestBoard: true };
    const context = { state, t, renderTopology: vi.fn(), renderBoard: vi.fn(), renderAttentionBanner: vi.fn(),
      renderDrawer: vi.fn(), renderActivity: vi.fn(), renderStatus: vi.fn(), updateHeader: vi.fn(), announce: vi.fn(),
      updateAvatarSettings: vi.fn(), ensureAvatars: vi.fn(), showToast: vi.fn(), refreshBoardsForAutoFollow: vi.fn(),
      hasCurrentRunningMembers: () => false,
    };
    const api = loadMain<{ applySnapshot(snapshot: unknown, initial: boolean, unchanged?: boolean): void }>(
      ["autoFollowPollTick", "applySnapshot"], ["applySnapshot"], context);
    const snap = readSnapshot({ board_id: state.boardId, nodes: [worker], tasks: [task] })!;
    api.applySnapshot(snap, true);
    api.applySnapshot(structuredClone(snap), false);
    api.applySnapshot({ ...snap, nodes: [{ ...worker, updated_at: "2026-04-02T01:00:00.000Z" }] }, false);
    expect(context.renderActivity).toHaveBeenCalledOnce();
    expect(context.renderStatus).toHaveBeenCalledOnce();
    expect(context.updateAvatarSettings).toHaveBeenCalledOnce();
    expect(context.refreshBoardsForAutoFollow).toHaveBeenCalledOnce();
    expect(context.showToast).not.toHaveBeenCalled();

    state.statusKind = "error";
    api.applySnapshot({ ...snap, all_completed: true, tasks: [{ ...task, subject: "Renamed" }] }, false);
    expect(context.renderActivity).toHaveBeenCalledTimes(2);
    expect(context.renderStatus).toHaveBeenCalledTimes(2);
    expect(context.showToast).toHaveBeenCalledWith(t("board.task.allDone"), "ok");
    expect(context.renderTopology).toHaveBeenCalledTimes(4);
    expect(context.ensureAvatars).toHaveBeenCalledTimes(4);

    state.statusKind = "error";
    api.applySnapshot(state.snapshot, false, true);
    api.applySnapshot(state.snapshot, false, true);
    expect(state.statusKind).toBe("none");
    expect(context.renderStatus).toHaveBeenCalledTimes(3);
    expect(context.refreshBoardsForAutoFollow).toHaveBeenCalledTimes(2);
    expect(context.renderTopology).toHaveBeenCalledTimes(4);
    expect(context.ensureAvatars).toHaveBeenCalledTimes(6);
  });
});
