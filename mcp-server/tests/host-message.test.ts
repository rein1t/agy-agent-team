/**
 * OBS-11: the three quick "send to Lead" buttons share sendHostMessage().
 * The real browser modules run from an esbuild in-memory bundle in a vm with a tiny DOM.
 * Button tests simulate the SDK boundary; the initialize test uses the real MCP Apps
 * SDK over an in-memory transport. Neither uses a browser, real host, network, or Git.
 */
import { resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { Script } from "node:vm";
import { App, PostMessageTransport } from "@modelcontextprotocol/ext-apps";
import { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { build } from "esbuild";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { UiNode, UiTask } from "../src/ui/contract.js";

const ERROR_TEXT = "宿主连接不可用，无法联系 lead。";
const UNAVAILABLE_TEXT = "当前视图不能向对话发送消息。请在对话中手动联系 Lead。";

// Only what these clicks touch. Listeners are arrays, as in the DOM, so duplicate
// registrations would fire twice and fail the single-send assertions.
class Control {
  readonly dataset: Record<string, string> = {};
  readonly attrs = new Map<string, string>();
  readonly listeners = new Map<string, Array<() => void>>();
  readonly style = { setProperty(_name: string, _value: string) {} };
  children: Control[] = [];
  className = "";
  id = "";
  hidden = false;
  disabled = false;
  textContent = "";
  replaceCalls = 0;
  parent?: Control;
  constructor(readonly tag = "div") {}
  get childElementCount() { return this.children.length; }
  get text(): string { return this.textContent + this.children.map(c => c.text).join(""); }
  readonly classList = {
    contains: (name: string) => this.className.split(" ").includes(name),
    add: (...names: string[]) => { this.className += " " + names.join(" "); },
    remove: (...names: string[]) => { this.className = this.className.split(" ").filter(c => !names.includes(c)).join(" "); },
    toggle: (name: string, on: boolean) => {
      this.className = this.className.split(" ").filter(c => c !== name).join(" ");
      if (on) this.classList.add(name);
    },
  };
  append(...items: Control[]) { for (const item of items) { item.parent = this; this.children.push(item); } }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); this.parent = undefined; }
  replaceChildren(...items: Control[]) { this.replaceCalls += 1; this.textContent = ""; this.children = []; this.append(...items); }
  setAttribute(name: string, value: string) { this.attrs.set(name, String(value)); if (name === "id") this.id = String(value); }
  removeAttribute(name: string) { this.attrs.delete(name); }
  toggleAttribute(name: string, on?: boolean) { if (on ?? !this.attrs.has(name)) this.attrs.set(name, ""); else this.attrs.delete(name); }
  addEventListener(name: string, listener: () => void) { this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]); }
  click() { if (!this.disabled) for (const listener of this.listeners.get("click") ?? []) listener(); }
  querySelectorAll(sel: string): Control[] {
    return this.children.flatMap(child => [
      ...(child.tag === sel || (sel.startsWith(".") && child.classList.contains(sel.slice(1))) ? [child] : []),
      ...child.querySelectorAll(sel),
    ]);
  }
  querySelector(sel: string) { return this.querySelectorAll(sel)[0]; }
}

type ViewContext = {
  app: unknown;
  state: {
    statusKind: "none" | "loading" | "needs_selection" | "error";
    drawerOpen: boolean;
    selectedTaskId: string | null;
    snapshot: { nodes: UiNode[]; tasks: UiTask[]; runtime_connected: boolean } | null;
  };
  elements: { statusLayer: Control; drawerPanel: Control; toast: Control; live: Control };
  sendHostMessage(text: string): Promise<void>;
};
type Views = {
  createViewContext(): ViewContext;
  createChromeView(ctx: ViewContext, actions: unknown): { renderStatus(): void };
  createDrawerView(ctx: ViewContext, actions: unknown): { renderDrawer(): void };
};

let boardViews: Script;
beforeAll(async () => {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: resolve(import.meta.dirname, "../ui"), loader: "ts",
      contents: [
        'export { createViewContext } from "./view-context.ts";',
        'export { createChromeView } from "./chrome-view.ts";',
        'export { createDrawerView } from "./drawer-view.ts";',
      ].join("\n"),
    },
    bundle: true, write: false, platform: "browser", target: "es2022", format: "iife", globalName: "BoardViews",
    plugins: [{ name: "mcp-app-fixture", setup(plugin) {
      plugin.onResolve({ filter: /^@modelcontextprotocol\/ext-apps$/ }, () => ({ path: "host-app", namespace: "host-app" }));
      plugin.onLoad({ filter: /.*/, namespace: "host-app" }, () => ({ contents: [
        "class SimulatedApp {",
        "  getHostCapabilities() { return globalThis.__host.capabilities; }",
        "  sendMessage(params) { return globalThis.__host.sendMessage(params); }",
        "  updateModelContext(params) { return globalThis.__host.updateModelContext(params); }",
        "}",
        "export const App = globalThis.__appsSdk?.App ?? SimulatedApp;",
        "export const PostMessageTransport = globalThis.__appsSdk?.PostMessageTransport ?? class {};",
      ].join("\n") }));
    } }],
  });
  boardViews = new Script(outputFiles[0]!.text + "\nBoardViews;");
});

