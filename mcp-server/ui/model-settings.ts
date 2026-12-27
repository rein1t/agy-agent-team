import { CLI_DEFAULT_BASE_URLS, isCliProtocol } from "../src/external/cli/protocol-metadata.js";
import { PROVIDER_PROTOCOLS as PROTOCOLS } from "../src/external/protocols.js";
import { onLocaleChange, t, tCompact, type I18nKey, type I18nParams } from "./i18n/index.js";
import { ZH_CN } from "./i18n/locales/zh-CN.js";

// Keep locale-dependent display text separate from form values. Refreshing labels in
// place preserves open disclosures, focus, busy requests, and unsaved credentials.
export type SettingsCopy = string | (() => string);
type CopyTarget = "textContent" | "title" | "placeholder" | "aria-label" | "label";
const settingsCopy = new WeakMap<HTMLElement, Map<CopyTarget, () => string>>();

export function resolveSettingsCopy(copy: SettingsCopy): string {
  return typeof copy === "function" ? copy() : copy;
}

function writeSettingsCopy(node: HTMLElement, target: CopyTarget, value: string): void {
  if (target === "textContent") {
    if (node.textContent !== value) node.textContent = value;
  } else if (node.getAttribute(target) !== value) {
    node.setAttribute(target, value);
  }
}

export function bindSettingsCopy(node: HTMLElement, target: CopyTarget, copy: SettingsCopy): void {
  let entries = settingsCopy.get(node);
  if (typeof copy === "function") {
    if (!entries) settingsCopy.set(node, entries = new Map());
    entries.set(target, copy);
    node.setAttribute("data-settings-copy", "");
  } else {
    entries?.delete(target);
    if (!entries?.size) node.removeAttribute("data-settings-copy");
  }
  writeSettingsCopy(node, target, resolveSettingsCopy(copy));
}

export function refreshSettingsCopy(root: HTMLElement): void {
  for (const node of [root, ...root.querySelectorAll<HTMLElement>("[data-settings-copy]")]) {
    settingsCopy.get(node)?.forEach((copy, target) => writeSettingsCopy(node, target, copy()));
  }
}

export function settingsDescriptorText(value: unknown, fallback: string): string {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return fallback;
  const { key, params } = value as { key?: unknown; params?: unknown };
  if (typeof key !== "string" || !Object.hasOwn(ZH_CN, key)) return fallback;
  const safeParams: Record<string, I18nParams[string]> = Object.create(null);
  if (params !== null && typeof params === "object" && !Array.isArray(params)) {
    for (const [name, param] of Object.entries(params)) {
      if (typeof param === "string" || typeof param === "number" || typeof param === "bigint" || typeof param === "boolean") {
        safeParams[name] = param;
      }
    }
  }
  return t(key as I18nKey, safeParams);
}
import { connectionDiagnosticFeedback } from "./connection-diagnostic.js";
import { glideChoice } from "./interaction-motion.js";
import { animateSection } from "./shared-transition.js";

/** App-only provider configuration. Keep credentials in the password input, never in editor state. */
export interface ModelSettingsPanel {
  update(scope: "workspace" | "global", active: boolean, contextKey: string): void;
  isDirty(): boolean;
  isBusy(): boolean;
  dispose(): void;
}

const PROTOCOL_LABELS: Record<Protocol, SettingsCopy> = {
  "codex-cli": () => t("backend.providerPreset.displayName.codex-cli"),
  "agy-cli": () => t("backend.providerPreset.displayName.agy-cli"),
  "gemini-cli": () => t("backend.providerPreset.displayName.gemini-cli"),
  "claude-cli": () => t("backend.providerPreset.displayName.claude-cli"),
  "opencode-cli": () => t("backend.providerPreset.displayName.opencode-cli"),
  "dsh-cli": () => t("backend.providerPreset.displayName.dsh-cli"),
  "openai-completions": "OpenAI Chat Completions",
  "openai-responses": "OpenAI Responses",
  anthropic: "Anthropic Messages",
  google: "Gemini API",
};
const EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const TOOLS = [
  "read_file", "write_file", "edit_file", "run_command", "list_dir", "grep_search",
  "find_files", "git_status", "git_diff", "web_fetch", "web_search", "team_send_message",
] as const;
export type ToolPreset = "read_only" | "coding" | "custom";
/** Canonical 7 read-only tools (excludes file writes, shell commands and web tools). */
export const READ_ONLY_TOOLS: readonly Tool[] = [
  "read_file", "list_dir", "grep_search", "find_files", "git_status", "git_diff", "team_send_message",
] as const;
export const CODING_TOOLS: readonly Tool[] = TOOLS;
const READ_ONLY_TOOL_SET = new Set<string>(READ_ONLY_TOOLS);
const CODING_TOOL_SET = new Set<string>(CODING_TOOLS);
const TOOL_PRESET_LABELS: ReadonlyArray<readonly [ToolPreset, I18nKey]> = [
  ["read_only", "memberDetail.updateMetrics.chip"],
  ["coding", "modelSettings.toolPresetLabels"],
  ["custom", "modelSettings.toolPresetLabels2"],
];
const LIMITS = { contextWindow: 10_000_000, maxTokens: 1_000_000, maxTurns: 1_000 } as const;
const RATE_LABELS = { input: "modelSettings.input", output: "modelSettings.output", cacheRead: "modelSettings.cacheRead", cacheWrite: "modelSettings.cacheWrite" } as const;
type RateKey = keyof typeof RATE_LABELS;
const RATE_KEYS = Object.keys(RATE_LABELS) as RateKey[];
const PROVIDER_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const ALIAS = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
const CONTROL = /[\x00-\x1f\x7f-\x9f]/u;
const PICKER_PAGE = 60;
const MAX_ENABLED = 64;
const MAX_CATALOG = 256;
const DEFAULT_CONTEXT = 128_000;
let nextPanel = 0;

type Scope = "workspace" | "global";
type Protocol = (typeof PROTOCOLS)[number];
type Effort = (typeof EFFORTS)[number];
type Tool = (typeof TOOLS)[number];
type Mode = "preset" | "custom";
type EditorAction = "fetch" | "test" | "save";
type Call = (name: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<Record<string, unknown>>;

interface CatalogModel {
  id: string;
  label?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoningEffort?: Effort;
}

interface Model extends Omit<CatalogModel, "label"> {
  alias?: string;
  maxTurns?: number;
  allowedTools?: Tool[];
  toolsInherited?: boolean;
  pricing?: Partial<Record<RateKey, number>>;
}

interface Provider {
  id: string;
  displayName: string;
  displayName_i18n?: unknown;
  protocol: Protocol;
  baseUrl: string;
  apiKeyEnv?: string;
  presetId?: string;
  models: Model[];
  credential: { configured: boolean; keyPreview?: string; envVar?: string; envDetected: boolean };
}

interface Preset extends Pick<Provider, "id" | "displayName" | "displayName_i18n" | "protocol" | "baseUrl" | "apiKeyEnv"> {
  models: CatalogModel[];
  category?: string;
  category_i18n?: unknown;
  envDetected?: boolean;
}

interface Listing { providers: Provider[]; presets: Preset[]; legacyCount: number }

interface ModelDraft {
  id: string;
  label: string;
  alias: string;
  contextWindow: string;
  maxTokens: string;
  reasoningEffort: Effort | "";
  maxTurns: string;
  allowedTools: Set<Tool>;
  inheritedTools?: Tool[];
  pricing: Partial<Record<RateKey, string>>;
}

interface Picker {
  candidates: Map<string, CatalogModel>;
  checked: Set<string>;
  search: HTMLInputElement;
  count: HTMLElement;
  options: HTMLElement;
  more: HTMLButtonElement;
  limit: number;
}

interface ConnectionValues {
  id: string;
  name: string;
  protocol: string;
  address: string;
  env: string;
}

interface Editor {
  existing?: Provider;
  mode: Mode;
  baseline: string;
  probe?: AbortController;
  envClearedForOrigin?: boolean;
  form: HTMLFormElement;
  fields: HTMLFieldSetElement;
  disclosure: HTMLDetailsElement;
  id: HTMLInputElement;
  displayName: HTMLInputElement;
  protocol: HTMLSelectElement;
  baseUrl: HTMLInputElement;
  apiKeyEnv: HTMLInputElement;
  password: HTMLInputElement;
  clearKey: HTMLInputElement;
  clearLabel: HTMLElement;
  credential: HTMLElement;
  preset: HTMLSelectElement;
  pickerSection: HTMLElement;
  picker?: Picker;
  modelList: HTMLElement;
  modelCount: HTMLElement;
  models: Map<string, ModelDraft>;
  modelNodes: Map<string, { row: HTMLElement; details: HTMLDetailsElement; summary: HTMLElement; alias: HTMLInputElement; caption: HTMLElement; numeric: Record<keyof typeof LIMITS, HTMLInputElement>; rates: Map<RateKey, HTMLInputElement>; tools: HTMLElement }>;
  manual: HTMLInputElement;
  manualToggle: HTMLButtonElement;
  discard: HTMLElement;
  issue?: { control: HTMLElement; note: HTMLElement; describedBy: string | null };
  feedback: HTMLElement;
  fetchButton: HTMLButtonElement;
  testButton: HTMLButtonElement;
  saveButton: HTMLButtonElement;
  cancelButton: HTMLButtonElement;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function text(value: unknown, limit: number): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= limit && !CONTROL.test(value) ? value : undefined;
}

function choice<T extends string>(choices: readonly T[], value: unknown): T | undefined {
  return choices.find((option) => option === value);
}

function integer(value: unknown, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : undefined;
}

function parseCatalogModel(value: unknown): CatalogModel | undefined {
  const item = record(value);
  const id = text(item?.id ?? value, 200)?.trim();
  if (!id?.trim()) return undefined;
  return {
    id,
    label: text(item?.label, 300),
    contextWindow: integer(item?.contextWindow, 1, LIMITS.contextWindow),
    maxTokens: integer(item?.maxTokens, 1, LIMITS.maxTokens),
    reasoningEffort: choice(EFFORTS, item?.reasoningEffort),
  };
}

function parseCatalog(value: unknown): CatalogModel[] {
  if (!Array.isArray(value) || value.length > MAX_CATALOG) throw new Error("invalid model catalog");
  const models = new Map<string, CatalogModel>();
  for (const entry of value) {
    const model = parseCatalogModel(entry);
    if (model && !models.has(model.id)) models.set(model.id, model);
  }
  if (value.length && !models.size) throw new Error("invalid model catalog");
  return [...models.values()];
}

function parseProviderBase(value: unknown): Omit<Preset, "models"> {
  const row = record(value);
  const id = text(row?.id, 64);
  const displayName = text(row?.displayName, 120);
  const protocol = choice(PROTOCOLS, row?.protocol);
  const baseUrl = text(row?.baseUrl, 2048);
  if (!id || !PROVIDER_ID.test(id) || !displayName || !protocol || !baseUrl) throw new Error("invalid provider");
  try { new URL(baseUrl); } catch { throw new Error("invalid provider base URL"); }
  const env = text(row?.apiKeyEnv, 128);
  return { id, displayName, displayName_i18n: row?.displayName_i18n, protocol, baseUrl, apiKeyEnv: env && ENV_NAME.test(env) ? env : undefined };
}

function parseSavedModel(value: unknown): Model {
  const row = record(value);
  const parsed = parseCatalogModel(row);
  if (!row || !parsed) throw new Error("invalid saved model");
  const { id, contextWindow, maxTokens, reasoningEffort } = parsed;
  const allowed = row.allowedTools;
  const allowedTools = Array.isArray(allowed) ? TOOLS.filter((tool) => allowed.includes(tool)) : undefined;
  const rawPricing = record(row.pricing);
  const pricing: Model["pricing"] = {};
  for (const key of RATE_KEYS) {
    const rate = rawPricing?.[key];
    if (rate === undefined) continue;
    if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0 || rate > 100_000) throw new Error("invalid model rate");
    pricing[key] = rate;
  }
  return {
    id, contextWindow, maxTokens, reasoningEffort,
    alias: text(row.alias, 256),
    maxTurns: integer(row.maxTurns, 1, LIMITS.maxTurns),
    allowedTools, toolsInherited: row.toolsInherited === true, pricing,
  };
}

