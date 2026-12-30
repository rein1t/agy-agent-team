import { resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { Script } from "node:vm";
import { readFileSync } from "node:fs";
import { build, transformSync } from "esbuild";
import ts from "typescript";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { UiSnapshot } from "../src/ui/contract.js";

// Exercise the browser factories in isolation, without mounting the MCP host or requiring a DOM dependency.
type FocusDocument = { activeElement: Control | null; body?: Control };

class Control {
  readonly dataset: Record<string, string> = {};
  readonly handlers = new Map<string, (event?: unknown) => void>();
  readonly attributes = new Map<string, string>();
  readonly classList = { add() {}, toggle() {} };
  readonly style = { setProperty() {} };
  parent?: Control;
  id = "";
  children: Control[] = [];
  textContent = "";
  title = "";
  value = "";
  className = "";
  disabled = false;
  checked = false;
  hidden = false;
  open = false;
  scrollTop = 0;
  animate?: ReturnType<typeof vi.fn>;
  getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 100 }; }
  constructor(readonly tag = "div", readonly ownerDocument?: FocusDocument) {}
  get tagName(): string { return this.tag.toUpperCase(); }
  get isConnected(): boolean { return this === this.ownerDocument?.body || this.parent?.isConnected === true; }
  get childElementCount(): number { return this.children.length; }
  get text(): string { return [this.textContent, ...this.children.map(child => child.text)].join(" "); }
  setAttribute(key: string, value: string) { this.attributes.set(key, value); }
  getAttribute(key: string): string | null {
    if (key.startsWith("data-")) {
      const name = key.slice(5).replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase());
      return this.dataset[name] ?? this.attributes.get(key) ?? null;
    }
    return this.attributes.get(key) ?? null;
  }
  removeAttribute(key: string) { this.attributes.delete(key); }
  toggleAttribute() {}
  contains(node: Control): boolean { return this === node || this.children.some(child => child.contains(node)); }
  showModal() { this.open = true; }
  close() { this.open = false; }
  focus() { if (this.ownerDocument && this.isConnected) this.ownerDocument.activeElement = this; }
  remove() {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter(child => child !== this);
    delete this.parent;
    const doc = this.ownerDocument;
    if (doc?.activeElement && this.contains(doc.activeElement)) doc.activeElement = doc.body ?? null;
  }
  append(...nodes: Control[]) { for (const child of nodes) child.parent = this; this.children.push(...nodes); }
  replaceChildren(...nodes: Control[]) {
    for (const child of this.children) child.remove();
    for (const node of nodes) this.append(...(node.tag === "fragment" ? node.children : [node]));
    this.scrollTop = 0;
  }
  addEventListener(name: string, fn: (event?: unknown) => void) { this.handlers.set(name, fn); }
  dispatch(name: string, event: unknown) {
    for (let target: Control | undefined = this; target; target = target.parent) target.handlers.get(name)?.(event);
  }
  fire(name: string) {
    const listener = this.handlers.get(name);
    if (!listener) throw new Error(`Missing ${name} handler`);
    listener({ shiftKey: false });
  }
  querySelectorAll(selector: string): Control[] {
    return this.children.flatMap(child => {
      const matched = selector.startsWith(".") ? child.className.split(" ").includes(selector.slice(1))
        : selector.startsWith("#") ? child.id === selector.slice(1)
        : selector === "[aria-current=true]" ? child.getAttribute("aria-current") === "true"
        : selector.startsWith("[data-") ? child.getAttribute(selector.slice(1, -1)) !== null
        : selector === "input[data-policy-key]" ? !!child.dataset.policyKey
        : selector.startsWith("textarea") && child.tag === "textarea";
      return [...(matched ? [child] : []), ...child.querySelectorAll(selector)];
    });
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0]; }
}

type ViewFactory<T> = (ctx: unknown, actions: unknown) => T;
type Views = {
  readSnapshot(data: unknown): UiSnapshot;
  createRuntimePolicyView: ViewFactory<{ loadRuntimePolicy(): Promise<void>; invalidateRuntimePolicy(): void; hasPolicyDraft(): boolean }>;
  createChromeView: ViewFactory<{
    setStatsPopoverOpen(open: boolean): void;
    renderBoardMenu(): void;
    updateHeader(): void;
  }>;
  reportBoardOperationError(ctx: unknown, recoverStaleBoard: () => void, key: string, result?: unknown): void;
  t(key: string, params?: Record<string, string>): string;
  setLocale(locale: "en" | "zh-CN"): void;
  formatArtifactCopyPath(path: string, root: string | undefined, mode: "relative" | "absolute"): { text: string; isAbsolute: boolean };
  createDrawerView: ViewFactory<{ renderDrawer(force?: boolean): void; refreshDrawerLocale(): void; syncTaskWorktree(): void }>;
  createMemberView: ViewFactory<{
    renderMemberView(): void; syncMemberWorktree(): void; continueBlockedNode(node: UiSnapshot["nodes"][number], increment: number): Promise<void>;
  }>;
};

let script: Script;
beforeAll(async () => {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: resolve(import.meta.dirname, "../ui"),
      contents: ["snapshot-reader", "runtime-policy-view", "member-view", "chrome-view", "drawer-view", "i18n/index", "view-context"]
        .map(name => `export * from "./${name}.ts";`).join("\n"),
    },
    platform: "browser", target: "es2022", bundle: true, globalName: "Views", format: "iife", write: false,
  });
  script = new Script(outputFiles[0]!.text + "\nViews;");
});

