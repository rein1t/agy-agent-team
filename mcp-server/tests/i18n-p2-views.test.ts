import { resolve } from "node:path";
import { Script } from "node:vm";
import { build } from "esbuild";
import { beforeAll, describe, expect, it, vi } from "vitest";

// Bundle browser modules together so every view shares one locale store. Do not
// import them as TS modules: the server build intentionally has no DOM lib.
class ElementStub {
  readonly children: ElementStub[] = [];
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, () => void>();
  readonly style = Object.assign({}, { setProperty() {}, removeProperty() {} });
  className = "";
  value = "";
  title = "";
  hidden = false;
  disabled = false;
  scrollTop = 0;
  scrollLeft = 0;
  scrollHeight = 0;
  clientHeight = 0;
  namespaceURI = "http://www.w3.org/2000/svg";
  isConnected = true;
  parentElement: ElementStub | null = null;
  private ownText = "";
  constructor(readonly tag: string) {}
  get tagName() { return this.tag.toUpperCase(); }
  get classList() {
    const has = (name: string) => this.className.split(/\s+/).includes(name);
    return { contains: has, add: (...names: string[]) => this.className += ` ${names.join(" ")}`,
      remove: (...names: string[]) => this.className = this.className.split(/\s+/).filter(n => !names.includes(n)).join(" "),
      toggle: (name: string, on = !has(name)) => { if (on && !has(name)) this.className += ` ${name}`; else if (!on) this.className = this.className.split(/\s+/).filter(n => n !== name).join(" "); return on; } };
  }
  get textContent(): string { return this.ownText + this.children.map(c => c.textContent).join(""); }
  set textContent(value: string) { this.replaceChildren(); this.ownText = value; }
  get childElementCount(): number { return this.children.length; }
  get firstChild(): ElementStub | null { return this.children[0] ?? null; }
  get firstElementChild(): ElementStub | null { return this.children[0] ?? null; }
  setAttribute(name: string, value: string) { this.attributes.set(name, String(value)); }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  removeAttribute(name: string) { this.attributes.delete(name); }
  hasAttribute(name: string) { return this.attributes.has(name); }
  toggleAttribute(name: string, on = !this.hasAttribute(name)): boolean { if (on) this.setAttribute(name, ""); else this.removeAttribute(name); return on; }
  insertBefore(node: ElementStub, next: ElementStub | null) {
    if (node === next) return;
    node.remove(); const index = next ? this.children.indexOf(next) : this.children.length;
    this.children.splice(index, 0, node); node.parentElement = this;
  }
  append(...nodes: ElementStub[]) {
    for (const child of nodes) {
      if (child.tag === "#fragment") { this.append(...[...child.children]); continue; }
      child.remove(); this.children.push(child); child.parentElement = this;
    }
  }
  replaceChildren(...nodes: ElementStub[]) { for (const child of [...this.children]) child.remove(); this.ownText = ""; this.append(...nodes); }
  remove() { const children = this.parentElement?.children; if (children) children.splice(children.indexOf(this), 1); this.parentElement = null; }
  addEventListener(type: string, fn: () => void) { this.listeners.set(type, fn); }
  removeEventListener(type: string) { this.listeners.delete(type); }
  click() { if (!this.disabled) this.listeners.get("click")?.(); }
  focus() {}
  scrollTo(options: { top?: number }) { if (options.top !== undefined) this.scrollTop = options.top; }
  querySelectorAll(selector: string): ElementStub[] {
    const matches = (node: ElementStub, part: string) => part.startsWith(".") ? node.classList.contains(part.slice(1))
      : part.startsWith("[") ? node.hasAttribute(part.slice(1, -1)) : node.tag === part;
    return this.children.flatMap(node => [...(selector.split(",").some(part => matches(node, part.trim())) ? [node] : []), ...node.querySelectorAll(selector)]);
  }
  contains(node: ElementStub): boolean { return node === this || this.children.some(child => child.contains(node)); }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
}