function mount(capabilities: Record<string, unknown> | null = { message: { text: {} } }, useRealSdk = false) {
  const nodes = new Map<string, Control>();
  const document = {
    documentElement: new Control("html"),
    createElement: (tag: string) => new Control(tag),
    createElementNS: (_namespace: string, tag: string) => new Control(tag),
    querySelector: (selector: string) => {
      if (!nodes.has(selector)) nodes.set(selector, new Control());
      return nodes.get(selector);
    },
    querySelectorAll: () => [],
  };
  document.documentElement.dataset.navigation = "keyboard"; // reduced motion; no WAAPI/geometry
  const host = { capabilities: capabilities ?? undefined, sendMessage: vi.fn(), updateModelContext: vi.fn() };
  const views = boardViews.runInNewContext({
    document,
    window: {
      innerWidth: 1280,
      location: { protocol: "https:", hostname: "ui.invalid", origin: "https://ui.invalid", pathname: "/", search: "" },
      setTimeout: () => 1, clearTimeout() {},
    },
    __host: host,
    __appsSdk: useRealSdk ? { App, PostMessageTransport } : undefined,
    HTMLElement: Control,
    localStorage: { getItem: () => null },
  }) as Views;
  const ctx = views.createViewContext();
  ctx.elements.toast.hidden = true; // task-board.html ships #toast hidden
  return { views, ctx, host };
}
type Fixture = ReturnType<typeof mount>;

it("advertises the board App version in the real MCP Apps initialize handshake", async () => {
  const { ctx: { app } } = mount(null, true);
  if (!(app instanceof App)) throw new Error("expected the real MCP Apps SDK App");
  // The minimal DOM has no layout; only the SDK's post-handshake resize hook is stubbed.
  vi.spyOn(app, "setupSizeChangedNotifications").mockReturnValue(() => {});
  const hostInfo = { name: "test-mcp-app-host", version: "0.0.0" };
  const host = new AppBridge(null, hostInfo, {});
  const [appWire, hostWire] = InMemoryTransport.createLinkedPair();
  await host.connect(hostWire);
  try {
    await app.connect(appWire);
    // ui/initialize sends appInfo to the host; the response carries separate hostInfo.
    expect(host.getAppVersion()).toMatchObject({ name: "agent-team-task-board", version: "1.3.0" });
    expect(app.getHostVersion()).toEqual(hostInfo);
  } finally {
    await host.close();
  }
});

function clickButton(root: Control, label: string): void {
  const buttons = root.querySelectorAll("button").filter(node => node.textContent === label);
  expect(buttons).toHaveLength(1);
  buttons[0]!.click();
}
function expectSentOnce(fixture: Fixture, text: string): void {
  expect(fixture.host.sendMessage).toHaveBeenCalledTimes(1);
  expect(fixture.host.sendMessage.mock.calls[0]?.[0]).toEqual({ role: "user", content: [{ type: "text", text }] });
}
function expectErrorToast(fixture: Fixture): void {
  const toast = fixture.ctx.elements.toast;
  expect(toast.replaceCalls).toBe(1);
  expect(toast.hidden).toBe(false);
  expect(toast.dataset.tone).toBe("error");
  expect(toast.text).toBe(ERROR_TEXT);
  expect(fixture.ctx.elements.live.text).toBe("");
}
function expectQuiet(fixture: Fixture): void {
  const toast = fixture.ctx.elements.toast;
  expect(toast.replaceCalls).toBe(0);
  expect(toast.hidden).toBe(true);
  expect(toast.dataset.tone).toBeUndefined();
  expect(toast.text).toBe("");
  expect(fixture.ctx.elements.live.text).toBe("");
}

const externalTask: UiTask = {
  id: "T-42", subject: "核对 host 消息 <Lead>", status: "blocked", revision: 7, owner: "ext:worker",
  ready: false, blocked_by: [], write_scopes: ["mcp-server/ui"], has_overlap: false,
};
const externalNode: UiNode = {
  id: "ext:worker", label: "Worker", kind: "external", state: "idle", avatar_key: "worker", task_ids: [externalTask.id], logs: [],
};
const nativeTask: UiTask = { ...externalTask, id: "T-77", subject: "清点原生任务", owner: "native:runner" };
const nativeNode: UiNode = {
  id: "native:runner", label: "原生 Runner", kind: "native", state: "idle", avatar_key: "runner", task_ids: [nativeTask.id], logs: [],
};

function openChrome(fixture: Fixture): Control {
  fixture.ctx.state.statusKind = "needs_selection";
  fixture.views.createChromeView(fixture.ctx, {}).renderStatus();
  return fixture.ctx.elements.statusLayer;
}
function openRecovery(fixture: Fixture, task: UiTask, node: UiNode, runtimeConnected: boolean): Control {
  fixture.ctx.state.drawerOpen = true;
  fixture.ctx.state.selectedTaskId = task.id;
  fixture.ctx.state.snapshot = { nodes: [node], tasks: [task], runtime_connected: runtimeConnected };
  fixture.views.createDrawerView(fixture.ctx, {}).renderDrawer();
  return fixture.ctx.elements.drawerPanel;
}

