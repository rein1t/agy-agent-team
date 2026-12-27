import { resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { Script } from "node:vm";
import { build } from "esbuild";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { UiSnapshot } from "../src/ui/contract.js";

// Use the browser bundle in the same small VM-based DOM harness as the other chrome tests.
class TestDocument {
  readonly body = new Control("body", this);
  readonly documentElement = new Control("html", this);
  readonly hidden = true;
  activeElement: Control | null = null;
  private readonly handlers = new Map<string, Array<(event: TestEvent) => void>>();

  createElement(tag: string) { return new Control(tag, this); }
  createDocumentFragment() { return this.createElement("fragment"); }
  getElementById(id: string) { return this.body.find(node => node.id === id)[0] ?? null; }
  addEventListener(name: string, fn: (event: TestEvent) => void) {
    const handlers = this.handlers.get(name) ?? [];
    handlers.push(fn);
    this.handlers.set(name, handlers);
  }
  fire(name: string, target: Control, key?: string) {
    const event = { key, target, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    for (const fn of this.handlers.get(name) ?? []) fn(event);
    return event;
  }
}

type TestEvent = { key?: string; target: Control; defaultPrevented: boolean; preventDefault(): void };

class Control {
  readonly dataset: Record<string, string> = {};
  readonly handlers = new Map<string, () => void>();
  readonly attributes = new Map<string, string>();
  readonly style = { setProperty() {} };
  parent?: Control;
  id = "";
  className = "";
  hidden = false;
  inert = false;
  scrollTop = 0;
  children: Control[] = [];
  textContent = "";
  type = "";
  value = "";
  readOnly = false;
  selected = false;
  writes = 0;
  constructor(readonly tag: string, readonly doc: TestDocument) {}
  get childElementCount() { return this.children.length; }
  get isConnected(): boolean { return this === this.doc.body || this.parent?.isConnected === true; }
  get text(): string { return [this.textContent, ...this.children.map(child => child.text)].join(" "); }
  setAttribute(key: string, value: string) { this.attributes.set(key, value); }
  getAttribute(key: string) { return this.attributes.get(key) ?? null; }
  removeAttribute(key: string) { this.attributes.delete(key); }
  contains(node: Control): boolean { return node === this || this.children.some(child => child.contains(node)); }
  focus() { if (this.isConnected) this.doc.activeElement = this; }
  select() { this.selected = true; }
  remove() {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter(child => child !== this);
    delete this.parent;
    if (this.doc.activeElement && this.contains(this.doc.activeElement)) this.doc.activeElement = this.doc.body;
  }
  append(...nodes: Control[]) {
    for (const node of nodes) {
      if (node.tag === "fragment") { this.append(...node.children); continue; }
      node.remove();
      node.parent = this;
      this.children.push(node);
    }
  }
  replaceChildren(...nodes: Control[]) {
    this.writes++;
    for (const child of this.children) child.remove();
    this.append(...nodes);
    this.scrollTop = 0;
  }
  addEventListener(name: string, fn: () => void) { this.handlers.set(name, fn); }
  click() { this.handlers.get("click")?.(); }
  find(predicate: (node: Control) => boolean): Control[] {
    return this.children.flatMap(child => [...(predicate(child) ? [child] : []), ...child.find(predicate)]);
  }
  byClass(name: string) { return this.find(node => node.className.split(" ").includes(name)); }
}

type ChromeMethods = {
  setStatsPopoverOpen(open: boolean): void;
  setBoardMenu(open: boolean): void;
  setWorkspaceMenu(open: boolean): void;
  updateHeader(): void;
};
type Views = {
  createChromeView(ctx: unknown, actions: unknown): ChromeMethods;
  readSnapshot(data: unknown): UiSnapshot;
  setLocale(locale: "en" | "zh-CN"): void;
};

let script: Script;
beforeAll(async () => {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: resolve(import.meta.dirname, "../ui"),
      contents: ["snapshot-reader", "chrome-view", "i18n/index"].map(name => `export * from "./${name}.ts";`).join("\n"),
    },
    platform: "browser", target: "es2022", bundle: true, globalName: "Views", format: "iife", write: false,
  });
  script = new Script(outputFiles[0]!.text + "\nViews;");
});

