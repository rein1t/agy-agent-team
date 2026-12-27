import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { setImmediate } from "node:timers/promises";
import { join, resolve } from "node:path";
import { registerUiTools } from "../src/tools/ui-tools.js";
import type { ToolContext } from "../src/tools/context.js";
import { Script } from "node:vm";
import { build } from "esbuild";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

type Call = (name: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<Record<string, unknown>>;
type ProbePanel = { update(scope: string, active: boolean, board: string): void; dispose(): void };
type ZipError = Error & { code?: string };
interface SettingsModules {
  createAvatarSettingsPanel(options: { container: TestElement; call: Call; callPack: Call; onChanged(): void }): {
    setContext(context: { active: boolean; token: string }): void; dispose(): void;
  };
  createModelSettingsPanel(container: TestElement, call: Call): ProbePanel;
  createWebSettingsPanel(container: TestElement, call: Call): ProbePanel;
  createSettingsView(ctx: unknown, actions: unknown): { updateSettingsPanels(): void; disposeSettings(): void; refreshLocale(): void };
  onLocaleChange(listener: () => void): () => void;
  setLocale(locale: "en" | "zh-CN"): void;
  t(key: string, params?: Record<string, string | number>): string;
  settingsDescriptorText(value: unknown, fallback: string): string;
  readAvatarZip(blob: Blob): Promise<unknown>;
  AvatarZipError: new (...args: never[]) => ZipError;
  avatarZipErrorText(error: ZipError): string;
}

let settingsScript: Script;
let settings: SettingsModules;
let doc: TestDocument;
beforeAll(async () => {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: resolve(import.meta.dirname, "../ui"),
      contents: ["avatar-settings", "model-settings", "web-settings", "settings-view", "zip-reader", "i18n/index"]
        .map(name => `export * from "./${name}.ts";`).join("\n"),
    },
    platform: "browser", target: "es2022", bundle: true, globalName: "Settings", format: "iife", write: false,
  });
  settingsScript = new Script(outputFiles[0]!.text + "\nSettings;");
});
beforeEach(() => {
  doc = new TestDocument();
  settings = settingsScript.runInNewContext({
    document: doc, HTMLElement: TestElement, Element: TestElement,
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    window: { addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout },
    AbortController, Blob, DOMException, TextDecoder, TextEncoder, URL, URLSearchParams,
    btoa, atob, setTimeout, clearTimeout, queueMicrotask, structuredClone,
  }) as SettingsModules;
});