function mount() {
  const copy = vi.fn(async (_path: string) => {});
  const documentFocus: FocusDocument = { activeElement: null };
  const body = new Control("body", documentFocus);
  documentFocus.body = body;
  const Input = class extends Control {};
  const TextArea = class extends Control {};
  const Select = class extends Control {};
  const views = script.runInNewContext({
    document: {
      hidden: true, // skip background transcript fetches
      body, get activeElement() { return documentFocus.activeElement; },
      documentElement: new Control("html"),
      addEventListener() {}, removeEventListener() {},
      createElement: (tag: string) => {
        const Element = tag === "input" ? Input : tag === "textarea" ? TextArea : tag === "select" ? Select : Control;
        return new Element(tag, documentFocus);
      },
      createElementNS: (_ns: string, tag: string) => new Control(tag, documentFocus),
      createDocumentFragment: () => new Control("fragment", documentFocus),
    },
    HTMLElement: Control,
    HTMLInputElement: Input, HTMLTextAreaElement: TextArea, HTMLSelectElement: Select,
    window: {
      setTimeout() {}, clearTimeout() {}, addEventListener() {}, removeEventListener() {},
      matchMedia: () => ({ addEventListener() {}, removeEventListener() {} }),
    },
    navigator: { clipboard: { writeText: copy } },
  }) as Views;
  const fields = new Map<string, Control>();
  const control = (name: string, tag = "div") => {
    if (!fields.has(name)) {
      const field = new Control(tag, documentFocus);
      fields.set(name, field);
      body.append(field);
    }
    return fields.get(name)!;
  };
  const elements = new Proxy({ memberTabs: [] }, {
    get: (target, key: string) => key === "memberTabs" ? target.memberTabs : control(key),
  });
  const callServerTool = vi.fn<(...args: unknown[]) => Promise<unknown>>();
  const state = {
    workspaceRoot: "/workspace", boards: [] as Array<{ board_id: string; workspace_root: string; task_count: number; archived?: boolean }>,
    workspaces: [] as Array<{ workspace_root: string; label: string }>, includeArchived: false,
    token: "a", statusKind: "none", standaloneMember: null, sidecarBridge: null, availableModelAliases: [],
    artifactPathCopyMode: "relative" as "relative" | "absolute",
    showManualWorktreeMerge: false, boardId: "b",
    memberTab: "conversation", selectedNodeId: "n", surface: "member", selectedTaskId: "t", drawerOpen: true,
    drafts: { n: "" }, draftVersions: { n: 0 }, relayDrafts: { n: "" }, relayDraftVersions: { n: 0 },
    snapshot: views.readSnapshot({ board_id: "b" }),
  };
  const ctx = {
    state, elements, callServerTool, avatarFor: () => undefined, showToast: vi.fn(),
    findNode: () => state.snapshot.nodes[0], findTask: (id: string) => state.snapshot.tasks.find(task => task.id === id) ?? null,
    app: { sendMessage: callServerTool, getHostCapabilities: () => ({ message: { text: {} } }) },
  };
  return { ctx, state, views, control, copy, callServerTool, documentFocus };
}

function sourceFunctions(file: string, names: string[], expression: string): string {
  const text = readFileSync(resolve(import.meta.dirname, `../ui/${file}`), "utf8");
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const methods: ts.FunctionDeclaration[] = [];
  function visit(node: ts.Node): void {
    if (ts.isFunctionDeclaration(node) && names.includes(node.name?.text ?? "")) methods.push(node);
    ts.forEachChild(node, visit);
  }
  visit(source);
  expect(methods).toHaveLength(names.length);
  return transformSync(methods.map(node => node.getText(source)).join("\n") + "\n" + expression, { loader: "ts" }).code;
}

function mainFunctions(names: string[], expression: string): string {
  return sourceFunctions("main.ts", names, expression);
}

function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>(done => { resolve = done; });
  return { promise, resolve };
}

function policyFixture() {
  const { ctx, views, control, state, callServerTool } = mount();
  const turns = control("turns");
  turns.dataset.policyKey = "defaultMaxTurns";
  const increment = control("increment");
  increment.dataset.policyKey = "continueTurnIncrement";
  control("policyGrid").append(turns, increment);
  const scope = control("policyScope");
  scope.value = "global";
  const policy = views.createRuntimePolicyView(ctx, { runPoll: vi.fn(), applySurfaceStyle: vi.fn() });
  const response = { structuredContent: {
    defaults: { defaultMaxTurns: 60, continueTurnIncrement: 30, allowLeaderAutoContinue: true },
    globalPatch: { defaultMaxTurns: 80 },
    workspacePatch: { defaultMaxTurns: 15, allowLeaderAutoContinue: false },
    effective: { defaultMaxTurns: 15, continueTurnIncrement: 30, allowLeaderAutoContinue: false },
  } };
  return { policy, state, ctx, views, control, turns, increment, scope, response, callServerTool };
}