type Reader = { element: ElementStub; refreshLocale(): void; destroy(): void };
interface Views {
  setLocale(locale: "zh-CN" | "en"): void;
  t(key: string, params?: object): string;
  readSnapshot(raw: unknown): { nodes: Array<Record<string, unknown>>; tasks: Array<Record<string, unknown>>; events: Array<{ label: string }> };
  readAvatarAsset(raw: unknown): { label: string } | null;
  topologySubtitle(node: unknown): string;
  activityEventLabel(event: unknown): string;
  backendMessage(value: unknown, fallback?: string): string;
  hostMessageUnavailable(): string;
  retrySectionTitle(): string;
  RETRY_SECTION_TITLE: string;
  reviewSourceLabel(source: unknown): string | null;
  readConnectionDiagnosticError(payload: unknown): Error;
  connectionDiagnosticFeedback(error: Error): string;
  continuationExplanation(node: unknown, connected: boolean): string[];
  buildRuntimePolicyPreview(scope: string, draft: unknown): { heading: string; roles: Array<{ key: string; text: string }> };
  createTranscriptView(options: unknown): Reader & { setTab(tab: string): void };
  createDiffView(payload: unknown, options?: unknown): Reader & { setPayload(payload: unknown): void };
  createDrawerView(ctx: unknown, actions: unknown): { renderDrawer(): void; refreshDrawerLocale(): void };
  createMemberView(ctx: unknown, actions: unknown): { renderMemberView(): void; refreshMemberLocale(): void };
  createManualWorktreeControls(ctx: unknown, task: unknown): ElementStub;
  refreshReaderCopy(node: ElementStub): void;
  renderMarkdown(value: string, options?: unknown): ElementStub;
  readingToggle(expanded: boolean, onClick: () => void): ElementStub;
  updateReadingToggle(node: ElementStub, expanded: boolean): void;
}

let script: Script;
beforeAll(async () => {
  const { outputFiles } = await build({
    stdin: { resolveDir: resolve(import.meta.dirname, "../ui"), contents: ["i18n/index", "snapshot-reader", "avatar-view", "activity-view", "topology", "host-transport", "review-sections", "retry-copy", "connection-diagnostic", "continuation-explanation", "runtime-policy-preview", "transcript", "diff-view", "drawer-view", "member-view", "markdown", "reading-mode", "worktree-controls"].map(name => `export * from "./${name}.ts";`).join("\n") },
    platform: "browser", target: "es2022", bundle: true, globalName: "Views", format: "iife", write: false,
  });
  script = new Script(outputFiles[0]!.text + "\nViews;");
});

function setup() {
  const document = {
    createElement: (tag: string) => new ElementStub(tag),
    createElementNS: (_ns: string, tag: string) => new ElementStub(tag),
    createDocumentFragment: () => new ElementStub("#fragment"),
    createTextNode: (text: string) => Object.assign(new ElementStub("#text"), { textContent: text }),
    querySelectorAll: () => [], activeElement: null,
  };
  const matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const window = { matchMedia, addEventListener() {}, removeEventListener() {}, setTimeout: () => 0, clearTimeout() {}, requestAnimationFrame: () => 0, cancelAnimationFrame() {} };
  const views = script.runInNewContext({ document, window, matchMedia, HTMLElement: ElementStub, Element: ElementStub, Node: ElementStub, AbortController, TextDecoder, URL, URLSearchParams, structuredClone }) as Views;
  views.setLocale("zh-CN");
  return views;
}

const at = "2026-06-24T10:00:00.000Z";
const event = { id: "event-1", at, label: "旧活动文案", label_i18n: { key: "backend.snapshot.timeline.task.claim", params: { taskId: "task-1" } } };
const external = { id: "ext:alice", kind: "external", label: "Alice", state: "working", can_message: true };