// Small DOM double, following the other settings suites. In particular, replacing
// an editor detaches its controls, so the identity/focus assertions catch repaints.
class TestElement {
  readonly attrs = new Map<string, string>();
  readonly handlers = new Map<string, Array<(event: Event) => void>>();
  readonly dataset: Record<string, string> = {};
  readonly validity = { badInput: false };
  readonly style = { setProperty() {}, removeProperty() {} };
  readonly classList = {
    contains: (name: string) => this.className.split(/\s+/u).includes(name),
    add: (...names: string[]) => { this.className = [...new Set([...this.className.split(/\s+/u), ...names])].join(" ").trim(); },
    remove: (...names: string[]) => { this.className = this.className.split(/\s+/u).filter(name => !names.includes(name)).join(" "); },
    toggle: (name: string, on = !this.classList.contains(name)) => { if (on) this.classList.add(name); else this.classList.remove(name); return on; },
  };
  readonly children: TestElement[] = [];
  parentElement?: TestElement;
  className = "";
  id = "";
  type = "";
  value = "";
  open = false;
  disabled = false;
  hidden = false;
  checked = false;
  private copy = "";
  constructor(readonly tag: string, readonly ownerDocument: TestDocument) {}
  get isConnected(): boolean { return this === this.ownerDocument.body || !!this.parentElement?.isConnected; }
  get textContent(): string { return this.copy + this.children.map(child => child.textContent).join(""); }
  set textContent(value: string) { this.replaceChildren(); this.copy = value; }
  setAttribute(name: string, value: string) { this.attrs.set(name, value); }
  getAttribute(name: string) { return this.attrs.get(name) ?? null; }
  removeAttribute(name: string) { this.attrs.delete(name); }
  hasAttribute(name: string) { return this.attrs.has(name); }
  toggleAttribute(name: string, on = !this.hasAttribute(name)) { if (on) this.setAttribute(name, ""); else this.removeAttribute(name); return on; }
  append(...nodes: Array<TestElement | string>) {
    for (const node of nodes) {
      const child = typeof node === "string" ? this.ownerDocument.createTextNode(node) : node;
      if (child.tag === "fragment") this.append(...child.children);
      else { child.remove(); this.children.push(child); child.parentElement = this; }
    }
  }
  prepend(...nodes: TestElement[]) { this.append(...nodes); this.children.unshift(...this.children.splice(-nodes.length)); }
  replaceChildren(...nodes: TestElement[]) { for (const child of this.children.splice(0)) child.parentElement = undefined; this.copy = ""; this.append(...nodes); }
  remove() { const parent = this.parentElement; if (!parent) return; parent.children.splice(parent.children.indexOf(this), 1); this.parentElement = undefined; }
  contains(node: TestElement | undefined | null): boolean { return this === node || this.children.some(child => child.contains(node)); }
  addEventListener(type: string, fn: (event: Event) => void) { this.handlers.set(type, [...this.handlers.get(type) ?? [], fn]); }
  removeEventListener(type: string, fn: (event: Event) => void) { this.handlers.set(type, this.handlers.get(type)?.filter(handler => handler !== fn) ?? []); }
  fire(type: string) { for (const fn of this.handlers.get(type) ?? []) fn(new Event(type)); }
  click() { this.fire("click"); }
  focus() { this.ownerDocument.activeElement = this; }
  showModal() { this.open = true; }
  close() { this.open = false; }
  getBoundingClientRect() { return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
  querySelectorAll(selector: string): TestElement[] {
    const matches = (node: TestElement) => selector.split(/,\s*/u).some(part => {
      const attr = /^(\w+)?\[([^=\]]+)(?:="([^"]+)")?\]$/u.exec(part);
      if (attr) {
        if (attr[1] && node.tag !== attr[1]) return false;
        const key = attr[2]!;
        const dataKey = key.slice(5).replace(/-([a-z])/gu, (_match, letter: string) => letter.toUpperCase());
        const value = node.getAttribute(key) ?? (key === "type" ? node.type : key.startsWith("data-") ? node.dataset[dataKey] : undefined);
        return attr[3] ? value === attr[3] : value !== undefined;
      }
      return part.startsWith(".") ? node.classList.contains(part.slice(1)) : part.startsWith("#") ? node.id === part.slice(1) : node.tag === part;
    });
    return this.children.flatMap(child => [...(matches(child) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  querySelector(selector: string): TestElement | null { return this.querySelectorAll(selector)[0] ?? null; }
}

class TestDocument {
  readonly body = new TestElement("body", this);
  readonly documentElement = new TestElement("html", this);
  activeElement: TestElement | null = null;
  hidden = true;
  createElement = (tag: string) => new TestElement(tag, this);
  createElementNS = (_ns: string, tag: string) => this.createElement(tag);
  createTextNode = (text: string) => { const node = this.createElement("#text"); node.textContent = text; return node; };
  createDocumentFragment = () => this.createElement("fragment");
  querySelector = (selector: string) => this.body.querySelector(selector);
  querySelectorAll = (selector: string) => this.body.querySelectorAll(selector);
  dispatchEvent = () => true;
}

function mount() {
  const root = doc.createElement("div");
  doc.body.append(root);
  return { doc, root, element: root };
}

const descriptor = (key: string, params?: Record<string, string | number>) => ({ key, params });
const disposers: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposers.splice(0).reverse()) dispose();
});

function button(root: TestElement, copy: string): TestElement {
  const node = root.querySelectorAll("button").find(el => el.textContent === settings.t(copy));
  if (!node) throw new Error(`Missing button: ${copy}`);
  return node;
}

const modelName = "backend.providerPreset.displayName.hunyuan";
const modelCategory = "backend.providerPreset.category.chinese";
const webName = "backend.webConfig.displayName.bocha";
const customName = "私有服务 / custom provider";

it("updates grouped model preset names and editor copy in place without touching draft values", async () => {
  const { root, element, doc } = mount();
  const preset = { id: "hunyuan", protocol: "openai-completions", baseUrl: "https://example.org/v1", models: [],
    displayName: "腾讯混元", displayName_i18n: descriptor(modelName), category: "国产模型", category_i18n: descriptor(modelCategory) };
  const cli = { id: "opencode-cli", protocol: "opencode-cli", baseUrl: "http://127.0.0.1/opencode-cli", models: [],
    displayName: "OpenCode CLI (本地)", displayName_i18n: descriptor("backend.providerPreset.displayName.opencode-cli") };
  const localByCategory = { id: "vllm", protocol: "openai-completions", baseUrl: "http://127.0.0.1:8000/v1", models: [],
    displayName: "vLLM (本地)", category: "本地推理" };
  const localByKey = { ...localByCategory, id: "ollama", displayName: "Ollama (本地)", category: undefined,
    category_i18n: descriptor("backend.providerPreset.category.local") };
  const cloud = { ...preset, id: "zhipu-cn", displayName: "智谱 GLM (国内)",
    displayName_i18n: descriptor("backend.providerPreset.displayName.zhipu-cn") };
  let finishProbe!: (result: Record<string, unknown>) => void;
  const probe = new Promise<Record<string, unknown>>(resolve => { finishProbe = resolve; });
  const call = vi.fn((name: string) => name === "team_ui_models_test" ? probe : Promise.resolve({ legacyCount: 0,
    presets: [localByCategory, cloud, cli, preset, localByKey], providers: [
    { ...preset, credential: { configured: false }, presetId: preset.id },
    { ...preset, id: "custom", displayName: customName, displayName_i18n: undefined, credential: { configured: false }, models: [{ id: "sample-model" }] },
  ] }));
  const panel = settings.createModelSettingsPanel(element, call);
  disposers.push(() => panel.dispose());
  panel.update("global", true, "board");
  await setImmediate();
  expect(root.textContent).toContain(settings.t(modelName));
  expect(root.textContent).toContain(customName);
  button(root, "modelSettings.createModelSettingsPanel.add").click();
  const editor = root.querySelector(".ms-editor")!;
  const disclosure = editor.querySelector("details")!;
  const input = editor.querySelector('input[type="password"]')!;
  const select = editor.querySelector("[data-provider-preset]")!;
  const [localGroup, cloudGroup] = select.querySelectorAll("optgroup");
  expect(select.children).toEqual([localGroup, cloudGroup]);
  expect(localGroup!.getAttribute("label")).toBe("本地");
  expect(cloudGroup!.getAttribute("label")).toBe("云端");
  expect(localGroup!.children.map(({ value }) => value)).toEqual(["ollama", "opencode-cli", "vllm"]);
  expect(cloudGroup!.children.map(({ value }) => value)).toEqual(["hunyuan", "zhipu-cn"]);
  const [presetOption, regionOption] = cloudGroup!.children;
  const cliOption = localGroup!.children[1]!;
  const testButton = button(editor, "modelSettings.openEditor.testButton");
  expect(select.value).toBe("hunyuan");
  expect(presetOption!.textContent).toBe(settings.t(modelName));
  expect(regionOption!.textContent).toBe("智谱 GLM (国内)");
  expect(cliOption.textContent).toBe("OpenCode CLI (本地)");
  input.value = "unsaved-test-value";
  disclosure.open = true;
  testButton.click();
  input.focus();
  expect(call.mock.calls.map(([name]) => name)).toEqual(["team_ui_models_list", "team_ui_models_test"]);
  settings.setLocale("en");
  expect(root.querySelector(".ms-editor")).toBe(editor);
  expect(disclosure.open).toBe(true);
  expect(doc.activeElement).toBe(input);
  expect(input.value).toBe("unsaved-test-value");
  expect(editor.querySelector("[data-provider-preset]")).toBe(select);
  expect(select.value).toBe("hunyuan");
  expect(select.children[0]).toBe(localGroup);
  expect(select.children[1]).toBe(cloudGroup);
  expect(cloudGroup!.children[0]).toBe(presetOption);
  expect(localGroup!.getAttribute("label")).toBe("Local");
  expect(cloudGroup!.getAttribute("label")).toBe("Cloud");
  expect(presetOption!.textContent).toBe("Tencent Hunyuan");
  expect(regionOption!.textContent).toBe("Zhipu GLM (China)");
  expect(cliOption.textContent).toBe("OpenCode CLI (Local)");
  expect(testButton.textContent).toBe(settings.t("modelSettings.openEditor.testButton"));
  expect(root.textContent).toContain(customName);
  expect(call).toHaveBeenCalledTimes(2);
  finishProbe({ ok: true });
  await setImmediate();
  button(editor, "common.cancel").click();
  const customEdit = root.querySelectorAll("button").find(node => node.getAttribute("aria-label") === `${settings.t("modelSettings.renderList.edit")} ${customName}`)!;
  customEdit.click();
  const existing = root.querySelector(".ms-editor")!;
  const nameInput = existing.querySelectorAll("input").find(node => node.value === customName)!;
  const toolPreset = existing.querySelector('[data-tool-preset="coding"]')!;
  expect(toolPreset.textContent).toBe("Coding");
  nameInput.value = "Unsaved custom name";
  nameInput.focus();
  settings.setLocale("zh-CN");
  expect(root.querySelector(".ms-editor")).toBe(existing);
  expect(toolPreset.textContent).toBe(settings.t("modelSettings.toolPresetLabels"));
  expect(nameInput.value).toBe("Unsaved custom name");
  expect(doc.activeElement).toBe(nameInput);
  expect(root.textContent).toContain(customName);
});

it.each([
  { id: "codex-cli", protocol: "codex-cli", name: "Codex CLI", group: "Local", baseUrl: "http://127.0.0.1/codex-cli" },
  { id: "agy-cli", protocol: "agy-cli", name: "AGY CLI", group: "Local", baseUrl: "http://127.0.0.1/agy-cli" },
  { id: "openai", protocol: "openai-responses", name: "OpenAI", group: "Cloud", baseUrl: "https://api.openai.com/v1" },
])("keeps the sole $id preset selected and focused when the locale changes", async ({ id, protocol, name, group, baseUrl }) => {
  const { root, element, doc } = mount();
  const local = group === "Local";
  const preset = { id, protocol, baseUrl, models: [], displayName: local ? `${name} (本地)` : name,
    displayName_i18n: local ? descriptor(`backend.providerPreset.displayName.${id}`) : undefined };
  const panel = settings.createModelSettingsPanel(element, async () => ({ legacyCount: 0, presets: [preset], providers: [] }));
  disposers.push(() => panel.dispose());
  panel.update("global", true, "board");
  await setImmediate();
  button(root, "modelSettings.createModelSettingsPanel.add").click();
  const select = root.querySelector("[data-provider-preset]")!;
  const [optgroup] = select.children;
  const [option] = optgroup!.children;
  expect(select.children).toHaveLength(1);
  expect(optgroup!.tag).toBe("optgroup");
  expect(optgroup!.getAttribute("label")).toBe(local ? "本地" : "云端");
  expect(option!.textContent).toBe(preset.displayName);
  select.focus();
  settings.setLocale("en");
  expect(doc.activeElement).toBe(select);
  expect(select.value).toBe(id);
  expect(root.querySelector("[data-provider-preset]")).toBe(select);
  expect(select.children[0]).toBe(optgroup);
  expect(optgroup!.children[0]).toBe(option);
  expect(optgroup!.getAttribute("label")).toBe(group);
  expect(option!.textContent).toBe(local ? `${name} (Local)` : name);
});

it("keeps Web route and provider form drafts while translating descriptor-backed display copy", async () => {
  const { root, element, doc } = mount();
  const preset = { id: "bocha", kind: "search", endpoint: "https://example.org/search", method: "POST", authType: "bearer",
    preset: true, enabled: true, displayName: "博查 AI 搜索", displayName_i18n: descriptor(webName), credential: { configured: true } };
  const call = vi.fn(async () => ({ search: [preset, { ...preset, id: "custom", preset: false, displayName: customName,
    displayName_i18n: { key: "constructor" } }], fetch: [], routes: { search: "auto", fetch: "http" } }));
  const panel = settings.createWebSettingsPanel(element, call);
  disposers.push(() => panel.dispose());
  panel.update("global", true, "board");
  await setImmediate();
  expect(root.textContent).toContain(settings.t(webName));
  button(root, "webSettings.render.trigger").click();
  const editor = root.querySelector("#web-settings-provider-editor")!;
  const disclosure = editor.querySelector("details")!;
  const input = editor.querySelector('input[type="password"]')!;
  disclosure.open = true;
  input.value = "unsaved-test-value";
  input.focus();
  const presetOption = root.querySelectorAll("option").find(option => option.value === "bocha")!;
  settings.setLocale("en");
  expect(root.querySelector("#web-settings-provider-editor")).toBe(editor);
  expect(disclosure.open).toBe(true);
  expect(doc.activeElement).toBe(input);
  expect(input.value).toBe("unsaved-test-value");
  expect(presetOption.textContent).toBe("Bocha AI Search");
  expect(root.textContent).toContain(customName);
  expect(button(editor, "webSettings.openEditor.tryButton").textContent).toBe(settings.t("webSettings.openEditor.tryButton"));
  expect(call).toHaveBeenCalledTimes(1);
});

it("updates avatar pack names, paged slot captions and preview states without reloading", async () => {
  const { root, element, doc } = mount();
  const packKey = "backend.avatarPack.chibi-doll.name";
  const avatarKey = "backend.avatarSlot.chibi-doll.claude";
  const customAvatar = "自制头像";
  const asset = { mode: "single", src: "data:image/png;base64,YQ==", accent: "#336699" };
  const call = vi.fn(async (name: string, args: Record<string, unknown>) => name === "team_ui_avatar_settings_get" ? {
    packs: [{ id: "chibi-doll", scope: "builtin", name: "默认头像包", name_i18n: descriptor(packKey) },
      { id: "custom", scope: "global", name: "自制头像包" }], effectivePackId: "chibi-doll", models: [],
  } : args.cursor ? {
    activePackId: "chibi-doll", avatars: { claude: { ...asset, label: "克劳德" } }, avatar_label_i18n: { claude: descriptor(avatarKey) },
  } : { activePackId: "chibi-doll", avatars: { custom: { ...asset, label: customAvatar } }, nextCursor: 1 });
  const panel = settings.createAvatarSettingsPanel({ container: element, call, callPack: vi.fn(), onChanged: vi.fn() });
  disposers.push(() => panel.dispose());
  panel.setContext({ active: true, token: "board" });
  await setImmediate();
  const thumbnails = root.querySelectorAll(".as-thumbnail");
  expect(thumbnails.map(node => node.textContent)).toEqual([customAvatar, settings.t(avatarKey)]);
  const state = root.querySelector("#avatar-preview-state")!;
  state.value = "thinking";
  state.fire("change");
  thumbnails[1]!.click();
  thumbnails[1]!.focus();
  expect(root.textContent).toContain(settings.t(packKey));
  settings.setLocale("en");
  expect(root.querySelectorAll(".as-thumbnail")).toEqual(thumbnails);
  expect(root.querySelector(".as-preview-title")!.textContent).toBe("Claude-chan");
  expect(root.querySelector(".state-badge")!.getAttribute("aria-label")).toBe(settings.t("topology.state.thinking"));
  expect(root.textContent).toContain(settings.t(packKey));
  expect(root.textContent).toContain("自制头像包");
  expect(root.textContent).toContain(customAvatar);
  expect(doc.activeElement).toBe(thumbnails[1]);
  expect(call).toHaveBeenCalledTimes(3);
});

it("whitelists descriptor keys and re-translates a previously thrown ZIP error", async () => {
  expect(settings.settingsDescriptorText({ key: "constructor" }, customName)).toBe(customName);
  expect(settings.settingsDescriptorText({ key: "__proto__" }, customName)).toBe(customName);
  const error = await settings.readAvatarZip(new Blob(["bad zip"])).catch((error: unknown) => error);
  expect(error).toBeInstanceOf(settings.AvatarZipError);
  expect((error as ZipError).code).toBe("corrupt");
  expect((error as ZipError).message).toBe(settings.t("avatarZip.corrupt"));
  settings.setLocale("en");
  expect(settings.avatarZipErrorText(error as ZipError)).toBe("ZIP file is incomplete or failed integrity verification.");
  expect(settings.settingsDescriptorText(descriptor("backend.doctor.summary.version", { version: "1.2.3" }), "fallback")).toBe("Running version v1.2.3");
});

it.each(["model", "web"] as const)("renders %s providers from a text-only settings response", async connectionTab => {
  const { root, doc } = mount();
  const controls = new Map<string, TestElement>();
  const listNames = new Set(["tabs", "connectionTabs", "appearanceButtons", "themeModeButtons", "memberTabs"]);
  const get = (name: string) => {
    if (!controls.has(name)) { const el = doc.createElement("div"); controls.set(name, el); root.append(el); }
    return controls.get(name)!;
  };
  const elements = new Proxy({}, { get: (_target, key) => listNames.has(String(key)) ? [] : get(String(key)) });
  const provider = { id: "fixture", displayName: "Text-only fixture provider", credential: { configured: false } };
  const tool = connectionTab === "model" ? "team_ui_models_list" : "team_ui_web_config_get";
  const body = connectionTab === "model"
    ? { legacyCount: 0, presets: [], providers: [{ ...provider, protocol: "openai-completions", baseUrl: "https://example.test/v1", models: [] }] }
    : { search: [{ ...provider, kind: "search", endpoint: "https://example.test/search", method: "GET", authType: "none", enabled: true }], fetch: [], routes: { search: "auto", fetch: "http" } };
  const callServerTool = vi.fn(async (name: string) => {
    if (name !== tool) throw new Error(`Unexpected tool ${name}`);
    return { content: [{ type: "text", text: JSON.stringify(body) }] };
  });
  const view = settings.createSettingsView({ elements, state: { token: "board", surface: "settings", settingsTab: "models",
    connectionTab, connectionScope: "workspace", themeMode: "host", surfaceStyle: "liquid_glass", approval: { status: "unknown" } },
    callServerTool, showToast: vi.fn() }, {});
  disposers.push(view.disposeSettings);
  view.updateSettingsPanels();
  await setImmediate();
  expect(callServerTool.mock.calls[0]?.slice(0, 2)).toEqual([tool, { view_token: "board", scope: "workspace" }]);
  expect(get(connectionTab === "model" ? "modelSettings" : "webSettings").textContent).toContain(provider.displayName);
});

it("updates an open Doctor report and fix error without refetching or replacing controls", async () => {
  const { root, doc } = mount();
  const controls = new Map<string, TestElement>();
  const listNames = new Set(["tabs", "connectionTabs", "appearanceButtons", "themeModeButtons", "memberTabs"]);
  const get = (name: string) => {
    if (!controls.has(name)) { const el = doc.createElement(name === "doctorRunBtn" ? "button" : "div"); controls.set(name, el); root.append(el); }
    return controls.get(name)!;
  };
  const elements = new Proxy({}, { get: (_target, key) => listNames.has(String(key)) ? [] : get(String(key)) });
  const check = { id: "sidecar", title: "旧标题", title_i18n: descriptor("backend.doctor.title.sidecar"), status: "warn", summary: "原摘要",
    summary_i18n_parts: [descriptor("backend.doctor.wake.sidecarOffline"), descriptor("backend.doctor.wake.lastAck", { at: "2026-01-01T00:00:00Z" })],
    details: { wake_ack_meaning: "旧说明", wake_ack_meaning_i18n: { key: "backend.doctor.wake.ackCaveat" } },
    fix_action: { id: "enable_sidecar", label: "旧按钮", label_i18n: descriptor("backend.doctor.label.sidecar") } };
  const errorKey = "backend.doctor.message.workspaceRequired";
  const resultKey = "backend.doctor.message.proxyEnabled";
  let fixSucceeded = false;
  const callServerTool = vi.fn(async (name: string) => {
    if (name === "team_ui_doctor") return {
      structuredContent: { overall: "warn", duration_ms: 30, checks: [check, { id: "unknown", title_i18n: { key: "unknown" }, title: "原样标题", summary: "原样摘要" }] },
    };
    if (name !== "team_ui_doctor_fix") return { structuredContent: {} };
    return fixSucceeded
      ? { structuredContent: { fixed: true, message: "旧结果", message_i18n: descriptor(resultKey) } }
      : { isError: true, structuredContent: { error: { message: "旧错误", details: { message_i18n: descriptor(errorKey) } } } };
  });
  const view = settings.createSettingsView({ elements, state: { token: "board", themeMode: "host", surfaceStyle: "liquid_glass", approval: { status: "unknown" } },
    callServerTool, showToast: vi.fn() }, {});
  disposers.push(view.disposeSettings, settings.onLocaleChange(view.refreshLocale));
  get("doctorRunBtn").click();
  await setImmediate();
  const list = get("doctorList");
  const title = list.querySelector(".doctor-item-title")!;
  const fix = list.querySelector("button")!;
  expect(title.textContent).toBe(settings.t("backend.doctor.title.sidecar"));
  fix.focus();
  settings.setLocale("en");
  expect(list.querySelector("button")).toBe(fix);
  expect(doc.activeElement).toBe(fix);
  expect(title.textContent).toBe(settings.t("backend.doctor.title.sidecar"));
  expect(fix.textContent).toBe(settings.t("backend.doctor.label.sidecar"));
  expect(list.textContent).toContain(settings.t("backend.doctor.wake.sidecarOffline"));
  expect(list.textContent).toContain(settings.t("backend.doctor.wake.lastAck", { at: "2026-01-01T00:00:00Z" }));
  expect(list.textContent).not.toContain("旧说明");
  expect(list.textContent).toContain("原样标题");
  expect(callServerTool).toHaveBeenCalledTimes(1);
  fix.click();
  await setImmediate();
  expect(get("doctorSummary").textContent).toBe(settings.t(errorKey));
  settings.setLocale("zh-CN");
  expect(get("doctorSummary").textContent).toBe(settings.t(errorKey));
  expect(callServerTool).toHaveBeenCalledTimes(2);
  fixSucceeded = true;
  fix.click();
  await setImmediate();
  expect(get("doctorSummary").textContent).toBe(settings.t(resultKey));
  settings.setLocale("en");
  expect(get("doctorSummary").textContent).toBe(settings.t(resultKey));
  expect(callServerTool.mock.calls.filter(([name]) => name === "team_ui_doctor")).toHaveLength(1);
});

describe("settings localization coverage", () => {
  it("returns app-only Doctor diagnostics and fix reports in both result formats", async () => {
    const home = await mkdtemp(join(tmpdir(), "agy-doctor-i18n-"));
    const configured = "known-workspace-credential-fixture";
    const secrets = [configured, "sk-proxydiagnosticfixture", "ghp_" + "g".repeat(20), "AIza" + "a".repeat(20)];
    const proxyHost = `${secrets.join(".")}.example.invalid`;
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    try {
      const board = { workspaceRoot: home, stateDir: ".agent-team", boardId: "doctor-i18n", initializeForOpen: async () => {} };
      const { dispatchUiTool } = registerUiTools({
        server: { getClientCapabilities: () => ({ extensions: { "io.modelcontextprotocol/ui": {} } }) },
        boardFor: async () => board, assertActive() {},
        // The URL parser folds case in HTTP hosts. Use an opaque SOCKS host for the case-sensitive AIza fixture.
        providerEnv: { HTTPS_PROXY: `socks5://${proxyHost}:8080` },
        verifyRedactorFor: vi.fn(async (workspaceRoot: string) => {
          expect(workspaceRoot).toBe(home);
          return (message: string) => message.replaceAll(configured, "[redacted]");
        }),
      } as unknown as ToolContext);
      const signal = new AbortController().signal;
      const opened = await dispatchUiTool("team_ui_open", { board_id: board.boardId }, signal);
      const args = { view_token: opened._meta?.view_token };
      const result = await dispatchUiTool("team_ui_doctor", args, signal);
      const expectSafeReport = (report: Record<string, unknown>) => {
        expect(report).toMatchObject({ overall: expect.any(String), duration_ms: expect.any(Number), runtime_connected: true });
        const checks = report.checks as Record<string, unknown>[];
        expect(checks.find(check => check.id === "version_consistency")).toMatchObject({ title_i18n: { key: "backend.doctor.title.version" } });
        expect(checks.find(check => check.id === "network_proxy")).toMatchObject({ status: "ok", summary: expect.stringContaining("[redacted]"),
          summary_i18n: { key: "backend.doctor.summary.proxyEnabledWithUrl", params: { proxy: expect.stringContaining("[redacted]") } } });
        for (const check of checks) expect(check).not.toHaveProperty("details");
      };
      const textOnly = (reply: typeof result) => {
        const [text] = reply.content;
        if (text?.type !== "text") throw new Error("Missing Doctor text fallback.");
        for (const secret of secrets) expect(text.text).not.toContain(secret);
        return JSON.parse(text.text) as Record<string, unknown>;
      };
      expect(JSON.stringify(result.structuredContent)).toContain(proxyHost);
      expect(result.structuredContent).toMatchObject({ checks: expect.arrayContaining([
        expect.objectContaining({ id: "network_proxy", details: expect.objectContaining({ https_proxy: expect.any(String) }) }),
      ]) });
      expectSafeReport(textOnly(result));
      const fixed = await dispatchUiTool("team_ui_doctor_fix", { ...args, action: "clean_stale_recent_boards" }, signal);
      expect(fixed.structuredContent).toMatchObject({
        fixed: true, message_i18n: { key: "backend.doctor.message.staleBoardsRemoved" }, report: { checks: expect.any(Array) },
      });
      const fallback = textOnly(fixed);
      expect(fallback).toMatchObject({ fixed: true, action: "clean_stale_recent_boards", message: expect.any(String),
        message_i18n: { key: "backend.doctor.message.staleBoardsRemoved" } });
      expectSafeReport(fallback.report as Record<string, unknown>);
    } finally {
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("does not leave Chinese literals in localized settings modules or untranslated in the HTML template", () => {
    const han = /\p{Script=Han}/u;
    for (const file of ["model-settings", "web-settings", "avatar-settings", "settings-view", "zip-reader"]) {
      expect(readFileSync(new URL(`../ui/${file}.ts`, import.meta.url), "utf8"), file).not.toMatch(han);
    }
    const html = readFileSync(new URL("../ui/task-board.html", import.meta.url), "utf8");
    expect(html).toMatch(/<[^>]*\bid="stage-lead"[^>]*\bdata-i18n-aria="attention\.activity\.lead"[^>]*>/u);
    const parents: string[] = [];
    for (const [part] of html.matchAll(/<!--[\s\S]*?-->|<[^>]*>|[^<]+/gu)) {
      if (part.startsWith("</")) parents.pop();
      else if (part.startsWith("<!")) continue;
      else if (part.startsWith("<")) {
        for (const [, attr, value] of part.matchAll(/\s(aria-label|title|placeholder|alt)="([^"]*)"/gu)) {
          if (han.test(value!)) expect(part).toContain(`data-i18n-${attr === "aria-label" ? "aria" : attr}=`);
        }
        if (!/^<(meta|input|img|link|br|hr)\b/iu.test(part) && !part.endsWith("/>")) parents.push(part);
      } else if (han.test(part)) expect(parents.at(-1)).toContain("data-i18n=");
    }
  });
});