function mount() {
  const doc = new TestDocument();
  const clipboard = vi.fn(async (_text: string) => {});
  const views = script.runInNewContext({
    document: doc, HTMLElement: Control, Node: Control,
    navigator: { clipboard: { writeText: clipboard } },
    window: { matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {} },
  }) as Views;
  views.setLocale("en");
  const fields = new Map<string, Control>();
  const control = (name: string) => {
    if (!fields.has(name)) {
      const field = doc.createElement("div");
      field.hidden = name.endsWith("Menu") || name === "statsPopover";
      fields.set(name, field);
      doc.body.append(field);
    }
    return fields.get(name)!;
  };
  const elements = new Proxy({}, { get: (_, name: string) => control(name) });
  const trigger = doc.createElement("button");
  trigger.id = "summary-trigger";
  trigger.hidden = true;
  trigger.setAttribute("aria-expanded", "false");
  const menu = control("summaryMenu");
  menu.id = "summary-menu";
  doc.body.append(trigger);
  const state = {
    token: "test-view", boardId: "board", workspaceRoot: "/workspace", destroyed: false,
    snapshot: null as UiSnapshot | null, statusKind: "none", statsPopoverOpen: false,
    boards: [], workspaces: [{ workspace_root: "/workspace", label: "Workspace" }, { workspace_root: "/other", label: "Other" }],
  };
  const callServerTool = vi.fn<(...args: unknown[]) => Promise<unknown>>();
  const showToast = vi.fn();
  const focusMember = vi.fn();
  const chrome = views.createChromeView({ state, elements, callServerTool, showToast }, { focusMember, connectionLocked: () => false });
  return { chrome, state, views, control, doc, trigger, menu, clipboard, callServerTool, showToast, focusMember };
}

const usage = (input_tokens: number, output_tokens = 0, cache_read_tokens?: number) => ({ input_tokens, output_tokens, cache_read_tokens });
const members = [
  { id: "native", label: "Native", kind: "native", cost_usd: 0, usage: usage(0) },
  { id: "external-idle", label: "External idle", kind: "external" },
  { id: "unknown-small", label: "Unknown small", usage: usage(30), cost_partial: true },
  { id: "unknown-large", label: "Unknown large", usage: usage(6000, 1000) },
  { id: "lead", label: "Lead", kind: "lead" },
  { id: "known-zero", label: "Priced free", usage: usage(100), cost_usd: 0 },
  { id: "paid-small", label: "Paid small", usage: usage(1200, 300), cost_usd: 1 },
  { id: "paid-big", label: "Paid big", usage: usage(40, 10, 60), cost_usd: 3, cost_partial: true,
    state: "coding", model_alias: "Model alias", model_name: "Raw model" },
  { id: "paid-no-tokens", label: "Paid no tokens", cost_usd: 1, model_name: "Fallback model" },
];

function bindMembers(ui: ReturnType<typeof mount>) {
  ui.state.snapshot = ui.views.readSnapshot({ board_id: ui.state.boardId,
    nodes: members.map(node => ({ state: "idle", kind: "external", ...node })),
    totals: { total_tokens: 8680, by_model: [{ alias: "model", total_tokens: 8680, share_pct: 100 }] },
  });
  ui.chrome.updateHeader();
}

const firstSix = ["paid-big", "paid-small", "paid-no-tokens", "known-zero", "unknown-large", "unknown-small"];