function viewContext(views: Views) {
  const controls = new Map<string, ElementStub>();
  const control = (name: string) => {
    if (!controls.has(name)) controls.set(name, new ElementStub("div"));
    return controls.get(name)!;
  };
  // Match the mounted member DOM so locale refresh traverses the actual composer.
  control("viewMember").append(control("memberActions"));
  const elements = new Proxy({}, { get: (_, name: string) => /Buttons$|Tabs$/.test(name) ? [] : control(name) });
  const state = {
    boardId: "default", workspaceRoot: "/workspace", sessionGeneration: 1, statusKind: "none", standaloneMember: null,
    sidecarBridge: null, memberTab: "conversation", selectedNodeId: "ext:alice", surface: "main", selectedTaskId: "task-1",
    drawerOpen: true, selectedPlan: false, showManualWorktreeMerge: true, readingExpanded: false, deliveryMode: "follow_up",
    availableModelAliases: [], drafts: {}, draftVersions: {}, relayDrafts: {}, relayDraftVersions: {},
    snapshot: views.readSnapshot({ board_id: "default", nodes: [external], tasks: [{ id: "task-1", subject: "Keep this subject", status: "in_progress", owner: "ext:alice", revision: 1 }] }),
  };
  Reflect.set(state, "token", "view-session");
  const callServerTool = vi.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue({ structuredContent: {} });
  const ctx = { state, elements, callServerTool, avatarFor: () => undefined, showToast: vi.fn(), app: {},
    findNode: (id: string) => state.snapshot.nodes.find(node => node.id === id),
    findTask: (id: string) => state.snapshot.tasks.find(task => task.id === id) };
  return { ctx, state, control, callServerTool };
}

const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

