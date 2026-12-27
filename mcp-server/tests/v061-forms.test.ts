import { resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { createContext, Script } from "node:vm";
import { build } from "esbuild";
import { beforeAll, describe, expect, it, vi } from "vitest";

type ModeSwitchOptions = {
  current: "preset" | "custom";
  next: "preset" | "custom";
  existing: boolean;
  busy: boolean;
  dirty: boolean;
};
type Helpers = {
  TOOLS: readonly string[];
  READ_ONLY_TOOLS: readonly string[];
  CODING_TOOLS: readonly string[];
  allowedToolsFor(model: { allowedTools?: readonly string[] }): Set<string>;
  detectToolPreset(tools: Iterable<string>): "read_only" | "coding" | "custom";
  toolsForPreset(preset: "read_only" | "coding"): string[];
  syncToolPresetButtons(
    buttons: Iterable<{ dataset: { toolPreset?: string }; setAttribute(name: string, value: string): void }>,
    tools: Iterable<string>,
  ): "read_only" | "coding" | "custom";
  modeSwitchDecision(options: ModeSwitchOptions): "noop" | "switch" | "confirm";
  createModelSettingsPanel(
    root: unknown,
    call: (name: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<Record<string, unknown>>,
    onStateChange?: () => void,
  ): { update(scope: "workspace" | "global", active: boolean, contextKey: string): void; isDirty(): boolean; isBusy(): boolean; dispose(): void };
};

// Bundle the browser module so the host program (no DOM lib) never type-checks its DOM typings.
let bundleText = "";
let helpers: Helpers;
beforeAll(async () => {
  const { outputFiles } = await build({
    stdin: { resolveDir: resolve(import.meta.dirname, "../ui"), contents: 'export * from "./model-settings.ts";' },
    platform: "browser", target: "es2022", bundle: true, globalName: "ModelSettings", format: "iife", write: false,
  });
  bundleText = outputFiles[0]!.text;
  helpers = new Script(bundleText + "\nModelSettings;").runInNewContext({}) as Helpers;
});

describe("model provider form defaults (v0.6.1 #2)", () => {
  it("enables every tool for a new model and keeps an explicit saved list authoritative", () => {
    const fresh = helpers.allowedToolsFor({});
    expect([...fresh]).toEqual([...helpers.TOOLS]);
    expect(fresh.size).toBe(12);
    expect(fresh.has("read_file")).toBe(true);
    expect(fresh.has("team_send_message")).toBe(true);
    const saved = helpers.allowedToolsFor({ allowedTools: ["read_file", "run_command"] });
    expect([...saved]).toEqual(["read_file", "run_command"]);
    expect(saved.has("write_file")).toBe(false);
  });

  it("keeps a new model on all twelve tools while offering the seven canonical read-only tools", () => {
    expect([...helpers.CODING_TOOLS]).toEqual([...helpers.TOOLS]);
    expect(helpers.CODING_TOOLS).toHaveLength(12);
    expect([...helpers.READ_ONLY_TOOLS]).toEqual([
      "read_file", "list_dir", "grep_search", "find_files", "git_status", "git_diff", "team_send_message",
    ]);
    expect(helpers.READ_ONLY_TOOLS).toHaveLength(7);
    for (const writeTool of ["write_file", "edit_file", "run_command", "web_fetch", "web_search"]) {
      expect(helpers.READ_ONLY_TOOLS).not.toContain(writeTool);
    }
    expect([...helpers.allowedToolsFor({})]).toEqual([...helpers.TOOLS]);
  });

  it("detects an exact preset and falls back to custom for any other combination", () => {
    expect(helpers.detectToolPreset(new Set(helpers.TOOLS))).toBe("coding");
    expect(helpers.detectToolPreset(new Set(helpers.READ_ONLY_TOOLS))).toBe("read_only");
    expect(helpers.detectToolPreset(new Set(helpers.TOOLS.filter(tool => tool !== "run_command")))).toBe("custom");
    expect(helpers.detectToolPreset([])).toBe("custom");
    // One read-only tool plus a write tool is a hand-tuned selection, never read-only.
    expect(helpers.detectToolPreset(new Set([...helpers.READ_ONLY_TOOLS, "write_file"]))).toBe("custom");
    expect([...helpers.toolsForPreset("coding")]).toEqual([...helpers.TOOLS]);
    expect([...helpers.toolsForPreset("read_only")]).toEqual([...helpers.READ_ONLY_TOOLS]);
    // The preset is a copy: unchecking a tool only edits the draft set.
    const copy = helpers.toolsForPreset("coding");
    copy.pop();
    expect(helpers.toolsForPreset("coding")).toHaveLength(12);
  });

  it("reflects the live selection on the quick preset buttons", () => {
    const makeButton = (preset: string) => {
      const attributes = new Map<string, string>();
      return { dataset: { toolPreset: preset }, attributes, setAttribute(key: string, value: string) { attributes.set(key, value); } };
    };
    const buttons = [makeButton("read_only"), makeButton("coding"), makeButton("custom")];
    const pressed = () => buttons.map(button => button.attributes.get("aria-pressed"));
    expect(helpers.syncToolPresetButtons(buttons, helpers.CODING_TOOLS)).toBe("coding");
    expect(pressed()).toEqual(["false", "true", "false"]);
    expect(helpers.syncToolPresetButtons(buttons, helpers.READ_ONLY_TOOLS)).toBe("read_only");
    expect(pressed()).toEqual(["true", "false", "false"]);
    // Unchecking one tool by hand must immediately read as custom.
    expect(helpers.syncToolPresetButtons(buttons, helpers.TOOLS.filter(tool => tool !== "edit_file"))).toBe("custom");
    expect(pressed()).toEqual(["false", "false", "true"]);
    // An explicitly saved restricted tool list stays authoritative and reads as custom without widening.
    const saved = helpers.allowedToolsFor({ allowedTools: ["read_file", "git_diff"] });
    expect([...saved]).toEqual(["read_file", "git_diff"]);
    expect(helpers.syncToolPresetButtons(buttons, saved)).toBe("custom");
    expect(pressed()).toEqual(["false", "false", "true"]);
  });
});

describe("provider mode switch guard (v0.6.1 #4)", () => {
  it("is a no-op for existing providers, busy forms and the current mode", () => {
    expect(helpers.modeSwitchDecision({ current: "preset", next: "custom", existing: true, busy: false, dirty: true })).toBe("noop");
    expect(helpers.modeSwitchDecision({ current: "preset", next: "custom", existing: false, busy: true, dirty: true })).toBe("noop");
    expect(helpers.modeSwitchDecision({ current: "custom", next: "custom", existing: false, busy: false, dirty: true })).toBe("noop");
  });

  it("switches a pristine draft immediately and asks before discarding work", () => {
    expect(helpers.modeSwitchDecision({ current: "preset", next: "custom", existing: false, busy: false, dirty: false })).toBe("switch");
    expect(helpers.modeSwitchDecision({ current: "custom", next: "preset", existing: false, busy: false, dirty: true })).toBe("confirm");
  });
});

describe("quick tool preset buttons in the live model editor (R21)", () => {
  class MiniNode {
    readonly dataset: Record<string, string> = {};
    readonly attrs = new Map<string, string>();
    readonly handlers = new Map<string, Array<(event: { target: MiniNode; preventDefault(): void }) => void>>();
    readonly classList = {
      names: new Set<string>(),
      add: (...names: string[]) => { for (const name of names) this.classList.names.add(name); },
      remove: (...names: string[]) => { for (const name of names) this.classList.names.delete(name); },
      toggle: (name: string, force?: boolean) => {
        const next = force === undefined ? !this.classList.names.has(name) : force;
        if (next) this.classList.names.add(name);
        else this.classList.names.delete(name);
      },
      contains: (name: string) => this.classList.names.has(name),
    };
    children: MiniNode[] = [];
    parent?: MiniNode;
    className = "";
    textContent = "";
    type = "";
    value = "";
    name = "";
    placeholder = "";
    checked = false;
    disabled = false;
    hidden = false;
    open = false;
    spellcheck = false;
    maxLength = 0;
    min = "";
    max = "";
    step = "";
    readonly validity = { badInput: false };
    constructor(readonly tag: string, readonly ownerDocument: MiniDoc) {}
    get valueAsNumber(): number { return this.value === "" ? Number.NaN : Number(this.value); }
    setAttribute(name: string, value: string): void { this.attrs.set(name, value); }
    getAttribute(name: string): string | null { return this.attrs.get(name) ?? null; }
    removeAttribute(name: string): void { this.attrs.delete(name); }
    append(...nodes: MiniNode[]): void { for (const n of nodes) { n.parent = this; this.children.push(n); } }
    replaceChildren(...nodes: MiniNode[]): void { this.children = []; this.append(...nodes); }
    remove(): void { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); }
    after(...nodes: MiniNode[]): void {
      if (!this.parent) return;
      const idx = this.parent.children.indexOf(this);
      if (idx >= 0) {
        for (const n of nodes) n.parent = this.parent;
        this.parent.children.splice(idx + 1, 0, ...nodes);
      }
    }
    contains(target: MiniNode | undefined): boolean {
      if (target === this) return true;
      return this.children.some((c) => c.contains(target));
    }
    matches(selector: string): boolean {
      return selector.split(",").map((s) => s.trim()).some((part) => {
        if (part === this.tag) return true;
        if (part.startsWith(".")) return this.className.split(/\s+/u).includes(part.slice(1));
        if (part === '[aria-pressed="true"]') return this.attrs.get("aria-pressed") === "true";
        return false;
      });
    }
    closest(selector: string): MiniNode | null {
      let cur: MiniNode | undefined = this;
      while (cur) {
        if (cur.matches(selector)) return cur;
        cur = cur.parent;
      }
      return null;
    }
    querySelectorAll(selector: string): MiniNode[] {
      const out: MiniNode[] = [];
      for (const child of this.children) {
        if (child.matches(selector)) out.push(child);
        out.push(...child.querySelectorAll(selector));
      }
      return out;
    }
    querySelector(selector: string): MiniNode | null { return this.querySelectorAll(selector)[0] ?? null; }
    addEventListener(name: string, fn: (event: { target: MiniNode; preventDefault(): void }) => void): void {
      const list = this.handlers.get(name) ?? [];
      list.push(fn);
      this.handlers.set(name, list);
    }
    dispatch(name: string): void {
      const event = { target: this, preventDefault() {} };
      let cur: MiniNode | undefined = this;
      while (cur) {
        for (const fn of cur.handlers.get(name) ?? []) fn(event);
        cur = cur.parent;
      }
    }
    click(): void { this.dispatch("click"); }
    focus(): void { this.ownerDocument.activeElement = this; }
    getBoundingClientRect() { return { top: 0, left: 0, width: 80, height: 28, right: 80, bottom: 28 }; }
  }
  class MiniDoc {
    activeElement?: MiniNode;
    readonly documentElement = new MiniNode("html", this);
    createElement(tag: string): MiniNode { return new MiniNode(tag, this); }
  }

  function mountPanel(doc: MiniDoc) {
    const vmCtx = createContext({
      document: doc,
      Element: MiniNode,
      HTMLElement: MiniNode,
      AbortController,
      URL,
      window: {
        matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
        devicePixelRatio: 1,
        visualViewport: { scale: 1, addEventListener() {}, removeEventListener() {} },
      },
    });
    const parseInVm = new Script("(text) => JSON.parse(text)").runInContext(vmCtx) as (text: string) => Record<string, unknown>;
    const panelApi = new Script(bundleText + "\nModelSettings;").runInContext(vmCtx) as Helpers;
    return { panelApi, parseInVm };
  }

  it("updates draft checkboxes, isDirty and inherited-tool save payload without auto-saving", async () => {
    const doc = new MiniDoc();
    const root = new MiniNode("div", doc);
    const savedPayloads: Array<Record<string, unknown>> = [];
    const listingFixture = {
      legacyCount: 0,
      presets: [],
      providers: [{
        id: "demo",
        displayName: "Demo",
        protocol: "openai-completions",
        baseUrl: "https://example.invalid/v1",
        models: [{
          id: "m1",
          alias: "demo/m1",
          allowedTools: ["read_file"],
          toolsInherited: true,
        }],
        credential: { configured: true, keyPreview: "••••••••", envDetected: false },
      }],
    };
    const { panelApi, parseInVm } = mountPanel(doc);

    const call = vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === "team_ui_models_list") {
        return parseInVm(JSON.stringify(listingFixture));
      }
      if (name === "team_ui_models_save") {
        savedPayloads.push(JSON.parse(JSON.stringify(args)) as Record<string, unknown>);
        return parseInVm(JSON.stringify(listingFixture));
      }
      return parseInVm("{}");
    });

    const panel = panelApi.createModelSettingsPanel(root, call);
    panel.update("global", true, "ctx-1");
    for (let i = 0; i < 6; i += 1) await setImmediate();

    // Open the existing saved provider editor: inherited single-tool list stays custom and clean.
    const editBtn = root.querySelectorAll("button").find((b) => b.textContent === "编辑")!;
    expect(editBtn).toBeDefined();
    editBtn.click();
    expect(panel.isDirty()).toBe(false);

    const presetButtons = () => root.querySelectorAll("button").filter((b) => b.dataset.toolPreset !== undefined);
    const pressedMap = () => Object.fromEntries(presetButtons().map((b) => [b.dataset.toolPreset!, b.getAttribute("aria-pressed")]));
    expect(pressedMap()).toEqual({ read_only: "false", coding: "false", custom: "true" });

    // Saving without changing tools preserves `toolsInherited` (omits explicit allowedTools).
    const saveBtn = () => root.querySelectorAll("button").find((b) => b.textContent === "保存")!;
    saveBtn().click();
    for (let i = 0; i < 6; i += 1) await setImmediate();
    expect(savedPayloads).toHaveLength(1);
    const firstModel = ((savedPayloads[0]!.draft as { models: Array<Record<string, unknown>> }).models)[0]!;
    expect(firstModel).not.toHaveProperty("allowedTools");

    // Re-open, click "只读" preset: updates checkboxes + marks dirty, does NOT auto-save.
    root.querySelectorAll("button").find((b) => b.textContent === "编辑")!.click();
    expect(panel.isDirty()).toBe(false);
    const roBtn = presetButtons().find((b) => b.dataset.toolPreset === "read_only")!;
    const codingBtn = presetButtons().find((b) => b.dataset.toolPreset === "coding")!;
    const customBtn = presetButtons().find((b) => b.dataset.toolPreset === "custom")!;

    roBtn.click();
    expect(panel.isDirty()).toBe(true);
    expect(savedPayloads).toHaveLength(1);
    expect(pressedMap()).toEqual({ read_only: "true", coding: "false", custom: "false" });
    const toolBoxes = root.querySelector(".ms-tools")!.querySelectorAll("input");
    expect(toolBoxes.filter((b) => b.checked)).toHaveLength(7);

    // Click "自定义" focuses the first tool box without clearing the draft.
    customBtn.click();
    expect(doc.activeElement).toBe(toolBoxes[0]);
    expect(toolBoxes.filter((b) => b.checked)).toHaveLength(7);

    // Click "编码" selects all 12 tools, then unchecking 1 flips back to "自定义".
    codingBtn.click();
    expect(pressedMap()).toEqual({ read_only: "false", coding: "true", custom: "false" });
    expect(toolBoxes.filter((b) => b.checked)).toHaveLength(12);
    toolBoxes[0]!.checked = false;
    toolBoxes[0]!.dispatch("change");
    expect(pressedMap()).toEqual({ read_only: "false", coding: "false", custom: "true" });

    // Switch back to "只读" and explicitly save -> persists the exact 7 canonical read-only tools.
    roBtn.click();
    saveBtn().click();
    for (let i = 0; i < 6; i += 1) await setImmediate();
    expect(savedPayloads).toHaveLength(2);
    const secondModel = ((savedPayloads[1]!.draft as { models: Array<Record<string, unknown>> }).models)[0]!;
    expect(secondModel.allowedTools).toEqual([...helpers.READ_ONLY_TOOLS]);
    panel.dispose();
  });

  async function openGlobalDraft() {
    const doc = new MiniDoc();
    const root = new MiniNode("div", doc);
    const { panelApi, parseInVm } = mountPanel(doc);
    const probes: Record<string, unknown>[] = [];
    const panel = panelApi.createModelSettingsPanel(root, async (name, args) => {
      if (name === "team_ui_models_list") return parseInVm('{"legacyCount":0,"presets":[],"providers":[]}');
      expect(name).toBe("team_ui_models_test");
      probes.push(args);
      return parseInVm('{"ok":true,"modelCount":1}');
    });
    const button = (action: string) => root.querySelectorAll("button").find(node => node.dataset.action === action)!;
    panel.update("global", true, "credential-origin");
    await setImmediate();
    button("add-provider").click();
    const control = (name: string) => root.querySelectorAll("input, select").find(node => node.name === name)!;
    const update = (name: string, value: string, event = "input") => {
      const input = control(name);
      input.value = value;
      input.dispatch(event);
    };
    update("id", "custom");
    update("displayName", "Custom provider");
    update("baseUrl", "https://a.example.invalid/v1");
    update("apiKeyEnv", "PROVIDER_A_ENV");
    const testConnection = async () => {
      button("test-connection").click();
      await setImmediate();
    };
    return { panel, probes, control, update, testConnection };
  }

  it.each(["", "not a URL"])("preserves ENV origin binding across an HTTP protocol switch with URL %j", async address => {
    const { panel, probes, control, update, testConnection } = await openGlobalDraft();
    expect(control("protocol").value).toBe("openai-completions");
    update("baseUrl", address);
    update("protocol", "openai-responses", "change");
    expect(control("apiKeyEnv").value).toBe("PROVIDER_A_ENV");
    update("baseUrl", "https://b.example.invalid/v1");
    expect(control("apiKeyEnv").value).toBe("");
    await testConnection();
    expect(probes).toEqual([]);
    update("apiKeyEnv", "PROVIDER_B_ENV");
    await testConnection();
    expect(probes).toMatchObject([{ scope: "global", draft: {
      protocol: "openai-responses", baseUrl: "https://b.example.invalid/v1", apiKeyEnv: "PROVIDER_B_ENV",
    } }]);
    panel.dispose();
  });

  it("clears the ENV when switching into Codex and accepts a new HTTP credential when switching back", async () => {
    const { panel, probes, control, update, testConnection } = await openGlobalDraft();
    update("baseUrl", "");
    update("protocol", "codex-cli", "change");
    expect(control("apiKeyEnv")).toMatchObject({ value: "", disabled: true });
    await testConnection();
    expect(probes).toMatchObject([{ draft: { protocol: "codex-cli", baseUrl: "http://127.0.0.1/codex-cli" } }]);
    expect(probes[0]!.draft).not.toHaveProperty("apiKeyEnv");
    update("protocol", "openai-responses", "change");
    update("baseUrl", "https://b.example.invalid/v1");
    expect(control("apiKeyEnv")).toMatchObject({ value: "", disabled: false });
    update("apiKeyEnv", "PROVIDER_B_ENV");
    await testConnection();
    expect(probes).toHaveLength(2);
    expect(probes[1]!.draft).toMatchObject({ protocol: "openai-responses", apiKeyEnv: "PROVIDER_B_ENV" });
    panel.dispose();
  });
});