const buttons: Array<{ name: string; label: string; text: string; open(fixture: Fixture): Control }> = [
  { name: "chrome · 请 Lead 打开", label: "请 Lead 打开",
    text: "请确认项目及看板，并用明确的 workspace_root 和 board_id 调用 team_ui_open。", open: openChrome },
  { name: "drawer · 请 Lead 换模型重试", label: "请 Lead 换模型重试",
    text: "请为任务 T-42（核对 host 消息 <Lead>）换模型重试。", open: f => openRecovery(f, externalTask, externalNode, false) },
  { name: "drawer · 发给 Lead 处理", label: "发给 Lead 处理",
    text: "请处理任务 T-77（清点原生任务）。", open: f => openRecovery(f, nativeTask, nativeNode, true) },
];
const buttonRuns = buttons.flatMap(entry => [
  { ...entry, name: `${entry.name} · rejection`, reply: { isError: true }, rejected: true },
  { ...entry, name: `${entry.name} · success`, reply: {}, rejected: false },
]);
describe("OBS-11 quick host-message buttons", () => {
  it.each(buttonRuns)("$name", async ({ label, text, open, reply, rejected }) => {
    const fixture = mount();
    fixture.host.sendMessage.mockResolvedValue(reply);
    const root = open(fixture);
    expect(fixture.host.sendMessage).not.toHaveBeenCalled();
    expectQuiet(fixture);
    clickButton(root, label);
    await setImmediate();
    expectSentOnce(fixture, text);
    if (rejected) expectErrorToast(fixture); else expectQuiet(fixture);
  });

  it.each(buttons)("$name is disabled outside a conversation", async ({ label, open }) => {
    const fixture = mount({ serverTools: {} });
    const root = open(fixture);
    expect(root.text).toContain(UNAVAILABLE_TEXT);
    const button = root.querySelectorAll("button").find(node => node.textContent === label);
    expect(button?.disabled).toBe(true);
    clickButton(root, label);
    await setImmediate();
    expect(fixture.host.sendMessage).not.toHaveBeenCalled();
    expect(fixture.host.updateModelContext).not.toHaveBeenCalled();
    expectQuiet(fixture);
  });

  it("allows a local retry of board discovery without messaging Lead", () => {
    const fixture = mount({ serverTools: {} });
    const recoverBoard = vi.fn();
    fixture.ctx.state.statusKind = "needs_selection";
    fixture.views.createChromeView(fixture.ctx, { recoverBoard }).renderStatus();
    clickButton(fixture.ctx.elements.statusLayer, "重试");
    expect(recoverBoard).toHaveBeenCalledOnce();
    expect(fixture.host.sendMessage).not.toHaveBeenCalled();
  });
});

const mcpCases: Array<{ name: string; send: () => Promise<unknown>; rejected: boolean }> = [
  { name: "resolved { isError: true }", send: () => Promise.resolve({ isError: true }), rejected: true },
  { name: "synchronous throw", send: () => { throw new Error("host offline"); }, rejected: true },
  { name: "rejected promise", send: () => Promise.reject(new Error("host offline")), rejected: true },
  { name: "{}", send: () => Promise.resolve({}), rejected: false },
  { name: "{ isError: false }", send: () => Promise.resolve({ isError: false }), rejected: false },
  { name: "undefined (runtime-compatible empty return)", send: () => Promise.resolve(undefined), rejected: false },
];
describe("OBS-11 shared sendHostMessage", () => {
  it.each(mcpCases)("MCP $name", async ({ send, rejected }) => {
    const fixture = mount();
    fixture.host.sendMessage.mockImplementation(send);
    const text = "  请调用 team_ui_open 打开任务看板。\n";
    await expect(fixture.ctx.sendHostMessage(text)).resolves.toBeUndefined();
    expectSentOnce(fixture, text);
    if (rejected) expectErrorToast(fixture); else expectQuiet(fixture);
  });

  it.each([
    { name: "no SDK handshake", capabilities: null },
    { name: "no message capability", capabilities: { serverTools: {} } },
    { name: "context updates only", capabilities: { updateModelContext: { text: {} } } },
    { name: "message without text", capabilities: { message: { image: {} } } },
    { name: "empty message modalities", capabilities: { message: {} } },
  ])("declines $name without attempting a protocol request", async ({ capabilities }) => {
    const fixture = mount(capabilities);
    await fixture.ctx.sendHostMessage("不应发送");
    expect(fixture.host.sendMessage).not.toHaveBeenCalled();
    expect(fixture.host.updateModelContext).not.toHaveBeenCalled();
    expect(fixture.ctx.elements.toast.text).toBe(UNAVAILABLE_TEXT);
  });
});