function parseListing(value: unknown): Listing {
  const listing = record(value);
  const legacyCount = integer(listing?.legacyCount, 0, Number.MAX_SAFE_INTEGER);
  if (!Array.isArray(listing?.providers) || !Array.isArray(listing?.presets) || legacyCount === undefined) throw new Error("invalid listing");
  return {
    legacyCount,
    providers: listing.providers.map((value: unknown): Provider => {
      const row = record(value);
      const credential = record(row?.credential);
      if (!Array.isArray(row?.models) || !credential) throw new Error("invalid provider row");
      const preview = text(credential.keyPreview, 40);
      const envVar = text(credential.envVar, 128);
      const presetId = text(row.presetId, 64);
      return {
        ...parseProviderBase(row),
        presetId: presetId && PROVIDER_ID.test(presetId) ? presetId : undefined,
        models: row.models.map(parseSavedModel),
        credential: {
          configured: credential.configured === true,
          // Render only an explicitly masked preview, never a full value even if malformed.
          keyPreview: preview === "••••••••" ? preview : undefined,
          envVar: envVar && ENV_NAME.test(envVar) ? envVar : undefined,
          envDetected: credential.envDetected === true,
        },
      };
    }),
    presets: listing.presets.map((value: unknown): Preset => {
      const row = record(value);
      const base = parseProviderBase(row);
      const envDetected = base.apiKeyEnv && typeof row?.envDetected === "boolean" ? row.envDetected : undefined;
      return { ...base, models: parseCatalog(row?.models), envDetected, category: text(row?.category, 120), category_i18n: row?.category_i18n };
    }),
  };
}

function providerName(provider: Pick<Provider, "displayName" | "displayName_i18n">): string {
  return settingsDescriptorText(provider.displayName_i18n, provider.displayName);
}

function editable(model: CatalogModel & Partial<Model>): ModelDraft {
  return {
    id: model.id, label: model.label ?? "", alias: model.alias ?? "",
    contextWindow: model.contextWindow?.toString() ?? "", maxTokens: model.maxTokens?.toString() ?? "",
    reasoningEffort: model.reasoningEffort ?? "", maxTurns: model.maxTurns?.toString() ?? "",
    allowedTools: allowedToolsFor(model),
    inheritedTools: model.toolsInherited ? model.allowedTools : undefined,
    pricing: Object.fromEntries(RATE_KEYS.map(key => [key, model.pricing?.[key]?.toString() ?? ""])),
  };
}

/** A new draft starts with every tool enabled; an explicitly saved list keeps its own selection. */
export function allowedToolsFor(model: { allowedTools?: readonly Tool[] }): Set<Tool> {
  return new Set<Tool>(model.allowedTools ?? TOOLS);
}

/** Match an exact built-in preset (read_only or coding), or report custom for any other selection. */
export function detectToolPreset(tools: Iterable<string>): ToolPreset {
  const selected = new Set(tools);
  if (selected.size === CODING_TOOL_SET.size && [...selected].every((tool) => CODING_TOOL_SET.has(tool))) {
    return "coding";
  }
  if (selected.size === READ_ONLY_TOOL_SET.size && [...selected].every((tool) => READ_ONLY_TOOL_SET.has(tool))) {
    return "read_only";
  }
  return "custom";
}

/** Return a fresh draft tool list for a built-in quick preset. */
export function toolsForPreset(preset: Exclude<ToolPreset, "custom">): Tool[] {
  return preset === "read_only" ? [...READ_ONLY_TOOLS] : [...CODING_TOOLS];
}

/** Reflect the active tool selection across quick preset toggle buttons. */
export function syncToolPresetButtons(
  buttons: Iterable<{ dataset: { toolPreset?: string }; setAttribute(name: string, value: string): void }>,
  tools: Iterable<string>,
): ToolPreset {
  const active = detectToolPreset(tools);
  for (const btn of buttons) {
    btn.setAttribute("aria-pressed", String(btn.dataset.toolPreset === active));
  }
  return active;
}

export type ModeSwitchDecision = "noop" | "switch" | "confirm";

/** Mode switches only touch a pristine new-provider draft; dirty drafts need explicit confirmation. */
export function modeSwitchDecision(options: {
  current: "preset" | "custom";
  next: "preset" | "custom";
  existing: boolean;
  busy: boolean;
  dirty: boolean;
}): ModeSwitchDecision {
  if (options.busy || options.existing || options.current === options.next) return "noop";
  return options.dirty ? "confirm" : "switch";
}

function loopback(host: string): boolean {
  return /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]|\[::ffff:7f[\da-f]{2}:[\da-f]{1,4}\])$/iu.test(host);
}