describe("v1.3 stats member breakdown", () => {
  it("ranks priced and unpriced usage, displays details, expands six rows, and focuses the selected member", () => {
    const ui = mount();
    bindMembers(ui);
    ui.chrome.setStatsPopoverOpen(true);
    const panel = ui.control("statsPopover");
    const rows = () => panel.byClass("stats-member-row");
    const ids = () => rows().map(row => row.dataset.memberId);
    const toggle = () => panel.byClass("stats-member-toggle")[0]!;
    const cost = (id: string) => rows().find(row => row.dataset.memberId === id)?.byClass("stats-member-cost")[0]?.textContent;
    expect(panel.text).toContain("Per-Member Breakdown");
    expect(ids()).toEqual(firstSix);
    expect(rows().every(row => row.tag === "button" && row.type === "button")).toBe(true);
    expect(rows()[0]!.text).toContain("Paid big");
    expect(rows()[0]!.text).toContain("Model alias");
    expect(rows()[0]!.text).not.toContain("Raw model");
    expect(rows()[0]!.byClass("stats-member-status")[0]!.dataset.state).toBe("coding");
    expect(rows()[0]!.text).toContain("Cache hit rate: 60.0%");
    expect(rows()[2]!.text).toContain("Fallback model");
    expect(rows()[4]!.text).toContain("7.0k tokens");
    expect(cost("paid-big")).toBe("Known Cost (Partial) $3.00");
    expect(cost("known-zero")).toBe("$0.00");
    expect(cost("unknown-large")).toBe("Unknown Cost");
    expect(cost("unknown-small")).toBe("Unknown Cost");
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    toggle().click();
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(ids()).toEqual([...firstSix, "external-idle", "lead", "native"]);
    expect(cost("lead")).toBe("Host built-in / Unbilled");
    expect(cost("native")).toBe("Host built-in / Unbilled");
    expect(cost("external-idle")).toBe("Unbilled");
    toggle().click();
    expect(ids()).toEqual(firstSix);
    rows()[1]!.click();
    expect(ui.focusMember).toHaveBeenCalledExactlyOnceWith("paid-small");
    expect(panel.hidden).toBe(true);
    expect(ui.state.statsPopoverOpen).toBe(false);
  });

  it("does not rewrite identical snapshots and restores scroll and focus after model or member updates", () => {
    const ui = mount();
    bindMembers(ui);
    ui.chrome.setStatsPopoverOpen(true);
    const panel = ui.control("statsPopover");
    const current = (cls: string) => panel.byClass(cls)[0]!;
    for (const cls of ["stats-model-toggle", "stats-member-toggle", "stats-member-row"]) {
      const original = current(cls);
      original.focus();
      panel.scrollTop = 42;
      const writes = panel.writes;
      ui.state.snapshot = structuredClone(ui.state.snapshot!);
      ui.chrome.updateHeader();
      expect(panel.writes).toBe(writes);
      expect(ui.doc.activeElement).toBe(original);
      ui.state.snapshot.nodes.find(node => node.id === "paid-big")!.label += "!";
      ui.chrome.updateHeader();
      expect(panel.writes).toBe(writes + 1);
      expect(ui.doc.activeElement).toBe(current(cls));
      expect(ui.doc.activeElement).not.toBe(original);
      expect(panel.scrollTop).toBe(42);
    }
    current("stats-member-toggle").focus();
    current("stats-member-toggle").click();
    expect(ui.doc.activeElement).toBe(current("stats-member-toggle"));
    expect(panel.scrollTop).toBe(42);
    expect(panel.byClass("stats-member-row")).toHaveLength(9);
    ui.state.boardId = "other";
    ui.chrome.updateHeader();
    expect(panel.byClass("stats-member-row")).toHaveLength(6);
    ui.state.boardId = "board";
    ui.state.token = "another-view";
    ui.chrome.updateHeader();
    expect(panel.byClass("stats-member-row")).toHaveLength(9);
    ui.state.workspaceRoot = "/other";
    ui.chrome.updateHeader();
    expect(panel.byClass("stats-member-row")).toHaveLength(6);
  });
});