describe("Phase 2 UI localization", () => {
  it("re-resolves snapshot and transport descriptors and falls back to legacy text", () => {
    const ui = setup();
    const snapshot = ui.readSnapshot({ board_id: "default", events: [event], nodes: [{ ...external, subtitle: "旧副标题", subtitle_i18n: { key: "backend.topology.externalNoTask" } }] });
    const node = snapshot.nodes[0]!;
    const row = snapshot.events[0]!;
    const error = { message: "旧错误", details: { message_i18n: { key: "backend.taskDiff.aborted" } } };
    const zh = [ui.activityEventLabel(row), ui.topologySubtitle(node), ui.backendMessage(error), ui.hostMessageUnavailable()];
    expect(zh.slice(1).every(s => /[\u3400-\u9fff]/u.test(s))).toBe(true);
    expect(zh[0]).toBe(ui.t(event.label_i18n.key, event.label_i18n.params));
    expect(zh[0]).toContain("task-1");
    ui.setLocale("en");
    expect(ui.activityEventLabel(row)).toBe("Task task-1 · claimed task");
    expect(ui.topologySubtitle(node)).toBe("External · No Task");
    expect(ui.backendMessage(error)).toBe("Request cancelled; Git diff was not read.");
    expect(ui.hostMessageUnavailable()).not.toBe(zh[3]);
    for (const key of [undefined, "constructor", "__proto__", "backend.unknown"]) {
      expect(ui.backendMessage({ message: "legacy", message_i18n: { key } })).toBe("legacy");
      expect(ui.activityEventLabel({ ...event, label_i18n: { key } })).toBe(event.label);
    }
    expect(row.label).toBe(event.label);
    ui.setLocale("zh-CN");
    expect(ui.topologySubtitle(node)).toBe(zh[1]);
  });

  it("formats review, retry, diagnostics and policy with live locale and unchanged policy keys", () => {
    const ui = setup();
    const timeout = ui.readConnectionDiagnosticError({ error: { code: "TEAM_PROVIDER_REQUEST_FAILED", details: { category: "timeout", message: "never echo this" } } });
    const draft = { values: { defaultMaxTurns: "1000", readOnlyMaxTurns: "80", continueTurnIncrement: "50", maxAutoContinues: "3", autoContinueMaxTotalTurns: "1200" }, allowLeaderAutoContinue: true, approval: "strict" };
    const preview = () => ui.buildRuntimePolicyPreview("workspace", draft);
    const zh = [ui.reviewSourceLabel("independent_reviewer"), ui.retrySectionTitle(), ui.connectionDiagnosticFeedback(timeout), ui.continuationExplanation(external, false).join(""), preview().heading];
    expect(zh.every(s => typeof s === "string" && /[\u3400-\u9fff]/u.test(s))).toBe(true);
    expect(ui.RETRY_SECTION_TITLE).toBe("恢复与重试");
    ui.setLocale("en");
    expect(ui.reviewSourceLabel("independent_reviewer")).not.toBe(zh[0]);
    expect(ui.retrySectionTitle()).not.toBe(zh[1]);
    expect(ui.connectionDiagnosticFeedback(timeout)).toMatch(/^Connection timed out\./);
    expect(ui.continuationExplanation(external, false)[0]).not.toBe(zh[3]);
    expect(preview().heading).not.toBe(zh[4]);
    expect(preview().roles.map(r => r.key)).toEqual(["programming", "readOnly"]);
    expect(preview().roles[0]?.text).toContain("1000");
    expect(preview().roles[0]?.text).not.toContain("1,000");
  });

  it("localizes the fixed Codex CLI install hint without echoing process diagnostics", () => {
    const ui = setup();
    const unsafe = "untrusted process output";
    const error = ui.readConnectionDiagnosticError({ error: {
      code: "TEAM_PROVIDER_REQUEST_FAILED", message: unsafe, details: { category: "cli_unavailable", message: unsafe },
    } });
    const zh = ui.connectionDiagnosticFeedback(error);
    expect(zh).toBe("无法启动本地 CLI。请安装并将其加入 PATH，或将对应的 AGENT_TEAM_*_BIN 环境变量设为其可执行文件路径。");
    expect(zh).not.toContain(unsafe);
    ui.setLocale("en");
    expect(ui.connectionDiagnosticFeedback(error)).toBe(
      "Could not start the local CLI. Install it, add it to PATH, or set its AGENT_TEAM_*_BIN environment variable to its executable.",
    );
    expect(error.message).not.toContain(unsafe);
    ui.setLocale("zh-CN");
    expect(ui.connectionDiagnosticFeedback(error)).toBe(zh);
  });

  it("repaints mounted Markdown, reading controls, and conversation chrome", () => {
    const ui = setup();
    const reader = new ElementStub("article");
    reader.append(ui.renderMarkdown("```\nlet kept = 1;\n```"));
    const copy = reader.querySelector(".md-copy-label")!;
    const zhCopy = copy.textContent;
    const toggle = ui.readingToggle(true, vi.fn());
    const zhToggle = toggle.title;
    const load = vi.fn();
    const transcript = ui.createTranscriptView({ active: () => true, load, overview: new ElementStub("article") });
    transcript.setTab("overview");
    const older = transcript.element.querySelector(".tr-older")!;
    const zhEarlier = older.textContent;
    ui.setLocale("en");
    ui.refreshReaderCopy(reader);
    ui.updateReadingToggle(toggle, true);
    transcript.refreshLocale();
    expect(copy.textContent).toBe("Copy");
    expect(toggle.title).toBe("Restore sidebar");
    expect(older.textContent).not.toBe(zhEarlier);
    expect(transcript.element.dataset.tab).toBe("overview");
    expect(reader.textContent).toContain("let kept = 1;");
    expect(load).not.toHaveBeenCalled();
    ui.setLocale("zh-CN");
    ui.refreshReaderCopy(reader);
    ui.updateReadingToggle(toggle, true);
    expect(copy.textContent).toBe(zhCopy);
    expect(toggle.title).toBe(zhToggle);
    transcript.destroy();
  });

  it("updates an open drawer and member composer without replacing user input", async () => {
    const ui = setup();
    const { ctx, state, control, callServerTool } = viewContext(ui);
    const drawer = ui.createDrawerView(ctx, {});
    drawer.renderDrawer();
    await flush();
    const panel = control("drawerPanel");
    const zhDrawer = panel.textContent;
    const calls = callServerTool.mock.calls.length;
    ui.setLocale("en");
    drawer.refreshDrawerLocale();
    expect(panel.textContent).toContain("Docs & Review");
    expect(panel.textContent).not.toBe(zhDrawer);
    expect(callServerTool).toHaveBeenCalledTimes(calls);
    state.surface = "member";
    ui.setLocale("zh-CN");
    const member = ui.createMemberView(ctx, {});
    member.renderMemberView();
    const actions = control("memberActions");
    const input = actions.querySelector("textarea")!;
    input.value = "unsent draft";
    const zhActions = actions.textContent;
    const meta = control("viewMember").querySelector(".member-head-meta")!;
    expect(meta.querySelector(".member-turns")!.textContent).toContain("当前窗口");
    ui.setLocale("en");
    member.refreshMemberLocale();
    expect(actions.querySelector("textarea")).toBe(input);
    expect(input.value).toBe("unsent draft");
    expect(actions.textContent).toContain("Follow up after turn");
    expect(actions.textContent).toContain("Steer now");
    expect(actions.textContent).toContain("Send");
    expect(control("viewMember").querySelector(".member-head-meta")).toBe(meta);
    expect(meta.querySelector(".member-turns")!.textContent).toContain("Window");
    expect(actions.textContent).not.toBe(zhActions);
    ui.setLocale("zh-CN");
    member.refreshMemberLocale();
    expect(actions.textContent).toBe(zhActions);
  });

  it("refreshes the mounted Diff without changing its case-sensitive patch contents", () => {
    const ui = setup();
    const diff = ui.createDiffView({}, { compact: true });
    diff.setPayload({ patch: "diff --git a/Case.ts b/Case.ts\n--- a/Case.ts\n+++ b/Case.ts\n@@ -1 +1 @@\n-old\n+new\n", files_omitted: true });
    const heading = diff.element.querySelector(".diff-overview-title")!;
    const zh = heading.textContent;
    ui.setLocale("en");
    diff.refreshLocale();
    expect(diff.element.querySelector(".diff-overview-title")).toBe(heading);
    expect(heading.textContent).not.toBe(zh);
    expect(diff.element.textContent).toContain("Case.ts");
    ui.setLocale("zh-CN");
    diff.refreshLocale();
    expect(heading.textContent).toBe(zh);
    diff.destroy();
  });

  it("refreshes the directory disclosure and filter without losing the search value", () => {
    const ui = setup();
    const diff = ui.createDiffView({ files: Array.from({ length: 8 }, (_, i) => ({ path: `src/Case${i}.ts` })) }, { hideTitle: true });
    const summary = diff.element.querySelector(".diff-file-nav-summary")!;
    const filter = diff.element.querySelector(".diff-file-nav-filter")!;
    filter.value = "Case";
    expect(summary.textContent).toBe("变更文件目录 (8)");
    expect(filter.getAttribute("aria-label")).toBe("按路径筛选文件");
    ui.setLocale("en");
    diff.refreshLocale();
    expect(summary.textContent).toBe("Changed files (8)");
    expect(filter.getAttribute("aria-label")).toBe("Filter files by path");
    expect(filter.value).toBe("Case");
    diff.destroy();
  });

  it("keeps the same mounted worktree controls, strategy and precheck confirmation", async () => {
    const ui = setup();
    const { ctx, state, callServerTool } = viewContext(ui);
    const task = state.snapshot.tasks[0]!;
    callServerTool.mockResolvedValue({ structuredContent: { can_merge: true, confirmation_id: "confirm-1", confirmation_expires_at: new Date(Date.now() + 120_000).toISOString(), message: "旧预检文案", message_i18n: { key: "backend.topology.externalNoTask" } } });
    const toolbar = ui.createManualWorktreeControls(ctx, task);
    const selector = toolbar.querySelector("select")!;
    const check = toolbar.querySelector(".btn-ghost")!;
    selector.value = "merge";
    check.click();
    await flush();
    const rollBack = check.textContent;
    expect(toolbar.textContent).not.toContain("旧预检文案");
    expect(callServerTool).toHaveBeenCalledTimes(1);
    ui.setLocale("en");
    ui.refreshReaderCopy(toolbar);
    expect(ui.createManualWorktreeControls(ctx, task)).toBe(toolbar);
    expect(check.textContent).toBe("Check conflicts");
    expect(toolbar.textContent).toContain("External · No Task");
    expect(selector.value).toBe("merge");
    toolbar.querySelector(".btn-gold")?.click();
    await flush();
    expect(callServerTool.mock.calls[1]?.[1]).toMatchObject({ strategy: "merge", confirmation_id: "confirm-1" });
    ui.setLocale("zh-CN");
    ui.refreshReaderCopy(toolbar);
    expect(check.textContent).toBe(rollBack);
  });
});