export function createModelSettingsPanel(root: HTMLElement, call: Call, onStateChange?: () => void): ModelSettingsPanel {
  const doc = root.ownerDocument;
  const panelId = ++nextPanel;
  let nextHint = 0;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, name?: string, text?: SettingsCopy): HTMLElementTagNameMap[K] => {
    const node = doc.createElement(tag);
    if (name) node.className = name;
    if (text !== undefined) bindSettingsCopy(node, "textContent", text);
    return node;
  };
  const button = (label: SettingsCopy, name = ""): HTMLButtonElement => {
    const node = el("button", `ms-button${name ? ` ${name}` : ""}`, label);
    node.type = "button";
    return node;
  };
  const input = (type: string, placeholder: SettingsCopy = "", maxLength?: number): HTMLInputElement => {
    const node = el("input", "ms-input");
    node.type = type;
    bindSettingsCopy(node, "placeholder", placeholder);
    node.spellcheck = false;
    node.setAttribute("autocapitalize", "off");
    if (maxLength !== undefined) node.maxLength = maxLength;
    return node;
  };
  const field = (label: SettingsCopy, control: HTMLInputElement | HTMLSelectElement, hint?: SettingsCopy): HTMLElement => {
    const node = el("label", "ms-field");
    node.append(el("span", "ms-label", label), control);
    if (!hint) return node;
    const wrapper = el("div", "ms-field");
    const description = el("span", "ms-caption", hint);
    description.id = `ms-hint-${panelId}-${++nextHint}`;
    control.setAttribute("aria-describedby", description.id);
    wrapper.append(node, description);
    return wrapper;
  };
  const option = (value: string, label: SettingsCopy): HTMLOptionElement => {
    const item = el("option", "", label);
    item.value = value;
    return item;
  };
  const actions = (...children: Node[]): HTMLDivElement => {
    const row = el("div", "ms-actions");
    row.append(...children);
    return row;
  };
  const status = (): HTMLParagraphElement => {
    const node = el("p", "ms-status");
    node.setAttribute("role", "status");
    node.setAttribute("aria-atomic", "true");
    return node;
  };
  function setStatus(node: HTMLElement, message: SettingsCopy, tone: "error" | "success" | "neutral" = "neutral"): void {
    bindSettingsCopy(node, "textContent", message);
    node.classList.toggle("ms-error", tone === "error");
    node.classList.toggle("ms-success", tone === "success");
  }

  const panel = el("section", "ms-panel");
  bindSettingsCopy(panel, "aria-label", () => t("settings.connection.modelProviders"));
  panel.hidden = true;
  const header = el("header", "ms-header");
  const intro = el("div", "ms-copy");
  intro.append(el("h3", "ms-heading", () => t("settings.connection.modelProviders")), el("p", "ms-caption", () => t("modelSettings.createModelSettingsPanel.caption")));
  const add = button(() => t("modelSettings.createModelSettingsPanel.add"), "ms-primary");
  add.dataset.action = "add-provider";
  header.append(intro, add);
  const feedback = status();
  const retry = button(() => t("modelSettings.createModelSettingsPanel.retry"));
  retry.hidden = true;
  const legacy = el("p", "ms-caption");
  legacy.hidden = true;
  const newMount = el("div", "ms-new-mount");
  const list = el("div", "ms-list");
  panel.append(header, feedback, retry, legacy, list, newMount);
  root.replaceChildren(panel);

  let scope: Scope = "global";
  let contextKey = "";
  let active = false;
  let disposed = false;
  let generation = 0;
  let writing = false;
  let loading = false;
  let listing: Listing | undefined;
  let editor: Editor | undefined;
  let confirmId: string | undefined;
  let listButtons: HTMLButtonElement[] = [];
  const editButtons = new Map<string, HTMLButtonElement>();
  const deleteButtons = new Map<string, HTMLButtonElement>();
  let confirmButton: HTMLButtonElement | undefined;

  function closeEditor(): void {
    const previous = editor;
    if (!previous) return;
    editor = undefined;
    previous.password.value = "";
    previous.form.remove();
    previous.probe?.abort();
  }

  function draftValues(target: Editor): string {
    // Only committed draft values matter. Picker filters, pending checkboxes and disclosure are view state.
    return JSON.stringify([
      target.mode === "preset" ? target.preset.value : "", target.id.value.trim(), target.displayName.value.trim(),
      target.protocol.value, target.baseUrl.value.trim(), target.apiKeyEnv.value.trim(), target.clearKey.checked,
      [...target.models.values()].map((model) => {
        const controls = target.modelNodes.get(model.id);
        return [model.id, model.alias.trim(), model.contextWindow, model.maxTokens, model.reasoningEffort, model.maxTurns,
          TOOLS.filter((tool) => model.allowedTools.has(tool)), model.pricing,
          [...Object.values(controls?.numeric ?? {}), ...controls?.rates.values() ?? []].some((node) => node.validity.badInput)];
      }),
    ]);
  }

  function isDirty(): boolean {
    // Never include the password in a snapshot or a serialized draft.
    return !!editor && (editor.password.value.length > 0 || draftValues(editor) !== editor.baseline);
  }

  function syncDisabled(): void {
    add.disabled = writing || loading || !listing;
    retry.disabled = loading || writing;
    for (const item of listButtons) item.disabled = writing;
    if (editor) {
      const pending = writing || !!editor.probe;
      editor.fields.disabled = writing;
      editor.fields.setAttribute("aria-busy", String(writing));
      editor.fetchButton.disabled = pending;
      editor.testButton.disabled = pending;
      editor.saveButton.disabled = pending;
      editor.cancelButton.disabled = writing;
    }
  }

  function setWriting(value: boolean): void {
    if (writing === value) return;
    writing = value;
    syncDisabled();
    onStateChange?.();
  }

  function credentialBadge(provider: Provider): HTMLElement {
    const { credential } = provider;
    const local = loopback(new URL(provider.baseUrl).hostname);
    const ready = credential.configured || local;
    const label = () => tCompact(local ? "modelSettings.credentialBadge.credentialsState" : ready ? "modelSettings.credentialBadge.credentialsState2" : "modelSettings.credentialBadge.credentialsState3");
    const state = el("span", `ms-credential${ready ? " ms-detected" : ""}`, label);
    const auth = () => local ? t("modelSettings.credentialBadge.auth") : credential.envDetected ? t("modelSettings.credentialBadge.auth2", { envVar: credential.envVar ?? "" }).trim()
      : credential.keyPreview ? t("modelSettings.credentialBadge.auth3", { keyPreview: credential.keyPreview }) : credential.envVar ? t("modelSettings.credentialBadge.auth4", { envVar: credential.envVar }) : t("modelSettings.credentialBadge.auth5");
    bindSettingsCopy(state, "title", () => `${auth()} · ${resolveSettingsCopy(PROTOCOL_LABELS[provider.protocol])} · ${provider.baseUrl}`);
    return state;
  }

  function renderList(): void {
    newMount.replaceChildren();
    list.replaceChildren();
    listButtons = [];
    editButtons.clear();
    deleteButtons.clear();
    confirmButton = undefined;
    const names = listing?.providers ?? [];
    legacy.hidden = !listing?.legacyCount;
    bindSettingsCopy(legacy, "textContent", () => listing?.legacyCount ? t("modelSettings.renderList.legacyTextContent", { legacyCount: listing.legacyCount }) : "");
    if (editor && !editor.existing) newMount.append(editor.form);
    if (listing && !names.length && !editor) list.append(el("p", "ms-empty", () => t("modelSettings.renderList.empty")));
    for (const provider of names) {
      const item = el("div", "ms-card");
      item.dataset.providerId = provider.id;
      const row = el("div", "ms-provider");
      const info = el("div", "ms-copy");
      const title = el("div", "ms-provider-title");
      title.append(el("h4", "ms-subheading", () => providerName(provider)));
      if (!provider.presetId) title.append(el("span", "ms-caption", () => t("modelSettings.toolPresetLabels2")));
      const credential = credentialBadge(provider);
      credential.id = `ms-hint-${panelId}-${++nextHint}`;
      info.append(title, actions(credential, el("span", "ms-caption", () => t("modelSettings.renderList.caption", { modelsCount: provider.models.length }))));
      const expanded = editor?.existing?.id === provider.id;
      const edit = button(() => expanded ? t("chrome.stats.collapseModels") : t("modelSettings.renderList.edit"), "ms-quiet");
      edit.dataset.action = "edit-provider";
      bindSettingsCopy(edit, "aria-label", () => `${expanded ? t("chrome.stats.collapseModels") : t("modelSettings.renderList.edit")} ${providerName(provider)}`);
      edit.setAttribute("aria-describedby", credential.id);
      edit.setAttribute("aria-expanded", String(expanded));
      edit.addEventListener("click", () => guardEditorChange(edit, () => expanded ? dismissEditor() : openEditor(provider)));
      editButtons.set(provider.id, edit);
      const remove = button(() => t("diff.createDiffView.minusStat"), "ms-quiet ms-danger");
      remove.dataset.action = "delete-provider";
      deleteButtons.set(provider.id, remove);
      bindSettingsCopy(remove, "aria-label", () => t("modelSettings.renderList.setAttribute", { displayName: providerName(provider) }));
      remove.setAttribute("aria-expanded", String(confirmId === provider.id));
      remove.addEventListener("click", () => guardEditorChange(remove, () => {
        closeEditor();
        confirmId = confirmId === provider.id ? undefined : provider.id;
        renderList();
        (confirmButton ?? deleteButtons.get(provider.id))?.focus();
      }));
      listButtons.push(edit, remove);
      const rowActions = actions(edit, remove);
      rowActions.classList.add("ms-provider-actions");
      row.append(info, rowActions);
      item.append(row);
      if (expanded && editor) item.append(editor.form);
      if (confirmId === provider.id) {
        const confirmation = el("div", "ms-confirm");
        const confirm = button(() => t("modelSettings.renderList.confirm"), "ms-danger");
        confirm.dataset.action = "confirm-delete";
        const cancel = button(() => t("modelSettings.renderList.cancel"));
        cancel.dataset.action = "cancel-delete";
        confirm.addEventListener("click", () => void deleteProvider(provider.id));
        cancel.addEventListener("click", () => {
          confirmId = undefined;
          renderList();
          deleteButtons.get(provider.id)?.focus();
        });
        confirmButton = confirm;
        listButtons.push(cancel, confirm);
        confirmation.append(el("p", "ms-caption", () => t("modelSettings.renderList.caption2", { displayName: providerName(provider) })), actions(cancel, confirm));
        item.append(confirmation);
      }
      list.append(item);
    }
    add.setAttribute("aria-expanded", String(!!editor && !editor.existing));
    syncDisabled();
  }

  function guardEditorChange(trigger: HTMLButtonElement, change: () => void): void {
    if (!active || writing) return;
    const target = editor;
    if (!target || !isDirty()) { change(); return; }
    const stay = button(() => t("chrome.discard.stay"));
    const discard = button(() => t("chrome.discard.confirm"), "ms-danger");
    target.discard.replaceChildren(el("p", "ms-caption", () => t("modelSettings.guardEditorChange.caption")), actions(stay, discard));
    target.discard.hidden = false;
    stay.addEventListener("click", () => {
      target.discard.hidden = true;
      if (target === editor && active) trigger.focus();
    });
    discard.addEventListener("click", () => {
      if (target !== editor || !active || writing) return;
      target.password.value = "";
      change();
    });
    stay.focus();
  }

  function dismissEditor(): void {
    if (!active || writing || !editor) return;
    const id = editor.existing?.id;
    closeEditor();
    renderList();
    (id ? editButtons.get(id) : add)?.focus();
  }

  function currentUrl(value: string): URL | undefined {
    try {
      const url = new URL(value.trim());
      return url.protocol === "http:" || url.protocol === "https:" ? url : undefined;
    } catch { return undefined; }
  }

  function updateCredential(target: Editor): void {
    const url = currentUrl(target.baseUrl.value);
    const local = isCliProtocol(target.protocol.value) || (!!url && loopback(url.hostname));
    const env = target.apiKeyEnv.value.trim();
    const stored = target.existing?.credential;
    const sameOrigin = !!url && !!target.existing && url.origin === currentUrl(target.existing.baseUrl)?.origin;
    const canClear = !local && sameOrigin && !!stored?.keyPreview;
    if (local) target.password.value = "";
    if (!canClear) target.clearKey.checked = false;
    target.clearLabel.hidden = !canClear;
    target.clearKey.disabled = !canClear;
    target.password.disabled = local || target.clearKey.checked;
    target.apiKeyEnv.disabled = local;
    const validEnv = ENV_NAME.test(env);
    bindSettingsCopy(target.password, "placeholder", () => local ? t("modelSettings.updateCredential.passwordPlaceholder")
      : validEnv && (target.mode === "preset" || !canClear) ? t("modelSettings.updateCredential.passwordPlaceholder2", { env })
      : canClear && !target.clearKey.checked ? t("modelSettings.updateCredential.passwordPlaceholder3") : t("modelSettings.updateCredential.passwordPlaceholder4"));
    const envRows = listing?.providers.filter((provider) => provider.credential.envVar === env) ?? [];
    // The default ENV reading is for the selected preset and its own source, not an arbitrary override.
    const preset = target.mode === "preset" ? listing?.presets.find((entry) => entry.id === target.preset.value) : undefined;
    const presetStatus = preset && url && preset.apiKeyEnv === env && currentUrl(preset.baseUrl)?.origin === url.origin
      ? preset.envDetected : undefined;
    const envDetected = presetStatus === true || envRows.some((provider) => provider.credential.envDetected);
    bindSettingsCopy(target.credential, "textContent", () => {
      const hints: string[] = [];
      if (local) hints.push(t("modelSettings.updateCredential.push"));
      else {
        if (env && !validEnv) hints.push(t("modelSettings.updateCredential.push2"));
        if (validEnv) hints.push(envDetected ? t("modelSettings.updateCredential.push3", { env })
          : presetStatus !== undefined || envRows.length ? t("modelSettings.updateCredential.push4", { env })
          : t("modelSettings.updateCredential.push5", { env }));
        if (canClear) hints.push(target.clearKey.checked ? t("modelSettings.updateCredential.push6") : t("modelSettings.updateCredential.push7", { keyPreview: stored?.keyPreview ?? "" }));
        if (target.envClearedForOrigin) hints.push(t("modelSettings.updateCredential.push8"));
        else if (target.existing && url && !sameOrigin) hints.push(t("modelSettings.updateCredential.push9"));
        if (!hints.length) hints.push(t("modelSettings.updateCredential.push10"));
      }
      return hints.join(" ");
    });
    target.credential.classList.toggle("ms-auth-ready", local || envDetected || (canClear && !target.clearKey.checked && !env));
    target.credential.classList.toggle("ms-auth-warn", !local && (env ? !envDetected : !canClear || target.clearKey.checked));
  }

  function defaultId(preset: Preset): string {
    const used = new Set(listing?.providers.map((row) => row.id) ?? []);
    for (let i = 2, id = preset.id; ; i++) {
      if (!used.has(id)) return id;
      const suffix = `-${i}`;
      id = preset.id.slice(0, 64 - suffix.length) + suffix;
    }
  }

  function applyPreset(target: Editor, preset: Preset): void {
    if (!target.existing) target.id.value = defaultId(preset);
    target.displayName.value = preset.displayName;
    target.protocol.value = preset.protocol;
    target.baseUrl.value = preset.baseUrl;
    target.apiKeyEnv.value = preset.apiKeyEnv ?? "";
  }

  function openEditor(existing?: Provider): void {
    if (!active || writing || !listing) return;
    confirmId = undefined;
    setStatus(feedback, "");
    closeEditor();
    const form = el("form", "ms-editor");
    form.autocomplete = "off";
    form.noValidate = true;
    const fields = el("fieldset", "ms-fields");
    const legend = el("legend", "ms-subheading", () => existing ? t("modelSettings.openEditor.providerEditorHeading") : t("modelSettings.createModelSettingsPanel.add"));
    fields.append(legend);

    const modeControls = el("div", "ms-mode");
    modeControls.setAttribute("role", "group");
    bindSettingsCopy(modeControls, "aria-label", () => t("modelSettings.openEditor.setAttribute"));
    const presetMode = button(() => t("modelSettings.openEditor.presetMode"));
    presetMode.dataset.mode = "preset";
    const customMode = button(() => t("modelSettings.openEditor.customMode"));
    customMode.dataset.mode = "custom";
    modeControls.append(presetMode, customMode);
    const modeFixed = el("p", "ms-caption ms-mode-fixed");
    modeFixed.hidden = true;
    const modeConfirm = el("div", "ms-confirm ms-mode-confirm");
    let modeConfirmTarget: Mode | undefined;
    modeConfirm.hidden = true;
    const modeConfirmCopy = el("p", "ms-caption");
    const modeConfirmSwitch = button(() => t("modelSettings.openEditor.modeConfirmSwitch"), "ms-danger");
    modeConfirmSwitch.dataset.action = "switch-mode";
    const modeConfirmStay = button(() => t("chrome.discard.stay"));
    modeConfirmStay.dataset.action = "stay";
    modeConfirm.append(modeConfirmCopy, actions(modeConfirmStay, modeConfirmSwitch));
    const modeHint = el("p", "ms-caption");
    const primary = el("div", "ms-source-primary");
    const disclosure = el("details", "ms-provider-advanced");
    const advanced = el("div", "ms-provider-advanced-fields");
    disclosure.append(el("summary", "", () => t("modelSettings.openEditor.el")), advanced);
    fields.append(modeControls, modeFixed, modeConfirm, modeHint, primary, disclosure);

    const presets = new Map(listing.presets.map((entry) => [entry.id, entry]));
    const preset = el("select", "ms-input");
    preset.dataset.providerPreset = "";
    const presetIds = [...new Set([...presets.keys(), ...(existing?.presetId ? [existing.presetId] : [])])].sort();
    const localPresets = el("optgroup");
    const cloudPresets = el("optgroup");
    bindSettingsCopy(localPresets, "label", () => t("modelSettings.presetGroup.local"));
    bindSettingsCopy(cloudPresets, "label", () => t("modelSettings.presetGroup.cloud"));
    for (const id of presetIds) {
      const entry = presets.get(id);
      const localCategory = "backend.providerPreset.category.local";
      const isLocal = record(entry?.category_i18n)?.key === localCategory ||
        entry?.category === ZH_CN[localCategory] || isCliProtocol(entry?.protocol ?? existing?.protocol);
      (isLocal ? localPresets : cloudPresets).append(option(id, entry ? () => providerName(entry) : id));
    }
    for (const group of [localPresets, cloudPresets]) {
      if (group.children.length) preset.append(group);
    }
    preset.value = existing?.presetId ?? presetIds[0] ?? "";
    presetMode.disabled = !presetIds.length;
    const id = input("text", "my-provider", 64);
    id.value = existing?.id ?? "";
    id.readOnly = !!existing;
    id.name = "id";
    const displayName = input("text", () => t("modelSettings.openEditor.displayName"), 120);
    displayName.value = existing?.displayName ?? "";
    displayName.name = "displayName";
    const protocol = el("select", "ms-input");
    for (const name of PROTOCOLS) protocol.append(option(name, PROTOCOL_LABELS[name]));
    protocol.value = existing?.protocol ?? "openai-completions";
    protocol.name = "protocol";
    const baseUrl = input("url", "https://api.example.com/v1", 2048);
    baseUrl.value = existing?.baseUrl ?? "";
    baseUrl.name = "baseUrl";
    const apiKeyEnv = input("text", () => t("modelSettings.openEditor.apiKeyEnv"), 128);
    apiKeyEnv.value = existing?.apiKeyEnv ?? "";
    apiKeyEnv.name = "apiKeyEnv";
    const password = input("password", "", 4096);
    password.autocomplete = "new-password";
    const clearKey = el("input");
    clearKey.type = "checkbox";
    const clearLabel = el("label", "ms-check");
    clearLabel.append(clearKey, el("span", "", () => t("modelSettings.openEditor.el2")));
    const credential = status();
    credential.classList.add("ms-auth-hint");
    credential.id = `ms-hint-${panelId}-${++nextHint}`;
    password.setAttribute("aria-describedby", credential.id);
    const presetField = field(() => t("modelSettings.openEditor.presetField"), preset);
    const idField = field(() => t("modelSettings.openEditor.idField"), id, () => existing ? t("modelSettings.openEditor.idField2") : t("modelSettings.openEditor.idField3"));
    const nameField = field(() => t("modelSettings.openEditor.nameField"), displayName);
    const protocolField = field(() => t("modelSettings.openEditor.protocolField"), protocol);
    const addressField = field(() => t("modelSettings.openEditor.addressField"), baseUrl);
    const environmentField = field(() => t("modelSettings.openEditor.environmentField"), apiKeyEnv);
    const envLabel = environmentField.querySelector<HTMLElement>(".ms-label")!;
    const passwordField = field(() => t("modelSettings.openEditor.passwordField"), password);
    const restore = button(() => t("modelSettings.openEditor.restore"), "ms-quiet");
    restore.dataset.action = "restore-preset";
    const defaults = actions(restore, el("p", "ms-caption", () => t("modelSettings.openEditor.caption")));

    const fetchButton = button(() => t("modelSettings.openEditor.fetchButton"), "ms-quiet");
    fetchButton.dataset.action = "fetch-models";
    const testButton = button(() => t("modelSettings.openEditor.testButton"), "ms-quiet");
    testButton.dataset.action = "test-connection";
    const pickerSection = el("section", "ms-picker");
    pickerSection.hidden = true;
    const modelList = el("div", "ms-models");
    const modelSection = el("section", "ms-model-section");
    const modelHeader = el("header", "ms-header");
    const modelCount = el("p", "ms-caption ms-model-count");
    const heading = el("div", "ms-copy");
    heading.append(el("h5", "ms-subheading", () => t("modelSettings.openEditor.subheading")), modelCount);
    modelHeader.append(heading, actions(fetchButton, testButton));
    const manual = input("text", () => t("modelSettings.openEditor.manual"), 200);
    manual.name = "manualModelId";
    const manualToggle = button(() => t("modelSettings.openEditor.manualToggle"), "ms-manual-toggle");
    const manualAdd = button(() => t("modelSettings.openEditor.manualAdd"));
    const manualRow = actions(field(() => t("modelSettings.openEditor.manualRow"), manual), manualAdd);
    manualRow.classList.add("ms-manual-row");
    manualRow.hidden = true;
    manualRow.id = `ms-hint-${panelId}-${++nextHint}`;
    manualToggle.setAttribute("aria-controls", manualRow.id);
    manualToggle.setAttribute("aria-expanded", "false");
    const note = status();
    modelSection.append(modelHeader, note, pickerSection, modelList, actions(manualToggle), manualRow);
    fields.append(modelSection);
    const saveButton = button(() => t("common.save"), "ms-primary");
    saveButton.dataset.action = "save";
    const cancel = button(() => t("common.cancel"));
    const footer = actions(cancel, saveButton);
    footer.classList.add("ms-footer");
    const discard = el("div", "ms-confirm ms-draft-discard");
    discard.hidden = true;
    form.append(fields, discard, footer);

    const selected = presets.get(preset.value);
    const pristineConnection = (entry: Preset | undefined): ConnectionValues => entry
      ? { id: defaultId(entry), name: entry.displayName, protocol: entry.protocol, address: entry.baseUrl, env: entry.apiKeyEnv ?? "" }
      : { id: "", name: "", protocol: "openai-completions", address: "", env: "" };
    const modePristine: Record<Mode, ConnectionValues> = {
      preset: pristineConnection(selected), custom: pristineConnection(undefined),
    };
    const mode = existing ? (existing.presetId ? "preset" : "custom") : selected ? "preset" : "custom";
    const models = new Map(existing?.models.map((model) => [model.id, editable({ ...model, label: selected?.models.find((entry) => entry.id === model.id)?.label })]));
    const target: Editor = {
      existing, mode, baseline: "", form, fields, disclosure, id, displayName, protocol, baseUrl, apiKeyEnv, password, clearKey, clearLabel, credential, preset,
      models, modelNodes: new Map(), pickerSection, modelList, modelCount, manual, manualToggle, discard,
      feedback: note, fetchButton, testButton, saveButton, cancelButton: cancel,
    };
    const captureConnection = () => ({ id: id.value, name: displayName.value, protocol: protocol.value, address: baseUrl.value, env: apiKeyEnv.value });
    function setConnection(values: ConnectionValues): void {
      id.value = values.id;
      displayName.value = values.name;
      protocol.value = values.protocol;
      baseUrl.value = values.address;
      apiKeyEnv.value = values.env;
    }
    if (!existing && mode === "preset" && selected) applyPreset(target, selected);
    let typedOrigin = currentUrl(baseUrl.value)?.origin;
    // ENV entered without an address binds to the first valid origin. An ENV
    // belonging to an already-selected source must not follow manual URL edits.
    let envOrigin = typedOrigin;
    const onConnectionChange = (preserveEnvBinding = false): void => {
      const origin = currentUrl(baseUrl.value)?.origin;
      if (origin !== typedOrigin) {
        password.value = "";
        clearKey.checked = false;
      }
      if (!preserveEnvBinding) {
        envOrigin = origin;
        target.envClearedForOrigin = false;
      } else if (origin !== undefined) {
        if (envOrigin !== undefined && envOrigin !== origin && apiKeyEnv.value) {
          apiKeyEnv.value = "";
          target.envClearedForOrigin = true;
        }
        envOrigin = origin;
      }
      typedOrigin = origin;
      defaults.hidden = !presets.has(preset.value);
      closePicker(target);
      for (const model of models.values()) updateModelCaption(target, model);
      updateCredential(target);
    };
    function renderMode(): void {
      const builtIn = target.mode === "preset";
      presetMode.setAttribute("aria-pressed", String(builtIn));
      customMode.setAttribute("aria-pressed", String(!builtIn));
      modeControls.hidden = !!existing;
      modeFixed.hidden = !existing;
      if (existing) bindSettingsCopy(modeFixed, "textContent", () => builtIn ? t("modelSettings.renderMode.modeFixedTextContent") : t("modelSettings.renderMode.modeFixedTextContent2"));
      bindSettingsCopy(modeHint, "textContent", () => builtIn ? t("modelSettings.renderMode.modeHintTextContent") : t("modelSettings.renderMode.modeHintTextContent2"));
      bindSettingsCopy(envLabel, "textContent", () => builtIn ? t("modelSettings.renderMode.envLabelTextContent") : t("modelSettings.openEditor.environmentField"));
      primary.replaceChildren(...(builtIn ? [presetField, passwordField, credential]
        : [idField, nameField, addressField, protocolField, passwordField, credential]));
      advanced.replaceChildren(...(builtIn ? [addressField, environmentField, clearLabel, defaults] : [environmentField, clearLabel]));
      disclosure.open = false;
      refreshSettingsCopy(form);
    }
    function modeDirty(): boolean {
      return target.models.size > 0 || !!target.picker?.checked.size || !!manual.value.trim() || password.value.length > 0
        || JSON.stringify(captureConnection()) !== JSON.stringify(modePristine[target.mode]);
    }
    function applyMode(next: Mode): void {
      if (writing || editor !== target || target.existing) return;
      const previous = modeControls.querySelector('[aria-pressed="true"]')?.getBoundingClientRect();
      modeConfirm.hidden = true;
      modeConfirmTarget = undefined;
      manual.value = "";
      manualRow.hidden = true;
      manualToggle.setAttribute("aria-expanded", "false");
      password.value = "";
      clearKey.checked = false;
      target.mode = next;
      setConnection(modePristine[next]);
      const cleared = target.models.size > 0;
      target.models.clear();
      clearFieldIssue(target);
      renderMode();
      renderModels(target);
      onConnectionChange();
      invalidateProbe(target);
      (next === "preset" ? preset : id).focus();
      glideChoice(modeControls, previous);
      animateSection(primary, next === "preset");
      if (cleared) setStatus(note, () => t("modelSettings.applyMode.setStatus"), "neutral");
    }
    function switchMode(next: Mode): void {
      const decision = modeSwitchDecision({
        current: target.mode, next, existing: !!target.existing, busy: writing || target !== editor, dirty: modeDirty(),
      });
      if (decision === "switch") { applyMode(next); return; }
      if (decision !== "confirm") return;
      modeConfirmTarget = next;
      bindSettingsCopy(modeConfirmCopy, "textContent", () => t("modelSettings.switchMode.modeConfirmCopyTextContent"));
      modeConfirm.hidden = false;
      modeConfirmStay.focus();
    }
    editor = target;
    renderMode();
    renderModels(target);
    onConnectionChange();
    target.baseline = draftValues(target);
    renderList();
    (mode === "preset" ? preset : existing ? displayName : id).focus();
    animateSection(form, false);
    presetMode.addEventListener("click", () => switchMode("preset"));
    customMode.addEventListener("click", () => switchMode("custom"));
    modeConfirmSwitch.addEventListener("click", () => {
      const next = modeConfirmTarget;
      if (next) applyMode(next);
    });
    modeConfirmStay.addEventListener("click", () => {
      modeConfirmTarget = undefined;
      modeConfirm.hidden = true;
      (target.mode === "preset" ? presetMode : customMode).focus();
    });
    preset.addEventListener("change", () => {
      password.value = "";
      clearKey.checked = false;
      const next = presets.get(preset.value);
      if (next) {
        applyPreset(target, next);
        modePristine.preset = pristineConnection(next);
      }
      else if (existing?.presetId === preset.value) {
        setConnection({ id: existing.id, name: existing.displayName, protocol: existing.protocol, address: existing.baseUrl, env: existing.apiKeyEnv ?? "" });
      }
      clearFieldIssue(target);
      onConnectionChange();
      invalidateProbe(target);
    });
    restore.addEventListener("click", () => {
      const selected = presets.get(preset.value);
      if (selected) {
        applyPreset(target, selected);
        modePristine.preset = pristineConnection(selected);
        clearFieldIssue(target);
        onConnectionChange();
        invalidateProbe(target);
      }
    });
    const onAddressEdit = () => onConnectionChange(true);
    baseUrl.addEventListener("input", onAddressEdit);
    baseUrl.addEventListener("change", onAddressEdit);
    protocol.addEventListener("change", () => {
      const value = protocol.value;
      const keyless = target.mode === "custom" && isCliProtocol(value);
      if (keyless) {
        const url = currentUrl(baseUrl.value);
        if (!url || !loopback(url.hostname)) baseUrl.value = CLI_DEFAULT_BASE_URLS[value];
        apiKeyEnv.value = "";
      }
      clearFieldIssue(target);
      // A protocol-only change does not replace the HTTP credential's origin.
      onConnectionChange(!keyless);
      invalidateProbe(target);
    });
    const onEnvEdit = (): void => {
      envOrigin = currentUrl(baseUrl.value)?.origin;
      target.envClearedForOrigin = false;
      updateCredential(target);
    };
    apiKeyEnv.addEventListener("input", onEnvEdit);
    apiKeyEnv.addEventListener("change", onEnvEdit);
    clearKey.addEventListener("change", () => updateCredential(target));
    id.addEventListener("input", () => { for (const model of models.values()) updateModelCaption(target, model); });
    manualToggle.addEventListener("click", () => {
      manualRow.hidden = !manualRow.hidden;
      manualToggle.setAttribute("aria-expanded", String(!manualRow.hidden));
      if (!manualRow.hidden) manual.focus();
    });
    manualAdd.addEventListener("click", () => addManual(target));
    manual.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      addManual(target);
    });
    fetchButton.addEventListener("click", () => void runEditor(target, "fetch"));
    testButton.addEventListener("click", () => void runEditor(target, "test"));
    const onDraftEdit = (event: Event): void => {
      const control = event.target;
      if (target.issue?.control === control) clearFieldIssue(target);
      if (!(control instanceof Element) || !control.matches("input, select") || control === manual || control === preset
        || pickerSection.contains(control)) return;
      if (control === id || control === password || control === apiKeyEnv || control === clearKey) closePicker(target);
      invalidateProbe(target);
    };
    form.addEventListener("input", onDraftEdit);
    form.addEventListener("change", onDraftEdit);
    // MCP Apps may deny native form submission via iframe sandbox flags.
    form.addEventListener("submit", (event) => event.preventDefault());
    saveButton.addEventListener("click", () => void runEditor(target, "save"));
    cancel.addEventListener("click", dismissEditor);
  }

  function invalidateProbe(target: Editor): void {
    const probe = target.probe;
    if (probe) {
      target.probe = undefined;
      probe.abort();
      syncDisabled();
    }
    setStatus(target.feedback, "");
  }

  function closePicker(target: Editor): void {
    target.picker = undefined;
    target.pickerSection.hidden = true;
    target.pickerSection.replaceChildren();
  }

  function updatePickerCount(target: Editor, picker: Picker): void {
    let kept = 0;
    for (const id of target.models.keys()) if (!picker.candidates.has(id)) kept++;
    bindSettingsCopy(picker.count, "textContent", () => t("modelSettings.updatePickerCount.countTextContent", {
      selectedCount: picker.checked.size, totalCount: picker.candidates.size,
      additionalModels: kept ? t("modelSettings.updatePickerCount.countTextContent2", { kept }) : "",
    }));
  }

  function renderPicker(target: Editor, picker: Picker): void {
    if (target.picker !== picker) return;
    updatePickerCount(target, picker);
    const search = picker.search.value.trim().toLowerCase();
    const found = [...picker.candidates.values()].filter((model) =>
      model.id.toLowerCase().includes(search) || model.label?.toLowerCase().includes(search));
    const visible = found.slice(0, picker.limit);
    picker.options.replaceChildren();
    for (const model of visible) {
      const checkbox = el("input");
      checkbox.type = "checkbox";
      checkbox.checked = picker.checked.has(model.id);
      const label = el("label", "ms-check ms-option");
      const copy = el("span", "ms-option-copy");
      copy.append(el("span", "ms-mono", model.id));
      if (model.label && model.label !== model.id) copy.append(el("span", "ms-caption", model.label));
      label.append(checkbox, copy);
      checkbox.addEventListener("change", () => {
        if (checkbox.checked) picker.checked.add(model.id);
        else picker.checked.delete(model.id);
        updatePickerCount(target, picker);
      });
      picker.options.append(label);
    }
    if (!visible.length) picker.options.append(el("p", "ms-caption", () => search ? t("modelSettings.renderPicker.caption") : t("modelSettings.renderPicker.caption2")));
    picker.more.hidden = visible.length === found.length;
    bindSettingsCopy(picker.more, "textContent", () => t("modelSettings.renderPicker.showMoreWithCount", { remainingCount: found.length - visible.length }));
  }

  function showPicker(target: Editor, catalog: CatalogModel[], trigger: HTMLButtonElement, focus: boolean): void {
    const search = input("search", () => t("modelSettings.showPicker.search"), 200);
    const count = status();
    const options = el("div", "ms-options");
    options.setAttribute("role", "group");
    bindSettingsCopy(options, "aria-label", () => t("modelSettings.showPicker.setAttribute"));
    const more = button(() => t("modelSettings.showPicker.more"));
    const apply = button(() => t("modelSettings.showPicker.apply"), "ms-primary");
    apply.dataset.action = "apply-models";
    const cancel = button(() => t("modelSettings.showPicker.cancel"));
    const candidates = new Map(catalog.map((model) => [model.id, model]));
    const checked = new Set([...target.models.keys()].filter((id) => candidates.has(id)));
    const picker: Picker = { candidates, checked, search, count, options, more, limit: PICKER_PAGE };
    target.picker = picker;
    bindSettingsCopy(target.pickerSection, "aria-label", () => t("modelSettings.showPicker.setAttribute2"));
    target.pickerSection.replaceChildren(
      el("h5", "ms-subheading", () => t("modelSettings.showPicker.setAttribute2")), field(() => t("modelSettings.showPicker.field"), search), count, options, more,
      el("p", "ms-caption", () => t("modelSettings.showPicker.caption")), actions(apply, cancel),
    );
    target.pickerSection.hidden = false;
    search.addEventListener("input", () => { picker.limit = PICKER_PAGE; renderPicker(target, picker); });
    search.addEventListener("keydown", (event) => { if (event.key === "Enter") event.preventDefault(); });
    more.addEventListener("click", () => {
      const previous = picker.limit;
      picker.limit += PICKER_PAGE;
      renderPicker(target, picker);
      picker.options.querySelectorAll("input")[previous]?.focus();
    });
    apply.addEventListener("click", () => {
      if (!active || writing || target !== editor || target.picker !== picker) return;
      const retained = [...target.models.keys()].filter((id) => !picker.candidates.has(id)).length;
      if (retained + picker.checked.size > availableSlots(target)) {
        setStatus(target.feedback, () => t("modelSettings.showPicker.setStatus"), "error");
        target.feedback.scrollIntoView({ block: "nearest" });
        return;
      }
      for (const [id, model] of picker.candidates) {
        if (!picker.checked.has(id)) target.models.delete(id);
        else if (!target.models.has(id)) target.models.set(id, editable(model));
      }
      invalidateProbe(target);
      closePicker(target);
      renderModels(target);
      setStatus(target.feedback, () => t("modelSettings.showPicker.setStatus2", { size: target.models.size }), "success");
      (target.modelNodes.values().next().value?.summary ?? target.manualToggle).focus();
    });
    cancel.addEventListener("click", () => { closePicker(target); trigger.focus(); });
    renderPicker(target, picker);
    if (focus) search.focus();
  }

  function updateModelCaption(target: Editor, model: ModelDraft): void {
    const node = target.modelNodes.get(model.id);
    if (!node) return;
    const fallback = `${target.id.value.trim() || "provider-id"}/${model.id}`;
    node.alias.placeholder = fallback;
    node.caption.textContent = model.alias.trim();
    node.caption.hidden = !node.caption.textContent;
  }

  function availableSlots(target: Editor): number {
    const others = listing?.providers.reduce((count, provider) => count + (provider.id === target.existing?.id ? 0 : provider.models.length), 0) ?? 0;
    return Math.max(0, MAX_ENABLED - others - (listing?.legacyCount ?? 0));
  }

  function addManual(target: Editor): void {
    if (!active || writing || target !== editor) return;
    const id = target.manual.value.trim();
    if (!id || id.length > 200 || CONTROL.test(id)) {
      setStatus(target.feedback, () => t("modelSettings.addManual.setStatus"), "error");
      target.manual.focus();
      return;
    }
    if (target.models.has(id)) {
      setStatus(target.feedback, () => t("modelSettings.addManual.setStatus2"), "error");
      target.manual.focus();
      return;
    }
    if (target.models.size >= availableSlots(target)) {
      setStatus(target.feedback, () => t("modelSettings.addManual.setStatus3"), "error");
      target.feedback.scrollIntoView({ block: "nearest" });
      return;
    }
    const match = target.picker?.candidates.get(id);
    invalidateProbe(target);
    target.models.set(id, editable(match ?? { id }));
    target.manual.value = "";
    if (target.picker) {
      if (target.picker.candidates.has(id)) target.picker.checked.add(id);
      renderPicker(target, target.picker);
    }
    renderModels(target);
    setStatus(target.feedback, () => t("modelSettings.addManual.setStatus4"), "success");
    target.manual.focus();
  }

  function renderModels(target: Editor): void {
    for (const id of target.modelNodes.keys()) if (!target.models.has(id)) target.modelNodes.delete(id);
    const nodes: Node[] = [];
    for (const model of target.models.values()) {
      const current = target.modelNodes.get(model.id);
      if (current) { nodes.push(current.row); continue; }
      const row = el("div", "ms-model-row");
      const details = el("details", "ms-model");
      const summary = el("summary");
      const title = el("span", "ms-model-title");
      const caption = el("span", "ms-caption ms-mono");
      title.append(el("span", "ms-mono", model.id), caption);
      summary.append(title);
      details.append(summary);
      const params = el("div", "ms-model-detail");
      if (model.label && model.label !== model.id) params.append(el("p", "ms-caption", model.label));
      const grid = el("div", "ms-field-grid");
      const alias = input("text", "", 256);
      alias.value = model.alias;
      alias.name = "alias";
      alias.addEventListener("input", () => { model.alias = alias.value; updateModelCaption(target, model); });
      grid.append(field(() => t("modelSettings.renderModels.field"), alias));
      const numberField = (key: keyof typeof LIMITS, label: string): HTMLInputElement => {
        const control = input("number", () => t("settings.approval.sourceDefault"));
        control.min = "1";
        control.max = String(LIMITS[key]);
        control.name = key;
        control.step = "1";
        control.value = model[key];
        control.addEventListener("input", () => { model[key] = control.value; });
        grid.append(field(label, control));
        return control;
      };
      const contextWindow = numberField("contextWindow", t("modelSettings.renderModels.contextWindow"));
      const maxTokens = numberField("maxTokens", t("modelSettings.renderModels.maxTokens"));
      const effort = el("select", "ms-input");
      effort.append(option("", () => t("settings.approval.sourceDefault")));
      for (const value of EFFORTS) effort.append(option(value, value));
      effort.value = model.reasoningEffort;
      effort.addEventListener("change", () => { model.reasoningEffort = choice(EFFORTS, effort.value) ?? ""; });
      grid.append(field(() => t("modelSettings.renderModels.field2"), effort));
      const maxTurns = numberField("maxTurns", t("modelSettings.renderModels.maxTurns"));
      const rates = new Map<RateKey, HTMLInputElement>();
      for (const key of RATE_KEYS) {
        const control = input("number", () => t("modelSettings.renderModels.control"));
        control.min = "0";
        control.max = "100000";
        control.step = "any";
        control.value = model.pricing[key] ?? "";
        control.name = `pricing.${key}`;
        control.addEventListener("input", () => { model.pricing[key] = control.value; });
        rates.set(key, control);
        grid.append(field(() => t("modelSettings.renderModels.field3", { rateLabel: t(RATE_LABELS[key]) }), control));
      }
      const tools = el("fieldset", "ms-toolset");
      tools.append(el("legend", "ms-label", () => t("modelSettings.renderModels.label")));
      const presetRow = el("div", "ms-tool-presets");
      presetRow.setAttribute("role", "group");
      bindSettingsCopy(presetRow, "aria-label", () => t("modelSettings.renderModels.setAttribute"));
      const presetButtons: HTMLButtonElement[] = [];
      const toolCheckboxes = new Map<Tool, HTMLInputElement>();
      for (const [presetKey, presetLabel] of TOOL_PRESET_LABELS) {
        const presetBtn = button(() => t(presetLabel));
        presetBtn.dataset.toolPreset = presetKey;
        presetBtn.addEventListener("click", () => {
          if (!active || writing || target !== editor) return;
          if (presetKey === "custom") {
            syncToolPresetButtons(presetButtons, model.allowedTools);
            toolList.querySelector("input")?.focus();
            return;
          }
          model.allowedTools = new Set<Tool>(toolsForPreset(presetKey));
          for (const [toolName, box] of toolCheckboxes) {
            box.checked = model.allowedTools.has(toolName);
          }
          syncToolPresetButtons(presetButtons, model.allowedTools);
          if (target.issue && tools.contains(target.issue.control)) clearFieldIssue(target);
          invalidateProbe(target);
        });
        presetButtons.push(presetBtn);
        presetRow.append(presetBtn);
      }
      const toolList = el("div", "ms-tools");
      for (const name of TOOLS) {
        const toggle = el("input");
        toggle.type = "checkbox";
        toggle.checked = model.allowedTools.has(name);
        toolCheckboxes.set(name, toggle);
        toggle.addEventListener("change", () => {
          if (toggle.checked) model.allowedTools.add(name);
          else model.allowedTools.delete(name);
          syncToolPresetButtons(presetButtons, model.allowedTools);
        });
        const label = el("label", "ms-check ms-mono");
        label.append(toggle, el("span", "", name));
        toolList.append(label);
      }
      syncToolPresetButtons(presetButtons, model.allowedTools);
      tools.append(presetRow, toolList);
      const remove = button(() => t("modelSettings.renderModels.remove"), "ms-quiet");
      bindSettingsCopy(remove, "aria-label", () => t("modelSettings.renderModels.setAttribute2", { id: model.id }));
      remove.addEventListener("click", () => {
        if (!active || writing || target !== editor) return;
        invalidateProbe(target);
        const ids = [...target.models.keys()];
        const index = ids.indexOf(model.id);
        const adjacent = ids[index + 1] ?? ids[index - 1];
        target.models.delete(model.id);
        if (target.picker) { target.picker.checked.delete(model.id); renderPicker(target, target.picker); }
        renderModels(target);
        ((adjacent === undefined ? undefined : target.modelNodes.get(adjacent)?.summary) ?? target.manualToggle).focus();
      });
      params.append(grid, tools);
      details.append(params);
      row.append(details, remove);
      target.modelNodes.set(model.id, { row, details, summary, alias, caption, tools, rates, numeric: { contextWindow, maxTokens, maxTurns } });
      updateModelCaption(target, model);
      nodes.push(row);
    }
    bindSettingsCopy(target.modelCount, "textContent", () => nodes.length ? t("modelSettings.renderModels.modelCountTextContent", { nodesCount: nodes.length }) : t("modelSettings.renderModels.modelCountTextContent2"));
    target.modelList.replaceChildren(...(nodes.length ? nodes : [el("p", "ms-empty", () => t("modelSettings.renderModels.empty"))]));
  }

  class FormIssue extends Error {
    constructor(readonly copy: SettingsCopy, readonly control: HTMLElement, readonly details?: HTMLDetailsElement) { super(resolveSettingsCopy(copy)); }
  }

  function clearFieldIssue(target: Editor): void {
    if (!target.issue) return;
    const { control, note, describedBy } = target.issue;
    control.removeAttribute("aria-invalid");
    if (describedBy === null) control.removeAttribute("aria-describedby");
    else control.setAttribute("aria-describedby", describedBy);
    note.remove();
    target.issue = undefined;
  }

  function showFieldIssue(target: Editor, error: FormIssue): void {
    clearFieldIssue(target);
    setStatus(target.feedback, "");
    const { control } = error;
    const details = error.details ?? control.closest("details");
    if (details) details.open = true;
    const note = el("p", "ms-status ms-error ms-field-error", error.copy);
    note.id = `ms-hint-${panelId}-${++nextHint}`;
    const describedBy = control.getAttribute("aria-describedby");
    control.setAttribute("aria-describedby", describedBy ? `${describedBy} ${note.id}` : note.id);
    control.setAttribute("aria-invalid", "true");
    (control.closest(".ms-field, .ms-toolset, .ms-actions") ?? control).after(note);
    target.issue = { control, note, describedBy };
  }

  function modelPayload(target: Editor, providerId: string): Model[] {
    if (target.models.size > availableSlots(target)) throw new FormIssue(() => t("modelSettings.modelPayload.copy"), target.manualToggle);
    const used = new Set<string>();
    for (const provider of listing?.providers ?? []) {
      if (provider.id === target.existing?.id) continue;
      for (const model of provider.models) used.add((model.alias ?? `${provider.id}/${model.id}`).toLowerCase());
    }
    return [...target.models.values()].map((model): Model => {
      const node = target.modelNodes.get(model.id)!;
      const alias = node.alias.value.trim();
      const effectiveAlias = alias || `${providerId}/${model.id}`;
      const validAlias = ALIAS.test(effectiveAlias) && !effectiveAlias.split("/").some((segment) => !segment || segment.endsWith("."))
        && !["constructor", "prototype"].includes(effectiveAlias.toLowerCase());
      if (alias && !validAlias) {
        throw new FormIssue(() => t("modelSettings.modelPayload.map"), node.alias, node.details);
      }
      // The server creates a safe fallback when a remote ID is not alias-shaped.
      if (validAlias) {
        const key = effectiveAlias.toLowerCase();
        if (used.has(key)) throw new FormIssue(() => t("modelSettings.modelPayload.map2"), node.alias, node.details);
        used.add(key);
      }
      const readNumber = (key: keyof typeof LIMITS, label: I18nKey): number | undefined => {
        const control = node.numeric[key];
        if (!control.value && !control.validity.badInput) return undefined;
        const value = integer(control.valueAsNumber, 1, LIMITS[key]);
        if (value === undefined) throw new FormIssue(() => t("modelSettings.readNumber.copy", { label: t(label), limit: LIMITS[key] }), control, node.details);
        return value;
      };
      const contextWindow = readNumber("contextWindow", "modelSettings.modelPayload.contextWindow");
      const maxTokens = readNumber("maxTokens", "modelSettings.modelPayload.maxTokens");
      const maxTurns = readNumber("maxTurns", "modelSettings.modelPayload.maxTurns");
      if (maxTokens !== undefined && maxTokens > (contextWindow ?? DEFAULT_CONTEXT)) {
        throw new FormIssue(() => t("modelSettings.modelPayload.map3"), node.numeric.maxTokens, node.details);
      }
      if (!model.allowedTools.size) throw new FormIssue(() => t("modelSettings.modelPayload.map4"), node.tools.querySelector("input") ?? node.tools, node.details);
      const pricing: NonNullable<Model["pricing"]> = {};
      for (const [key, control] of node.rates) {
        if (!control.value && !control.validity.badInput) continue;
        const rate = control.valueAsNumber;
        if (!Number.isFinite(rate) || rate < 0 || rate > 100_000) {
          throw new FormIssue(() => t("modelSettings.modelPayload.map5", { rateLabel: t(RATE_LABELS[key]) }), control, node.details);
        }
        pricing[key] = rate;
      }
      if (Object.keys(pricing).length) {
        for (const key of ["input", "output"] as const) {
          if (pricing[key] === undefined) {
            throw new FormIssue(() => t("modelSettings.modelPayload.map6", { rateLabel: t(RATE_LABELS[key]) }), node.rates.get(key)!, node.details);
          }
        }
      }
      const inherited = model.inheritedTools?.length === model.allowedTools.size
        && model.inheritedTools.every(tool => model.allowedTools.has(tool));
      return {
        id: model.id,
        ...(alias ? { alias } : {}),
        ...(contextWindow === undefined ? {} : { contextWindow }),
        ...(maxTokens === undefined ? {} : { maxTokens }),
        ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}),
        ...(maxTurns === undefined ? {} : { maxTurns }),
        ...(Object.keys(pricing).length ? { pricing } : {}),
        ...(inherited ? {} : { allowedTools: TOOLS.filter((tool) => model.allowedTools.has(tool)) }),
      };
    });
  }

  const actionLabels = {
    fetch: [() => t("modelSettings.createModelSettingsPanel.fetch"), () => t("modelSettings.createModelSettingsPanel.fetch2")],
    test: [() => t("modelSettings.createModelSettingsPanel.test"), () => t("modelSettings.createModelSettingsPanel.test2")],
    save: [() => t("modelSettings.createModelSettingsPanel.save"), () => t("modelSettings.createModelSettingsPanel.save2")],
  } as const;

  // Synchronous: the raw password is only read immediately before an explicit app call.
  // Neither the editor nor the async response handler retains a copy of the draft.
  function requestEditor(target: Editor, action: EditorAction, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const id = target.existing?.id ?? target.id.value.trim();
    if (!PROVIDER_ID.test(id)) throw new FormIssue(() => t("modelSettings.requestEditor.copy"), target.id);
    if (!target.existing && listing?.providers.some((row) => row.id === id)) throw new FormIssue(() => t("modelSettings.requestEditor.copy2"), target.id);
    const displayName = target.displayName.value.trim();
    if (!displayName || displayName.length > 120 || CONTROL.test(displayName)) throw new FormIssue(() => t("modelSettings.requestEditor.copy3"), target.displayName);
    const protocol = choice(PROTOCOLS, target.protocol.value);
    if (!protocol) throw new FormIssue(() => t("modelSettings.requestEditor.copy4"), target.protocol);
    const baseUrl = target.baseUrl.value.trim();
    const url = currentUrl(baseUrl);
    if (!url || !url.hostname || url.href.length > 2048 || baseUrl.length > 2048 || !/^https?:\/\/[^/?#]+/iu.test(baseUrl) || /[\\\u0000- \u007f]/u.test(baseUrl)) {
      throw new FormIssue(() => t("modelSettings.requestEditor.copy5"), target.baseUrl);
    }
    const local = loopback(url.hostname);
    if (isCliProtocol(protocol) && !local) {
      throw new FormIssue(() => t("modelSettings.requestEditor.cliLoopback"), target.baseUrl);
    }
    if (url.username || url.password || baseUrl.includes("?") || baseUrl.includes("#") || /^https?:\/\/[^/?#]*@/iu.test(baseUrl) || (!local && url.protocol !== "https:")) {
      throw new FormIssue(() => t("modelSettings.requestEditor.copy6"), target.baseUrl);
    }
    const apiKeyEnv = local ? "" : target.apiKeyEnv.value.trim();
    if (apiKeyEnv && !ENV_NAME.test(apiKeyEnv)) throw new FormIssue(() => t("modelSettings.requestEditor.copy7"), target.apiKeyEnv);
    const clearKey = !local && target.clearKey.checked;
    const models = action === "save" ? modelPayload(target, id) : undefined;
    const apiKey = local || clearKey ? "" : target.password.value.trim();
    if (apiKey.length > 4096 || !/^[\x20-\x7e\x80-\xff]*$/u.test(apiKey)) throw new FormIssue(() => t("modelSettings.requestEditor.copy8"), target.password);
    const stored = target.existing?.credential;
    const sameOrigin = target.existing && url.origin === currentUrl(target.existing.baseUrl)?.origin;
    const retainsKey = sameOrigin && !clearKey && !!stored?.keyPreview;
    if (!local && target.existing && !sameOrigin && apiKeyEnv && apiKeyEnv.toLowerCase() === target.existing.apiKeyEnv?.toLowerCase()) {
      throw new FormIssue(() => t("modelSettings.requestEditor.copy9"), target.apiKeyEnv);
    }
    if (!local && !apiKey && !retainsKey && !apiKeyEnv) {
      throw new FormIssue(() => t("modelSettings.requestEditor.copy10"), clearKey ? target.apiKeyEnv : target.password);
    }
    const draft = {
      id, displayName, protocol, baseUrl,
      ...(apiKeyEnv ? { apiKeyEnv } : {}),
      ...(apiKey ? { apiKey } : {}),
      ...(clearKey ? { clearKey } : {}),
      ...(target.mode === "preset" && target.preset.value ? { presetId: target.preset.value } : {}),
      ...(models === undefined ? {} : { models }),
    };
    setStatus(target.feedback, actionLabels[action][0]);
    if (action === "save") setWriting(true);
    else syncDisabled();
    return call(`team_ui_models_${action}`, { scope, draft }, signal);
  }

  function focusStayedNear(start: Element | null): boolean {
    const focused = doc.activeElement;
    return focused === start || focused === doc.body || focused === doc.documentElement;
  }

  async function runEditor(target: Editor, action: EditorAction): Promise<void> {
    if (!active || writing || target.probe || target !== editor) return;
    const version = generation;
    const originFocus = doc.activeElement;
    const probe = action === "save" ? undefined : new AbortController();
    target.probe = probe;
    const current = (): boolean => active && version === generation && target === editor && target.probe === probe;
    clearFieldIssue(target);
    target.discard.hidden = true;
    let focus: HTMLElement | null | undefined;
    let invalid = false;
    try {
      const payload = await requestEditor(target, action, probe?.signal);
      if (!current()) return;
      if (action === "fetch") {
        const models = parseCatalog(record(payload)?.models);
        showPicker(target, models, target.fetchButton, false);
        setStatus(target.feedback, () => models.length ? t("modelSettings.runEditor.setStatus", { modelsCount: models.length }) : t("modelSettings.runEditor.setStatus2"), "success");
        focus = target.picker?.search;
      } else if (action === "test") {
        const result = record(payload);
        const modelCount = integer(result?.modelCount, 0, Number.MAX_SAFE_INTEGER);
        if (result?.ok !== true || modelCount === undefined) throw new Error("invalid test result");
        setStatus(target.feedback, () => t("modelSettings.runEditor.setStatus3", { modelCount }), "success");
        focus = target.testButton;
      } else {
        const id = target.existing?.id ?? target.id.value.trim();
        listing = parseListing(payload);
        closeEditor();
        renderList();
        setStatus(feedback, () => t("modelSettings.runEditor.setStatus4"), "success");
        focus = editButtons.get(id) ?? add;
      }
    } catch (error) {
      if (!current()) return;
      if (error instanceof FormIssue) {
        invalid = true;
        showFieldIssue(target, error);
        focus = error.control;
      } else {
        // Only localized diagnostics are shown; MCP error messages might echo credentials.
        const diagnostic = action === "save" ? undefined : connectionDiagnosticFeedback(error);
        setStatus(target.feedback, () => diagnostic === undefined ? actionLabels[action][1]()
          : action === "fetch" ? t("modelSettings.runEditor.setStatus5", { diagnostic }) : diagnostic, "error");
        focus = action === "fetch" ? target.fetchButton : action === "test" ? target.testButton : target.saveButton;
      }
    } finally {
      if (active && version === generation && (action === "save" || current())) {
        if (action === "save") setWriting(false);
        else { target.probe = undefined; syncDisabled(); }
        if ((invalid || focusStayedNear(originFocus)) && focus?.isConnected) focus.focus();
      }
    }
  }

  async function deleteProvider(id: string): Promise<void> {
    if (!active || writing || confirmId !== id) return;
    const version = generation;
    const originFocus = doc.activeElement;
    setStatus(feedback, () => t("modelSettings.deleteProvider.setStatus"));
    setWriting(true);
    try {
      const payload = await call("team_ui_models_delete", { scope, id });
      if (!active || version !== generation) return;
      listing = parseListing(payload);
      confirmId = undefined;
      setStatus(feedback, () => t("modelSettings.deleteProvider.setStatus2"), "success");
      renderList();
    } catch {
      if (active && version === generation) setStatus(feedback, () => t("modelSettings.deleteProvider.setStatus3"), "error");
    } finally {
      if (active && version === generation) {
        setWriting(false);
        if (focusStayedNear(originFocus)) (confirmButton ?? add).focus();
      }
    }
  }

  async function load(): Promise<void> {
    if (!active || loading || writing) return;
    const version = generation;
    const retryFocused = doc.activeElement === retry;
    setStatus(feedback, () => t("modelSettings.load.setStatus"));
    retry.hidden = true;
    loading = true;
    syncDisabled();
    try {
      const payload = await call("team_ui_models_list", { scope });
      if (!active || version !== generation) return;
      listing = parseListing(payload);
      setStatus(feedback, "");
      renderList();
    } catch {
      if (active && version === generation) {
        setStatus(feedback, () => t("modelSettings.load.setStatus2"), "error");
        retry.hidden = false;
      }
    } finally {
      if (active && version === generation) {
        loading = false;
        syncDisabled();
        if (retryFocused && focusStayedNear(retry)) (retry.hidden ? add : retry).focus();
      }
    }
  }

  function reset(): void {
    ++generation;
    listing = undefined;
    confirmId = undefined;
    closeEditor();
    setStatus(feedback, "");
    retry.hidden = true;
    loading = false;
    setWriting(false);
    renderList();
  }

  add.addEventListener("click", () => guardEditorChange(add, () => editor && !editor.existing ? dismissEditor() : openEditor()));
  retry.addEventListener("click", () => void load());
  const unsubscribeLocale = onLocaleChange(() => refreshSettingsCopy(panel));
  return {
    update(nextScope, nextActive, nextContextKey) {
      if (disposed || (scope === nextScope && active === nextActive && contextKey === nextContextKey)) return;
      reset();
      scope = nextScope;
      active = nextActive;
      contextKey = nextContextKey;
      panel.hidden = !active;
      if (active) void load();
    },
    isDirty,
    isBusy: () => writing,
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribeLocale();
      active = false;
      reset();
      panel.remove();
    },
  };
}