describe("v1.3 board summary export", () => {
  it("only exposes export for a bound board and dismisses on Escape, outside pointerdown, and other menus in either direction", () => {
    const ui = mount();
    const { trigger, menu, chrome, doc, control } = ui;
    expect(trigger.hidden).toBe(true);
    bindMembers(ui);
    expect(trigger.hidden).toBe(false);
    trigger.click();
    expect(menu.hidden).toBe(false);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(doc.activeElement).toBe(menu.children[0]);
    doc.fire("pointerdown", menu.children[0]!);
    expect(menu.hidden).toBe(false);
    expect(doc.fire("keydown", menu.children[0]!, "Escape").defaultPrevented).toBe(true);
    expect(menu.hidden).toBe(true);
    expect(doc.activeElement).toBe(trigger);
    trigger.click();
    doc.fire("pointerdown", doc.body);
    expect(menu.hidden).toBe(true);
    trigger.click();
    doc.fire("click", doc.body);
    expect(menu.hidden).toBe(true);
    for (const [open, otherMenu] of [
      [chrome.setBoardMenu, control("boardMenu")],
      [chrome.setWorkspaceMenu, control("workspaceMenu")],
      [chrome.setStatsPopoverOpen, control("statsPopover")],
    ] as const) {
      trigger.click();
      open(true);
      expect(menu.hidden).toBe(true);
      expect(otherMenu.hidden).toBe(false);
      trigger.click();
      expect(otherMenu.hidden).toBe(true);
      expect(menu.hidden).toBe(false);
      trigger.click();
      expect(menu.hidden).toBe(true);
    }
    trigger.click();
    ui.state.boardId = "";
    chrome.updateHeader();
    expect(menu.hidden).toBe(true);
    expect(trigger.hidden).toBe(true);
    ui.state.boardId = "board";
    ui.state.token = "";
    chrome.updateHeader();
    expect(trigger.hidden).toBe(true);
  });

  it("copies both formats using the current locale and announces success or truncation", async () => {
    const ui = mount();
    bindMembers(ui);
    ui.callServerTool.mockResolvedValueOnce({ structuredContent: { markdown: "# Handover" } });
    ui.trigger.click();
    expect(ui.menu.children[0]!.textContent).toBe("Copy handover summary");
    ui.menu.children[0]!.click();
    await setImmediate();
    expect(ui.callServerTool).toHaveBeenNthCalledWith(1, "team_ui_board_summary", { view_token: "test-view", format: "handover", locale: "en" });
    expect(ui.clipboard).toHaveBeenNthCalledWith(1, "# Handover");
    expect(ui.showToast).toHaveBeenNthCalledWith(1, "Copied to clipboard.", "ok");
    expect(ui.menu.hidden).toBe(true);
    ui.views.setLocale("zh-CN");
    ui.callServerTool.mockResolvedValueOnce({ content: [{ type: "text", text: JSON.stringify({ markdown: "# PR", truncated: true }) }] });
    ui.trigger.click();
    expect(ui.menu.children[1]!.textContent).toBe("复制 PR 描述");
    ui.menu.children[1]!.click();
    await setImmediate();
    expect(ui.callServerTool).toHaveBeenNthCalledWith(2, "team_ui_board_summary", { view_token: "test-view", format: "pr", locale: "zh-CN" });
    expect(ui.clipboard).toHaveBeenNthCalledWith(2, "# PR");
    expect(ui.showToast).toHaveBeenNthCalledWith(2, expect.stringContaining("截断"), "ok");
    expect(ui.menu.hidden).toBe(true);
  });

  it("offers read-only manual copying and clears the Markdown when dismissed", async () => {
    const ui = mount();
    bindMembers(ui);
    ui.clipboard.mockRejectedValueOnce(new Error("Clipboard denied"));
    const markdown = "# Handover\n<b>Literal Markdown</b>";
    ui.callServerTool.mockResolvedValueOnce({ structuredContent: { markdown } });
    ui.trigger.click();
    ui.menu.children[0]!.click();
    await setImmediate();
    expect(ui.menu.hidden).toBe(false);
    const area = ui.menu.find(node => node.tag === "textarea")[0]!;
    expect(area.readOnly).toBe(true);
    expect(area.value).toBe(markdown);
    expect(ui.doc.activeElement).toBe(area);
    expect(area.selected).toBe(true);
    expect(ui.showToast).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("copy the Markdown manually"), "info");
    area.selected = false;
    ui.menu.find(node => node.textContent === "Select all")[0]!.click();
    expect(area.selected).toBe(true);
    ui.menu.find(node => node.textContent === "Close")[0]!.click();
    expect(ui.menu.hidden).toBe(true);
    expect(ui.menu.children).toHaveLength(0);
    expect(ui.doc.activeElement).toBe(ui.trigger);
  });

  it("reports RPC errors and missing Markdown without copying, and ignores late responses after disconnecting", async () => {
    const ui = mount();
    bindMembers(ui);
    ui.callServerTool.mockRejectedValueOnce(new Error("RPC failed"))
      .mockResolvedValueOnce({ isError: true, structuredContent: { markdown: "not a successful response" } })
      .mockResolvedValueOnce({ structuredContent: {} });
    ui.trigger.click();
    for (let i = 0; i < 3; i++) {
      ui.menu.children[0]!.click();
      await setImmediate();
      expect(ui.showToast).toHaveBeenNthCalledWith(i + 1, "Could not export the board summary. Try again.", "error");
    }
    expect(ui.clipboard).not.toHaveBeenCalled();
    let resolveReply!: (reply: unknown) => void;
    ui.callServerTool.mockImplementationOnce(() => new Promise(resolve => { resolveReply = resolve; }));
    ui.menu.children[0]!.click();
    ui.state.token = "";
    ui.chrome.updateHeader();
    resolveReply({ structuredContent: { markdown: "stale" } });
    await setImmediate();
    expect(ui.menu.hidden).toBe(true);
    expect(ui.showToast).toHaveBeenCalledTimes(3);
    expect(ui.clipboard).not.toHaveBeenCalled();
  });
});