describe("runtime policy scope, pending changes and request sequencing", () => {
  it("shows workspace-effective overrides separately and sends only edited global values", async () => {
    const { policy, control, turns, increment, response, callServerTool } = policyFixture();
    callServerTool.mockResolvedValue(response);
    await policy.loadRuntimePolicy();
    expect(turns.value).toBe("80");
    expect(control("policyAllowAutoContinue").checked).toBe(true);
    expect(control("policyEffective").textContent).toContain("15");
    expect(control("policyEffective").textContent).toContain("关闭");
    control("policySaveBtn").fire("click");
    expect(callServerTool).toHaveBeenCalledTimes(1);
    increment.value = "31";
    expect(policy.hasPolicyDraft()).toBe(true);
    increment.value = "30";
    expect(policy.hasPolicyDraft()).toBe(false);
    increment.value = "31";
    control("policySaveBtn").fire("click");
    expect(callServerTool).toHaveBeenNthCalledWith(2, "team_ui_runtime_policy_save", {
      view_token: "a", scope: "global", patch: { continueTurnIncrement: 31 },
    });
  });

  it("keeps toggle edits as drafts and rejects invalid numbers without submitting the form (v0.6.1 #6)", async () => {
    const { policy, control, turns, response, callServerTool } = policyFixture();
    callServerTool.mockResolvedValue(response);
    await policy.loadRuntimePolicy();
    expect(callServerTool).toHaveBeenCalledTimes(1);
    const allow = control("policyAllowAutoContinue");
    allow.checked = false;
    allow.fire("change");
    expect(callServerTool).toHaveBeenCalledTimes(1);
    expect(control("policyStatus").textContent).toContain("未保存");
    expect(policy.hasPolicyDraft()).toBe(true);
    turns.value = "not-a-number";
    control("policySaveBtn").fire("click");
    expect(callServerTool).toHaveBeenCalledTimes(1);
    expect(control("policyStatus").textContent).toContain("请填写有效的策略数值");
    expect(allow.checked).toBe(false);
    turns.value = "80";
    control("policySaveBtn").fire("click");
    await setImmediate();
    expect(callServerTool).toHaveBeenNthCalledWith(2, "team_ui_runtime_policy_save", {
      view_token: "a", scope: "global", patch: { allowLeaderAutoContinue: false },
    });
  });

  it("defers automatic board switches while editing, even if editing starts during selection", async () => {
    // Run the actual navigation functions without starting the unrelated host bootstrap.
    const code = mainFunctions(["refreshBoardsForAutoFollow", "beginBoardBootstrap", "bootstrapReply", "updateBoardDirectory",
      "selectBoard", "finishBoardSelection", "discoveredWorkspaceChange", "protectsCurrentWorkspace", "syncWorkspaceOptions"], "refreshBoardsForAutoFollow;");
    const { policy, state, ctx, views, turns, response, callServerTool } = policyFixture();
    callServerTool.mockResolvedValueOnce(response);
    await policy.loadRuntimePolicy();
    Object.assign(state, { surface: "settings", settingsTab: "orchestration", autoFollowLatestBoard: true });
    const board = { board_id: "other", workspace_root: "b", active_task_count: 1 };
    const selection = deferred();
    const installBoardResult = vi.fn(() => true);
    const tool = vi.fn(async (name: string) => name === "team_ui_bootstrap" ? { boards: [board] } : selection.promise);
    const refresh = new Script(code).runInNewContext({
      ...views, elements: ctx.elements, renderBoardMenu: vi.fn(), setWorkspaceMenu: vi.fn(),
      readString: (value: unknown) => typeof value === "string" ? value : "",
      state, workspaceGeneration: 0, navigationVersion: 0, directoryVersion: 0, callServerTool: tool, installBoardResult,
      bootstrapArgs: () => ({}), payloadOf: (value: unknown) => value, readBoards: (value: unknown) => value,
      pickAutoFollowCandidate: () => board, hasCurrentRunningMembers: () => false, connectionShown: () => false,
      updateHeader: vi.fn(), hasUnsavedDraft: policy.hasPolicyDraft,
    }) as () => Promise<void>;
    turns.value = "88";
    await refresh();
    expect(tool).toHaveBeenCalledTimes(1);
    turns.value = "80";
    const pending = refresh();
    await setImmediate();
    expect(tool).toHaveBeenLastCalledWith("team_ui_select_board", expect.objectContaining({ board_id: "other" }));
    turns.value = "89";
    selection.resolve({});
    await pending;
    expect(installBoardResult).not.toHaveBeenCalled();
    turns.value = "80";
    await refresh();
    expect(installBoardResult).toHaveBeenCalledTimes(1);
  });

  it("ignores superseded scope loads and even a save finally from a previous workspace", async () => {
    const { policy, state, control, scope, turns, response, callServerTool } = policyFixture();
    const slow = deferred();
    callServerTool.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(response);
    const oldRequest = policy.loadRuntimePolicy();
    scope.value = "workspace";
    await policy.loadRuntimePolicy();
    slow.resolve(response);
    await oldRequest;
    expect(turns.value).toBe("15");
    expect(control("policyAllowAutoContinue").checked).toBe(false);
    const save = deferred();
    callServerTool.mockReturnValueOnce(save.promise);
    turns.value = "25";
    control("policySaveBtn").fire("click");
    expect(callServerTool).toHaveBeenLastCalledWith("team_ui_runtime_policy_save", {
      view_token: "a", scope: "workspace", patch: { defaultMaxTurns: 25 },
    });
    state.token = "b";
    policy.invalidateRuntimePolicy();
    const next = deferred();
    callServerTool.mockReturnValueOnce(next.promise);
    const load = policy.loadRuntimePolicy();
    save.resolve({});
    await setImmediate();
    expect(control("policySaveBtn").disabled).toBe(true);
    expect(control("policyEffective").textContent).toBe("");
    expect(callServerTool).toHaveBeenCalledTimes(4);
    next.resolve(response);
    await load;
    expect(control("policySaveBtn").disabled).toBe(false);
  });
});

describe("open board menu directory refresh", () => {
  it("keeps archive visibility, cleanup, and row archive in place through deferred directory replies", async () => {
    const { views, state, ctx, control, callServerTool, documentFocus } = mount();
    const board = (board_id: string, archived = false) => ({ board_id, workspace_root: state.workspaceRoot, task_count: 1, archived });
    const current = board("b"), old = board("old", true), finished = board("finished"), next = board("next");
    state.boards = [current, finished, next];
    const responses: Array<ReturnType<typeof deferred>> = [];
    const update = (boards: typeof state.boards) => {
      const reply = deferred();
      responses.push(reply);
      return () => reply.resolve({ boards });
    };
    const refreshDirectory = vi.fn(async () => {
      const response = responses.shift();
      if (!response) throw new Error("Missing directory reply");
      updateDirectory(await response.promise);
    });
    const chrome = views.createChromeView(ctx, {
      connectionLocked: () => false, recoverBoard: refreshDirectory, refreshBoardsForAutoFollow: refreshDirectory,
    });
    const updateDirectory = new Script(mainFunctions(["updateBoardDirectory"], "updateBoardDirectory;")).runInNewContext({
      elements: ctx.elements, state, renderBoardMenu: chrome.renderBoardMenu,
      readBoards: (boards: unknown) => boards, readWorkspaces: () => [], setWorkspaceMenu: vi.fn(),
    }) as (payload: unknown) => void;
    const menu = control("boardMenu"), trigger = control("boardTrigger");
    menu.animate = vi.fn(() => ({ cancel() {} }));
    menu.hidden = true;
    trigger.fire("click");
    expect(menu.animate).toHaveBeenCalledTimes(1);
    menu.scrollTop = 42;
    const footer = () => menu.querySelector(".board-menu-footer")!.children;
    const expectOpen = () => {
      expect(control("boardSwitcher").dataset.open).toBe("true");
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      expect(menu.hidden).toBe(false);
      expect(menu.scrollTop).toBe(42);
      expect(menu.animate).toHaveBeenCalledTimes(1);
    };
    const show = update([current, finished, next, old]);
    const toggle = footer()[1]!;
    const showLabel = toggle.textContent;
    toggle.focus();
    toggle.fire("click");
    expectOpen();
    expect(footer()[1]!.textContent).not.toBe(showLabel);
    expect(documentFocus.activeElement).toBe(footer()[1]);
    show();
    await setImmediate();
    expect(menu.text).toContain("old");
    expectOpen();
    const hide = update([current, finished, next]);
    footer()[1]!.fire("click");
    expect(footer()[1]!.textContent).toBe(showLabel);
    hide();
    await setImmediate();
    expect(menu.text).not.toContain("old");
    expectOpen();

    const maintenance = deferred();
    callServerTool.mockReturnValueOnce(maintenance.promise);
    const clean = update([current, next]);
    footer()[0]!.focus();
    footer()[0]!.fire("click");
    expect(menu.text).toContain("finished");
    expectOpen();
    maintenance.resolve({ structuredContent: { archived: ["finished"] } });
    await setImmediate();
    clean();
    await setImmediate();
    expect(menu.text).not.toContain("finished");
    expect(documentFocus.activeElement).toBe(footer()[0]);
    expectOpen();

    const archive = deferred();
    callServerTool.mockReturnValueOnce(archive.promise);
    const archived = update([current]);
    const archiveButton = menu.querySelectorAll(".board-option-archive")[1]!;
    archiveButton.focus();
    archiveButton.dispatch("click", { stopPropagation() {} });
    expect(callServerTool).toHaveBeenLastCalledWith("team_ui_board_archive", {
      view_token: state.token, workspace_root: state.workspaceRoot, board_id: "next", archived: true,
    });
    expect(menu.text).toContain("next");
    expectOpen();
    archive.resolve({ structuredContent: {} });
    await setImmediate();
    archived();
    await setImmediate();
    expect(menu.text).not.toContain("next");
    expect(documentFocus.activeElement).toBe(menu.querySelector("[aria-current=true]"));
    expectOpen();
  });
});

describe("archived board deletion and mutation diagnostics", () => {
  const error = (code: string, message = "Host failure at C:\\private\\journal.json") => ({
    isError: true, structuredContent: { error: { code, message } },
  });
  const deleted = (deleted_current: boolean) => ({
    structuredContent: { deleted: true, board_id: "old", workspace_root: "/workspace", deleted_current },
  });

  function fixture() {
    const f = mount();
    const { state, control, views, ctx } = f;
    state.boards = [
      { board_id: "old", workspace_root: "/workspace", task_count: 1, archived: true },
      { board_id: "b", workspace_root: "/workspace", task_count: 1 },
    ];
    views.setLocale("en");
    const dialog = control("boardDelete", "dialog");
    const [id, root, cancel, confirm] = ["id", "root", "cancel", "confirm"].map(name => {
      const slot = new Control(name === "cancel" || name === "confirm" ? "button" : "bdi", f.documentFocus);
      slot.id = `board-delete-${name}`;
      dialog.append(slot);
      return slot;
    }) as [Control, Control, Control, Control];
    const refreshBoardsForAutoFollow = vi.fn(async (_allowSelection: boolean) => {
      expect(state.includeArchived).toBe(true);
    });
    const recoverStaleBoard = vi.fn();
    const recoverBoard = vi.fn();
    const runPoll = vi.fn();
    const actions = { connectionLocked: () => false, refreshBoardsForAutoFollow, recoverStaleBoard, recoverBoard, runPoll };
    const chrome = views.createChromeView(ctx, actions);
    const menu = control("boardMenu");
    control("boardTrigger").fire("click");
    const openDelete = () => {
      const opener = menu.querySelector(".board-option-delete")!;
      opener.fire("click");
      expect(dialog.open).toBe(true);
      return opener;
    };
    const showArchived = () => {
      menu.querySelector(".board-menu-footer")!.children[1]!.fire("click");
      expect(state.includeArchived).toBe(true);
    };
    return { ...f, ...actions, chrome, dialog, id, root, cancel, confirm, menu, openDelete, showArchived };
  }

  it("only exposes deletion for archived rows when enabled and only submits after confirmation", async () => {
    const f = fixture();
    expect(f.menu.querySelector(".board-option-delete")).toBeUndefined();
    f.showArchived();
    expect(f.menu.querySelectorAll(".board-option-delete")).toHaveLength(1);
    expect(f.menu.querySelectorAll(".board-option-archive")).toHaveLength(1);
    const opener = f.openDelete();
    expect(opener.parent?.text).toContain("old [Archived]");
    expect(opener.title).toBe("Permanently delete board old");
    expect(opener.getAttribute("aria-label")).toBe(opener.title);
    expect(opener.dataset.boardMenuFocus).toBe('delete:["/workspace","old"]');
    expect(opener.dataset.boardMenuFallback).toBe('select:["/workspace","old"]');
    expect(f.documentFocus.activeElement).toBe(f.cancel);
    expect(f.id.textContent).toBe("old");
    expect(f.root.textContent).toBe("/workspace");
    f.cancel.fire("click");
    expect(f.dialog.open).toBe(false);
    expect(f.documentFocus.activeElement).toBe(opener);

    f.openDelete();
    f.views.setLocale("zh-CN");
    f.chrome.renderBoardMenu();
    expect(f.documentFocus.activeElement).toBe(f.cancel);
    const escape = { preventDefault: vi.fn() };
    f.dialog.dispatch("cancel", escape);
    expect(escape.preventDefault).toHaveBeenCalledOnce();
    expect(f.dialog.open).toBe(false);
    const localizedOpener = f.menu.querySelector(".board-option-delete")!;
    expect(f.documentFocus.activeElement).toBe(localizedOpener);
    expect(localizedOpener.title).toBe("永久删除看板 old");
    expect(f.callServerTool).not.toHaveBeenCalled();

    const pending = deferred();
    f.callServerTool.mockReturnValueOnce(pending.promise);
    f.openDelete();
    f.confirm.fire("click");
    expect(f.confirm.disabled).toBe(true);
    f.confirm.fire("click"); // Even a synthetic duplicate is ignored.
    expect(f.callServerTool).toHaveBeenCalledExactlyOnceWith("team_ui_board_delete", {
      view_token: "a", workspace_root: "/workspace", board_id: "old", confirm_board_id: "old",
    });
    pending.resolve(deleted(false));
    await setImmediate();
    expect(f.dialog.open).toBe(false);
    expect(f.confirm.disabled).toBe(false);
    expect(f.ctx.showToast).toHaveBeenCalledWith("已永久删除看板「old」。", "ok");
    expect(f.refreshBoardsForAutoFollow).toHaveBeenCalledExactlyOnceWith(false);
    expect(f.control("boardSwitcher").dataset.open).toBe("true");
    expect(f.menu.querySelector(".board-option-delete")).toBeUndefined();
    expect(f.documentFocus.activeElement).toBe(f.menu.querySelector("[aria-current=true]"));
    expect(f.state.boards.map(board => board.board_id)).toEqual(["b"]);
    expect(f.control("includeArchived").checked).toBe(true);
    expect(f.recoverStaleBoard).not.toHaveBeenCalled();
  });

  it.each([true, false])("clears the current view and recovers when deleted_current=%s", async deletedCurrent => {
    const f = fixture();
    if (!deletedCurrent) {
      // Current matches the target pair even if the directory uses different root casing.
      f.state.boardId = "old";
      f.state.workspaceRoot = "/WORKSPACE";
    }
    f.callServerTool.mockResolvedValueOnce(deleted(deletedCurrent));
    f.showArchived();
    f.openDelete();
    f.confirm.fire("click");
    await setImmediate();
    expect(f.dialog.open).toBe(false);
    expect(f.control("boardSwitcher").dataset.open).toBe("false");
    expect(f.documentFocus.activeElement).toBe(f.control("boardTrigger"));
    expect(f.recoverStaleBoard).toHaveBeenCalledExactlyOnceWith();
    expect(f.refreshBoardsForAutoFollow).not.toHaveBeenCalled();
  });

  it.each(["TEAM_CONFLICT", "TEAM_UI_VIEW_EXPIRED"])("handles %s from delete without removing the row or replaying", async code => {
    const f = fixture();
    f.callServerTool.mockResolvedValueOnce(error(code, "Cannot delete this board: a valid archive marker is required."));
    f.showArchived();
    f.openDelete();
    f.confirm.fire("click");
    await setImmediate();
    expect(f.dialog.open).toBe(false);
    expect(f.confirm.disabled).toBe(false);
    expect(f.state.boards.map(board => board.board_id)).toEqual(["old", "b"]);
    expect(f.callServerTool).toHaveBeenCalledOnce();
    if (code === "TEAM_UI_VIEW_EXPIRED") {
      expect(f.ctx.showToast).toHaveBeenCalledWith(expect.stringContaining("session expired. Refreshing"), "info");
      expect(f.recoverStaleBoard).toHaveBeenCalledExactlyOnceWith();
    } else {
      expect(f.ctx.showToast).toHaveBeenCalledWith(expect.stringMatching(/Archive the board first.*TEAM_CONFLICT/u), "error");
      expect(f.recoverStaleBoard).not.toHaveBeenCalled();
    }
  });

  it("does not clear a newer view when the server reports deletion of the original binding", async () => {
    const f = fixture();
    f.state.boardId = "old";
    const pending = deferred();
    f.callServerTool.mockReturnValueOnce(pending.promise);
    f.showArchived();
    f.openDelete();
    f.confirm.fire("click");
    f.state.token = "b";
    f.state.boardId = "b";
    pending.resolve(deleted(true));
    await setImmediate();
    expect(f.recoverStaleBoard).not.toHaveBeenCalled();
    expect(f.state.boards.map(board => board.board_id)).toEqual(["b"]);
    expect(f.refreshBoardsForAutoFollow).toHaveBeenCalledExactlyOnceWith(false);
  });

  describe.each(["menu", "settings"] as const)("%s archive", surface => {
    function archiveFixture() {
      const f = fixture();
      const settingsArchive = new Script(sourceFunctions("settings-view.ts",
        ["toggleArchiveCurrentBoard", "settingsActionGuard"], "toggleArchiveCurrentBoard;"))
        .runInNewContext({ ...f.ctx, ctx: f.ctx, actionGeneration: 0, recoverStaleBoard: f.recoverStaleBoard,
          reportBoardOperationError: f.views.reportBoardOperationError }) as () => Promise<void>;
      const archive = async () => {
        if (surface === "settings") await settingsArchive();
        else { f.menu.querySelector(".board-option-archive")!.fire("click"); await setImmediate(); }
      };
      return { ...f, archive };
    }

    it.each([
      ["TEAM_UNAUTHORIZED", "chrome.board.mutationUnauthorized"],
      ["TEAM_CONFLICT", "chrome.board.mutationConflict"],
      ["TEAM_INVALID_ARGUMENT", "chrome.board.mutationInvalid"],
      ["TEAM_TASK_PERSISTENCE_UNCONFIRMED", "chrome.board.mutationUnconfirmed"],
    ])("surfaces %s with localized guidance and without host paths", async (code, detail) => {
      const f = archiveFixture();
      f.callServerTool.mockResolvedValueOnce(error(code));
      await f.archive();
      expect(f.ctx.showToast).toHaveBeenCalledWith(expect.stringContaining(`${f.views.t(detail)} (${code})`), "error");
      expect(f.ctx.showToast.mock.lastCall?.[0]).not.toMatch(/private|journal[.]json/u);
      expect(f.recoverStaleBoard).not.toHaveBeenCalled();
    });

    it("recovers automatically on expiry without replaying the write", async () => {
      const f = archiveFixture();
      f.callServerTool.mockResolvedValueOnce(error("TEAM_UI_VIEW_EXPIRED"));
      await f.archive();
      expect(f.ctx.showToast).toHaveBeenCalledWith(expect.stringContaining("session expired. Refreshing"), "info");
      expect(f.recoverStaleBoard).toHaveBeenCalledExactlyOnceWith();
      expect(f.callServerTool).toHaveBeenCalledOnce();
      expect(f.runPoll).not.toHaveBeenCalled();
    });

    it("shows transport guidance without rendering exception text", async () => {
      const f = archiveFixture();
      f.callServerTool.mockRejectedValueOnce(new Error("Unexpected failure at /private/host/path"));
      await f.archive();
      expect(f.ctx.showToast).toHaveBeenCalledWith(expect.stringContaining("Check the server connection"), "error");
      expect(f.ctx.showToast.mock.lastCall?.[0]).not.toContain("/private/host/path");
      expect(f.recoverStaleBoard).not.toHaveBeenCalled();
    });
  });
});

describe("live snapshot projection into the board panes", () => {
  it.each(["member", "main"])("updates manual controls in the open %s detail, without an extra read or leftover divider", surface => {
    const { views, state, ctx, control, callServerTool } = mount();
    state.surface = surface;
    state.selectedNodeId = "ext:alice";
    state.snapshot = views.readSnapshot({
      nodes: [{ id: "ext:alice", kind: "external", label: "Alice", task_ids: ["t", "t2", "other"], can_message: true }],
      tasks: ["t", "t2", "other"].map(id => ({ id, subject: id, owner: id === "other" ? "ext:bob" : "ext:alice" })),
    });
    callServerTool.mockResolvedValue({ structuredContent: {} });
    const member = views.createMemberView(ctx, {}), drawer = views.createDrawerView(ctx, {});
    const isMember = surface === "member";
    const host = control(isMember ? "memberActions" : "drawerPanel");
    const sync = isMember ? member.syncMemberWorktree : drawer.syncTaskWorktree;
    if (isMember) member.renderMemberView(); else drawer.renderDrawer();
    const before = host.text;
    expect(before).not.toMatch(/冲突预检|主工作区|不删除分支/);
    expect(host.querySelector(".worktree-actions")).toBeUndefined();
    const composer = host.querySelector("textarea");
    if (isMember) {
      expect(composer).toBeDefined();
      composer!.value = "未发送的补充说明";
    }
    const calls = callServerTool.mock.calls.length;
    state.showManualWorktreeMerge = true;
    sync();
    expect(host.text).toContain("并行 Worktree 冲突预检");
    expect(host.querySelectorAll(".worktree-actions")).toHaveLength(1);
    if (isMember) {
      const chooser = host.querySelector(".member-model-select")!;
      expect(chooser.children.map(option => option.value)).toEqual(["t", "t2"]);
      chooser.value = "t2";
      chooser.fire("change");
      expect(host.querySelector("textarea")).toBe(composer);
    }
    const bar = host.querySelector(".worktree-actions")!;
    expect(bar.text).toContain("合入主工作区");
    expect(callServerTool).toHaveBeenCalledTimes(calls);
    bar.querySelector(".btn-ghost")!.fire("click");
    expect(callServerTool).toHaveBeenLastCalledWith("team_ui_worktree_check", {
      view_token: "a", member_id: "ext:alice", task_id: isMember ? "t2" : "t", strategy: "squash",
    }, { timeout: 10_000 });
    state.showManualWorktreeMerge = false;
    sync();
    expect(host.text).toBe(before);
    expect(host.querySelector(".worktree-actions")).toBeUndefined();
    expect(host.querySelector(".member-worktree")).toBeUndefined();
    if (isMember) expect(host.querySelector("textarea")?.value).toBe("未发送的补充说明");
    expect(callServerTool).toHaveBeenCalledTimes(calls + 1);
  });

  it.each([0, 75])("shows cache reads and hit rate only for nonzero reads while showing reported writes (%i)", read => {
    const { views, state, ctx, control } = mount();
    const cache = { cache_read_tokens: read, cache_write_tokens: 20 };
    state.snapshot = views.readSnapshot({
      board_id: "b", totals: { ...cache, cache_hit_rate: 0.625 },
      nodes: [{ id: "n", kind: "native", label: "队友", usage: { input_tokens: 25, output_tokens: 30, ...cache } }],
    });
    expect(state.snapshot.nodes[0]?.usage?.cache_write_tokens).toBe(20);
    views.createChromeView(ctx, {}).setStatsPopoverOpen(true);
    views.createMemberView(ctx, {}).renderMemberView();
    expect(control("memberBody").text).toContain(`总计 ${25 + 30 + read + 20} tok`);
    expect(control("memberBody").text).toContain("25 · 45%");
    expect(control("memberBody").text).toContain("30 · 55%");
    for (const [panel, percent] of [["statsPopover", "62.5%"], ["memberBody", "75.0%"]] as const) {
      const { text } = control(panel);
      if (read) {
        expect(text).toContain("缓存命中率");
        expect(text).toContain(percent);
        expect(text).toContain("缓存读取量");
        expect(text).toContain("75 tok");
      } else {
        expect(text).not.toContain("缓存命中率");
        expect(text).not.toContain("缓存读取量");
        expect(text).not.toContain(percent);
      }
      expect(text).toContain("缓存写入量");
      expect(text).toContain("20 tok");
    }
  });

  it("does not fabricate cache writes when they are missing or zero", () => {
    const cases = [
      { read: 0, write: undefined, readsShown: false },
      { read: 0, write: 0, readsShown: false },
      { read: 75, write: undefined, readsShown: true },
    ];
    for (const { read, write, readsShown } of cases) {
      const { views, state, ctx, control } = mount();
      const cache = { cache_read_tokens: read, ...(write === undefined ? {} : { cache_write_tokens: write }) };
      state.snapshot = views.readSnapshot({
        board_id: "b", totals: { ...cache },
        nodes: [{ id: "n", kind: "native", label: "队友", usage: { input_tokens: 25, output_tokens: 30, ...cache } }],
      });
      views.createChromeView(ctx, {}).setStatsPopoverOpen(true);
      views.createMemberView(ctx, {}).renderMemberView();
      expect(control("memberBody").text).toContain(`总计 ${25 + 30 + read} tok`);
      for (const panel of ["statsPopover", "memberBody"] as const) {
        const { text } = control(panel);
        expect(text).not.toContain("缓存写入量");
        if (readsShown) {
          expect(text).toContain("缓存命中率");
          expect(text).toContain("缓存读取量");
        } else {
          expect(text).not.toContain("缓存命中率");
          expect(text).not.toContain("缓存读取量");
        }
      }
    }
  });

  it("binds task-drawer recovery to the amount shown and rejects a stale click before repaint", async () => {
    const { views, state, ctx, control, callServerTool } = mount();
    state.surface = "main";
    state.selectedNodeId = "ext:alice";
    const created_at = "2026-01-01T00:00:00Z";
    const update = (continue_turn_increment: number) => {
      state.snapshot = views.readSnapshot({
        board_id: "b", runtime_connected: true, continue_turn_increment: 9,
        nodes: [{ id: "ext:alice", label: "Alice", kind: "external", state: "blocked", created_at,
          can_continue: true, continue_turn_increment }],
        tasks: [{ id: "t", subject: "Fixture task", owner: "ext:alice", status: "blocked", revision: 1 }],
      });
    };
    update(3);
    callServerTool.mockResolvedValue({ structuredContent: {} });
    const member = views.createMemberView(ctx, { runPoll: vi.fn() });
    const continueBlockedNode = vi.fn(member.continueBlockedNode);
    const drawer = views.createDrawerView(ctx, { continueBlockedNode });
    const button = () => control("drawerPanel").querySelectorAll(".btn-gold").find(c => c.dataset.focusKey === "continue")!;
    const requests = () => callServerTool.mock.calls.filter(([tool]) => tool === "team_ui_member_action");
    drawer.renderDrawer();
    const stale = button();
    expect(stale.textContent).toBe("恢复续跑（+3 轮）");
    update(50);
    stale.fire("click");
    await setImmediate();
    expect(continueBlockedNode).toHaveBeenLastCalledWith(expect.objectContaining({ id: "ext:alice" }), 3);
    expect(requests()).toHaveLength(0);

    drawer.renderDrawer();
    const refreshed = button();
    expect(refreshed.textContent).toBe("恢复续跑（+50 轮）");
    refreshed.fire("click");
    await setImmediate();
    expect(continueBlockedNode).toHaveBeenLastCalledWith(expect.objectContaining({ id: "ext:alice" }), 50);
    expect(requests()).toEqual([["team_ui_member_action", {
      view_token: "a", member_id: "ext:alice", expected_created_at: Date.parse(created_at), action: "continue", extra_turns: 50,
    }]]);
  });

  const rejectedContinue = { isError: true, structuredContent: { error: {
    code: "TEAM_CONFLICT", message: "Synthetic control command in flight", details: { reason: "control-in-flight" },
  } } };

  function drawerContinueFixture() {
    const { views, state, ctx, control, callServerTool, documentFocus } = mount();
    state.surface = "main";
    state.selectedNodeId = "ext:alice";
    const member = views.createMemberView(ctx, { runPoll: vi.fn() });
    const drawer = views.createDrawerView(ctx, { continueBlockedNode: member.continueBlockedNode });
    const panel = control("drawerPanel");
    const button = () => panel.querySelectorAll("[data-focus-key]").find(c => c.dataset.focusKey === "continue")!;
    const update = (continue_turn_increment: number, revision: number) => {
      state.snapshot = views.readSnapshot({
        board_id: "b", runtime_connected: true,
        nodes: [{ id: "ext:alice", label: "Alice", kind: "external", state: "blocked", created_at: "2026-01-01T00:00:00Z",
          can_continue: true, continue_turn_increment }],
        tasks: [{ id: "t", subject: "Fixture task", owner: "ext:alice", status: "blocked", revision }],
      });
      drawer.renderDrawer();
    };
    const requested = () => callServerTool.mock.calls.filter(([tool]) => tool === "team_ui_member_action")
      .map(([, args]) => (args as { extra_turns: number }).extra_turns);
    callServerTool.mockImplementation(async tool => tool === "team_ui_member_action" ? rejectedContinue : { structuredContent: {} });
    return { ctx, documentFocus, button, update, requested };
  }

  function dispatchControl(button: Control, type: string, fields: Record<string, string | boolean | number>) {
    const event = { target: button, ...fields, cancelable: true, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; } };
    button.dispatch(type, event);
    return event;
  }

  function defaultClick(button: Control, detail = 0) {
    if (button.isConnected && !button.disabled) dispatchControl(button, "click", { detail });
  }

  function enter(button: Control, repeat = false, modelDefault = true) {
    const keydown = dispatchControl(button, "keydown", { key: "Enter", code: "Enter", repeat });
    if (modelDefault && !keydown.defaultPrevented) defaultClick(button);
  }

  it.each([50, 3])("ignores held Enter when the focused task-drawer button is rebuilt with +%i", async next => {
    const { ctx, documentFocus, button, update, requested } = drawerContinueFixture();
    update(3, 1);
    const old = button();
    expect(old.textContent).toBe("恢复续跑（+3 轮）");
    old.focus();
    expect(documentFocus.activeElement).toBe(old);
    enter(old);
    await setImmediate();
    expect(requested()).toEqual([3]);
    expect(ctx.showToast).toHaveBeenCalledWith(rejectedContinue.structuredContent.error.message, "error");

    update(next, 2); // A task revision rebuilds the drawer and restores the focused control.
    const current = button();
    expect(current).not.toBe(old);
    expect(old.isConnected).toBe(false);
    expect(documentFocus.activeElement).toBe(current);
    expect(current.textContent).toBe(`恢复续跑（+${next} 轮）`);

    enter(current, true, false); // Dispatching only keydown must not generate a request.
    await setImmediate();
    expect(requested()).toEqual([3]);
    for (let i = 0; i < 2; i++) {
      // Only model the native click if the actual handler did not cancel its default.
      enter(current, true);
      await setImmediate();
    }
    expect(requested(), "holding Enter must not submit another request after focus is restored").toEqual([3]);

    dispatchControl(current, "keyup", { key: "Enter", code: "Enter", repeat: false });
    expect(requested()).toEqual([3]);
    enter(current);
    await setImmediate();
    expect(requested()).toEqual([3, next]);
  });

  it.each(["Space", "pointer", "assistive click"])("still accepts one ordinary task-drawer activation by %s", async input => {
    const { button, update, requested } = drawerContinueFixture();
    update(50, 1);
    const target = button();
    target.focus();
    if (input === "Space") {
      const down = dispatchControl(target, "keydown", { key: " ", code: "Space", repeat: false });
      expect(requested()).toEqual([]);
      const up = dispatchControl(target, "keyup", { key: " ", code: "Space", repeat: false });
      if (!down.defaultPrevented && !up.defaultPrevented) defaultClick(target);
    } else if (input === "pointer") {
      const pointer = { button: 0, pointerId: 1, isPrimary: true };
      dispatchControl(target, "pointerdown", pointer);
      dispatchControl(target, "pointerup", pointer);
      defaultClick(target, 1);
    } else {
      defaultClick(target); // No preceding key or pointer event.
    }
    await setImmediate();
    expect(requested()).toEqual([50]);
  });

  it("offers a text-only copy action for valid, deduplicated relative artifacts and omits empty sections", async () => {
    const { views, state, ctx, control, copy } = mount();
    const path = ".agent-team/artifacts/b/a & b.md";
    const task = { id: "t", subject: "检查" };
    state.surface = "main";
    const project = (artifact_paths: string[]) => views.readSnapshot({ tasks: [{ ...task, artifact_paths }] });
    state.snapshot = project([path, path, "../leak", "C:\\leak", "/leak", "r/../x", "x\ny", "x".repeat(241)]);
    const drawer = views.createDrawerView(ctx, {});
    const panel = control("drawerPanel");
    drawer.renderDrawer();
    expect(panel.text).toContain("关联产物");
    const links = panel.querySelectorAll(".artifact-path");
    expect(links.map(link => link.textContent)).toEqual([path]);
    links[0]!.fire("click");
    expect(copy).toHaveBeenCalledWith(path);
    await setImmediate();
    expect(ctx.showToast).toHaveBeenCalledWith("已复制相对产物路径。", "ok");
    state.snapshot = project([]);
    drawer.renderDrawer();
    expect(panel.text).not.toContain("关联产物");
    expect(project(Array.from({ length: 9 }, (_, i) => `${i}.md`)).tasks[0]?.artifact_paths).toHaveLength(8);
  });

  it("formats the artifact path using the workspace root separator", () => {
    const { views: { formatArtifactCopyPath: format } } = mount();
    expect(format("docs/report.md", "/ws", "relative")).toEqual({ text: "docs/report.md", isAbsolute: false });
    for (const root of [undefined, "", "  "]) {
      expect(format("docs/report.md", root, "absolute")).toEqual({ text: "docs/report.md", isAbsolute: false });
    }
    expect(format("docs\\report.md", "/ws///", "absolute")).toEqual({ text: "/ws/docs/report.md", isAbsolute: true });
    expect(format("docs/report.md", "/", "absolute")).toEqual({ text: "/docs/report.md", isAbsolute: true });
    expect(format("docs/report.md", "C:/ws/\\/", "absolute")).toEqual({ text: "C:\\ws\\docs\\report.md", isAbsolute: true });
    expect(format("docs/report.md", "D:\\", "absolute")).toEqual({ text: "D:\\docs\\report.md", isAbsolute: true });
    expect(format("docs/report.md", "\\\\server\\share\\", "absolute")).toEqual({ text: "\\\\server\\share\\docs\\report.md", isAbsolute: true });
  });

  it("temporarily inverts the copy preference on Shift+click and reports the actual format", async () => {
    const { views, state, ctx, control, copy } = mount();
    const path = "reports/status.md";
    state.surface = "main";
    state.snapshot = views.readSnapshot({ tasks: [{ id: "t", subject: "检查", artifact_paths: [path] }] });
    const drawer = views.createDrawerView(ctx, {});
    drawer.renderDrawer();
    const button = control("drawerPanel").querySelector(".artifact-path")!;
    const click = async (shiftKey: boolean, expectedPath: string, toast: string, tone = "ok") => {
      copy.mockClear();
      ctx.showToast.mockClear();
      dispatchControl(button, "click", { shiftKey });
      await setImmediate();
      expect(copy).toHaveBeenCalledExactlyOnceWith(expectedPath);
      expect(ctx.showToast).toHaveBeenCalledExactlyOnceWith(toast, tone);
    };
    expect(button.title).toBe(`点击复制相对路径，Shift+点击复制完整路径：${path}`);
    expect(button.getAttribute("aria-label")).toBe(button.title);
    await click(true, `/workspace/${path}`, "已复制完整产物路径。");
    await click(false, path, "已复制相对产物路径。");
    state.artifactPathCopyMode = "absolute";
    drawer.refreshDrawerLocale();
    expect(button.title).toBe(`点击复制完整路径，Shift+点击复制相对路径：${path}`);
    expect(button.getAttribute("aria-label")).toBe(button.title);
    await click(true, path, "已复制相对产物路径。");
    await click(false, `/workspace/${path}`, "已复制完整产物路径。");
    views.setLocale("en");
    drawer.refreshDrawerLocale();
    expect(button.title).toBe(`Click to copy the full path; Shift+click to copy the relative path: ${path}`);
    expect(button.getAttribute("aria-label")).toBe(button.title);
    await click(false, `/workspace/${path}`, "Full artifact path copied.");
    views.setLocale("zh-CN");
    state.workspaceRoot = "";
    drawer.refreshDrawerLocale();
    expect(button.title).toBe(`点击复制相对路径：${path}`);
    await click(false, path, "已复制相对产物路径。");
    copy.mockRejectedValueOnce(new Error("Clipboard denied"));
    await click(true, path, "复制失败，请手动复制路径。", "error");
  });

  it.each(["success", "failure", "relay", "reconnected"])("does not overwrite the next composer draft after %s", async mode => {
    const { views, state, ctx, control, callServerTool } = mount();
    const relay = mode === "relay";
    state.snapshot = views.readSnapshot({
      nodes: [{ id: "n", kind: relay ? "native" : "external", label: "队友", can_message: true }],
    });
    const send = deferred();
    callServerTool.mockReturnValueOnce(send.promise);
    views.createMemberView(ctx, {}).renderMemberView();
    const actions = control("memberActions");
    const input = actions.querySelector("textarea")!;
    input.value = "first";
    input.fire("input");
    actions.querySelector(relay ? ".btn-ghost" : ".btn-gold")!.fire("click");
    expect(callServerTool).toHaveBeenCalledTimes(1);
    input.value = "second";
    input.fire("input");
    if (mode === "reconnected") {
      // Sidecar reuses the same token after returning to this board; versions can collide.
      state.draftVersions = { n: 2 };
    }
    send.resolve({ isError: mode === "failure" || mode === "reconnected" });
    // The browser bundle and the mock promises live in different VM realms.
    await setImmediate();
    if (mode === "reconnected") expect(ctx.showToast).not.toHaveBeenCalled();
    else expect(ctx.showToast).toHaveBeenCalledWith(expect.any(String), mode === "failure" ? "error" : "ok");
    expect(input.value).toBe("second");
    expect((relay ? state.relayDrafts : state.drafts).n).toBe("second");
  });
});
