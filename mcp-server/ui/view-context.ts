import { t, type I18nKey } from "./i18n/index.js";
import { App } from "@modelcontextprotocol/ext-apps";
import { canSendHostMessage, deliverHostMessage } from "./host-transport.js";
import { resolveAvatar, type LoadedAvatarPages, type ResolvedAvatar } from "./avatar-view.js";
import { type TranscriptTab } from "./transcript.js";
import { type LiquidGlassEngine, type UiSurfaceStyle } from "./liquid-glass.js";
import { resolveCrewCompact, type ActivityFilterMode } from "./attention.js";
import { payloadOf, readRecord, readString, type ApprovalState as SnapshotApprovalState, type BoardSummary, type UiSnapshotView, type WorkspaceOption } from "./snapshot-reader.js";
import { PLUGIN_VERSION, type UiNode, type UiTask } from "../src/ui/contract.js";
import { must, clamp, actionButton } from "./view-utils.js";
import { readManualWorktreePreference } from "./worktree-preference.js";

export const THEME_KEY = "agent-team.theme";
export const SURFACE_STYLE_KEY = "agent-team.ui-theme-style";
export const TOP_SIZE_KEY = "agent-team.top-size";
export const VIEW_MODE_KEY = "agent-team.view-mode";
export const CREW_COMPACT_KEY = "agent-team.crew-compact";
export const ARTIFACT_PATH_COPY_MODE_KEY = "agent-team.artifact-path-copy-mode";
export const DISMISSED_ATTENTION_KEY = "agent-team.dismissed-attention";
const MAX_DISMISSED_ATTENTION = 200;

export const MIN_TOP_SIZE = 24;
export const MAX_TOP_SIZE = 68;
const DEFAULT_TOP_SIZE = 38;

export type ViewMode = "split" | "topology" | "tasks";

export type ThemeMode = "host" | "dark" | "light";
export type ArtifactPathCopyMode = "relative" | "absolute";
export type SettingsTab = "appearance" | "models" | "orchestration" | "diagnostics";
export type ConnectionTab = "model" | "web";
export type ConnectionScope = "workspace" | "global";

function readStored(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}

export function store(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* Optional preference. */ }
}

export function readArtifactPathCopyMode(): ArtifactPathCopyMode {
  return readStored(ARTIFACT_PATH_COPY_MODE_KEY) === "absolute" ? "absolute" : "relative";
}

export function loadDismissedAttentionKeys(): Set<string> {
  try {
    const items: unknown = JSON.parse(readStored(DISMISSED_ATTENTION_KEY) ?? "[]");
    return new Set(Array.isArray(items) ? items.filter((key): key is string => typeof key === "string") : []);
  } catch {
    return new Set();
  }
}

export function persistDismissedAttentionKeys(change: { added?: Iterable<string>; removed?: Iterable<string> }): void {
  // Merge only this panel's changes: another mounted panel may have updated a different board.
  const keys = loadDismissedAttentionKeys();
  if (change.removed) for (const key of change.removed) keys.delete(key);
  if (change.added) for (const key of change.added) keys.add(key);
  store(DISMISSED_ATTENTION_KEY, JSON.stringify([...keys].slice(-MAX_DISMISSED_ATTENTION)));
}

function savedViewMode(): ViewMode {
  const value = readStored(VIEW_MODE_KEY);
  return value === "topology" || value === "tasks" ? value : "split";
}

function savedTheme(): ThemeMode {
  const value = readStored(THEME_KEY);
  return value === "light" || value === "dark" ? value : "host";
}

function savedSurfaceStyle(): UiSurfaceStyle {
  const value = readStored(SURFACE_STYLE_KEY);
  return value === "solid_minimal" ? "solid_minimal" : "liquid_glass";
}

function savedCrewCompactOverride(): boolean | null {
  const raw = readStored(CREW_COMPACT_KEY);
  if (raw === "true") return true;
  if (raw === "false") return false;
  return null;
}

export type ApprovalState = Omit<SnapshotApprovalState, "message"> & { message: I18nKey | null };
export const freshApproval = (): ApprovalState => ({ status: "unknown", settings: null, scope: "global", saving: false, message: null });

interface ToolCallReply {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content?: Array<{ type: string; text?: string }>;
  _meta?: Record<string, unknown>;
}

type SnapshotLookup<T> = { ref: readonly T[] } & (
  | { immutable: true; byId: Map<string, T> }
  | { immutable: false }
);

type SnapshotLookups = { nodes?: SnapshotLookup<UiNode>; tasks?: SnapshotLookup<UiTask> };
const snapshotLookups = new WeakMap<UiSnapshotView, SnapshotLookups>();

function lookupFor(snapshot: UiSnapshotView): SnapshotLookups {
  let cache = snapshotLookups.get(snapshot);
  if (!cache) snapshotLookups.set(snapshot, cache = {});
  return cache;
}

function indexItems<T extends { id: string }>(ref: readonly T[]): SnapshotLookup<T> {
  const mutable = { ref, immutable: false } as const;
  if (!Object.isFrozen(ref)) return mutable;

  const byId = new Map<string, T>();
  const { length } = ref;
  for (let i = 0; i < length; i += 1) {
    // Freeze alone can leave accessors or inherited values that are still
    // changeable. Prove that each slot and ID is an own, locked data property.
    const slot = Object.getOwnPropertyDescriptor(ref, i);
    if (slot?.writable !== false || slot.configurable !== false) return mutable;
    const item = slot.value as T;
    const desc = Object.getOwnPropertyDescriptor(item, "id");
    if (desc?.writable !== false || desc.configurable !== false || typeof desc.value !== "string") return mutable;
    if (!byId.has(desc.value)) byId.set(desc.value, item);
  }
  return { ref, immutable: true, byId };
}

function findIndexed<T extends { id: string }>(
  ref: readonly T[], id: string, index: SnapshotLookup<T> | undefined, store: (next: SnapshotLookup<T>) => void,
): T | null {
  if (index?.ref !== ref) {
    index = indexItems(ref);
    store(index);
  }
  if (index.immutable) return index.byId.get(id) ?? null;
  for (const item of ref) if (item.id === id) return item;
  return null;
}

/** The coordinator creates one context per mounted board. Views receive their cross-view actions separately. */
export function createViewContext() {
  const state = {
    surface: "main" as "main" | "member" | "settings",
    destroyed: false,
    selectingBoardVersion: undefined as number | undefined,
    selectionVersion: 0,
    avatarRevision: 0,
    liquidGlass: null as LiquidGlassEngine | null,
    token: null as string | null,
    boardId: "",
    workspaceRoot: "",
    // View-local ownership: a default panel may follow the host, a manually opened one may not.
    openedExplicitly: false,
    pinnedWorkspaceRoot: "",
    // Bumped whenever the mounted session or board is torn down so stale in-flight
    // confirmations, cached views and late replies cannot cross a board/session switch.
    sessionGeneration: 0,
    boards: [] as BoardSummary[],
    workspaces: [] as WorkspaceOption[],
    snapshot: null as UiSnapshotView | null,
    avatarPlane: null as LoadedAvatarPages | null,
    themeMode: savedTheme(),
    surfaceStyle: savedSurfaceStyle(),
    // Advanced manual Worktree merge controls stay hidden unless the user opts in locally.
    artifactPathCopyMode: readArtifactPathCopyMode(),
    showManualWorktreeMerge: readManualWorktreePreference(),
    dismissedAttentionKeys: loadDismissedAttentionKeys(),
    settingsTab: "appearance" as SettingsTab,
    connectionScope: "global" as ConnectionScope,
    connectionTab: "model" as ConnectionTab,
    approval: freshApproval(),
    drawerOpen: false,
    readingExpanded: false,
    selectedNodeId: null as string | null,
    selectedTaskId: null as string | null,
    selectedPlan: false,
    focusedMemberId: null as string | null,
    focusTaskId: null as string | null,
    memberTab: "conversation" as TranscriptTab,
    deliveryMode: "follow_up" as "follow_up" | "steering",
    autoFollowLatestBoard: true,
    includeArchived: false,
    statsPopoverOpen: false,
    activityMemberFilter: "all" as ActivityFilterMode,
    attentionExpanded: false,
    crewCompactOverride: savedCrewCompactOverride(),
    crewCompact: resolveCrewCompact(typeof window !== "undefined" ? window.innerWidth : 1024, savedCrewCompactOverride()),
    availableModelAliases: [] as Array<{ alias: string; label: string }>,
    sidecarEnableArmed: false,
    sidecarEnabling: false,
    drafts: Object.create(null) as Record<string, string>,
    draftVersions: Object.create(null) as Record<string, number>,
    relayDraftVersions: Object.create(null) as Record<string, number>,
    relayDrafts: Object.create(null) as Record<string, string>,
    killArmedNodeId: null as string | null,
    killArmedUntil: 0,
    sending: false,
    relaySending: false,
    statusKind: "loading" as "none" | "loading" | "needs_selection" | "error",
    statusMessage: null as I18nKey | null,
    viewMode: savedViewMode(),
    activityOpen: false,
    topSize: clamp(Number(readStored(TOP_SIZE_KEY)) || DEFAULT_TOP_SIZE, MIN_TOP_SIZE, MAX_TOP_SIZE),
  };

  const app = new App({ name: "agent-team-task-board", version: PLUGIN_VERSION });

  const elements = {
    app: must(document, "#app"),
    boardSwitcher: must(document, "#board-switcher"),
    boardTrigger: must<HTMLButtonElement>(document, "#board-trigger"),
    boardLabel: must(document, "#board-trigger-label"),
    boardMenu: must(document, "#board-menu"),
    boardDelete: document.getElementById?.("board-delete") as HTMLDialogElement | null | undefined,
    workspaceSwitcher: must(document, "#workspace-switcher"),
    workspaceTrigger: must<HTMLButtonElement>(document, "#workspace-trigger"),
    workspaceLabel: must(document, "#workspace-trigger-label"),
    workspaceMenu: must(document, "#workspace-menu"),
    followLatest: must<HTMLButtonElement>(document, "#follow-latest"),
    statsTrigger: must<HTMLButtonElement>(document, "#stats-trigger"),
    statsPopover: must(document, "#stats-popover"),
    costStats: must(document, "#cost-stats"),
    attentionBanner: must(document, "#attention-banner"),
    planPill: must<HTMLButtonElement>(document, "#plan-pill"),
    sync: must(document, "#sync"),
    syncLabel: must(document, "#sync-label"),
    theme: must<HTMLButtonElement>(document, "#theme-btn"),
    settings: must<HTMLButtonElement>(document, "#settings-btn"),
    settingsBack: must<HTMLButtonElement>(document, "#settings-back"),
    settingsBoard: must(document, "#settings-board"),
    connectionScope: must<HTMLSelectElement>(document, "#connection-scope"),
    connectionNote: must(document, "#connection-note"),
    connectionTabs: [...document.querySelectorAll<HTMLButtonElement>("[data-connection-tab]")],
    connectionDiscard: must<HTMLDialogElement>(document, "#connection-discard"),
    connectionStay: must<HTMLButtonElement>(document, "#connection-stay"),
    connectionLeave: must<HTMLButtonElement>(document, "#connection-leave"),
    modelSettings: must(document, "#settings-model-providers"),
    webSettings: must(document, "#settings-web-providers"),
    avatarSettings: must(document, "#settings-avatars"),
    tabs: [...document.querySelectorAll<HTMLButtonElement>(".settings-tab")],
    approvalNote: must(document, "#approval-note"),
    approvalBlock: must(document, "#approval-block"),
    sidecarNote: must(document, "#sidecar-note"),
    sidecarEnable: must(document, "#sidecar-enable"),
    sidecarEnableBtn: must<HTMLButtonElement>(document, "#sidecar-enable-btn"),
    sidecarCopyBtn: must<HTMLButtonElement>(document, "#sidecar-copy-btn"),
    sidecarEnableStatus: must(document, "#sidecar-enable-status"),
    boardArchiveBtn: must<HTMLButtonElement>(document, "#board-archive-btn"),
    boardCleanupBtn: must<HTMLButtonElement>(document, "#board-cleanup-btn"),
    worktreeGcBtn: must<HTMLButtonElement>(document, "#worktree-gc-btn"),
    includeArchived: must<HTMLInputElement>(document, "#include-archived"),
    boardMaintenanceNote: must(document, "#board-maintenance-note"),
    policyScope: must<HTMLSelectElement>(document, "#policy-scope"),
    policyAllowAutoContinue: must<HTMLInputElement>(document, "#policy-allow-auto-continue"),
    policyAllowAutoContinueLabel: must(document, "#policy-allow-auto-continue-label"),
    policyGrid: must(document, "#runtime-policy-grid"),
    policySaveBtn: must<HTMLButtonElement>(document, "#policy-save-btn"),
    policyResetBtn: must<HTMLButtonElement>(document, "#policy-reset-btn"),
    policyEffective: must(document, "#policy-effective"),
    policyStatus: must(document, "#policy-status"),
    appearanceSwitch: must(document, "#appearance-switch"),
    appearanceButtons: [...document.querySelectorAll<HTMLButtonElement>("[data-surface-style]")],
    appearanceStatus: must(document, "#appearance-status"),
    displayLanguage: must<HTMLSelectElement>(document, "#display-language"),
    displayLanguageStatus: must(document, "#display-language-status"),
    themeModeSwitch: must(document, "#theme-mode-switch"),
    themeModeButtons: [...document.querySelectorAll<HTMLButtonElement>("[data-theme-choice]")],
    themeDetectStatus: must(document, "#theme-detect-status"),
    crewCompactMode: must<HTMLSelectElement>(document, "#crew-compact-mode"),
    crewCompactReset: must<HTMLButtonElement>(document, "#crew-compact-reset"),
    artifactPathCopyMode: must<HTMLSelectElement>(document, "#artifact-path-copy-mode"),
    manualWorktreeToggle: must<HTMLInputElement>(document, "#show-manual-worktree-merge"),
    viewModeGroup: must(document, "#view-mode"),
    memberTabsGroup: must(document, "#member-tabs"),
    doctorRunBtn: must<HTMLButtonElement>(document, "#doctor-run-btn"),
    doctorSummary: must(document, "#doctor-summary"),
    doctorList: must(document, "#doctor-list"),
    stage: must(document, "#stage"),
    viewMain: must(document, "#view-main"),
    viewMember: must(document, "#view-member"),
    memberShell: must(document, "#member-shell"),
    memberBack: must<HTMLButtonElement>(document, "#member-back"),
    memberMini: must(document, "#member-mini"),
    memberName: must(document, "#member-name"),
    memberModel: must(document, "#member-model"),
    memberStatus: must(document, "#member-status"),
    memberStatusLabel: must(document, "#member-status-label"),
    memberTabs: [...document.querySelectorAll<HTMLButtonElement>("[data-member-tab]")],
    memberBody: must(document, "#member-body"),
    memberActions: must(document, "#member-actions"),
    viewSettings: must(document, "#view-settings"),
    viewMode: must(document, "#view-mode"),
    viewModeButtons: [...document.querySelectorAll<HTMLButtonElement>("#view-mode [data-view-mode]")],
    topologyPanel: must(document, "#panel-top"),
    topologyCompactBtn: must<HTMLButtonElement>(document, "#topology-compact-btn"),
    topologyCount: must(document, "#topology-count"),
    boardPanel: must(document, "#panel-bottom"),
    boardToolbar: must(document, "#board-toolbar"),
    splitter: must(document, "#splitter"),
    graphShell: must(document, "#graph-shell"),
    graphCanvas: must(document, "#graph-canvas"),
    graphLead: must(document, "#stage-lead"),
    graphTeammates: must(document, "#stage-teammates"),
    graphEdges: must<SVGSVGElement>(document, "#graph-edges"),
    flowLayer: must(document, "#flow-layer"),
    graphEmpty: must(document, "#graph-empty"),
    board: must(document, "#board"),
    boardFilters: must(document, "#board-filters"),
    boardLayoutToggle: must<HTMLButtonElement>(document, "#board-layout-toggle"),
    boardFocus: must(document, "#board-focus"),
    boardFocusLabel: must(document, "#board-focus-label"),
    clearBoardFocus: must<HTMLButtonElement>(document, "#board-focus-clear"),
    activity: must(document, "#activity"),
    activityToggle: must<HTMLButtonElement>(document, "#activity-toggle"),
    activityCount: must(document, "#activity-count"),
    activityDot: must(document, "#activity-dot"),
    activitySummary: must(document, "#activity-summary"),
    activityList: must(document, "#activity-list"),
    statusLayer: must(document, "#status-layer"),
    scrim: must(document, "#scrim"),
    drawer: must(document, "#drawer"),
    drawerPanel: must(document, "#drawer-panel"),
    toast: must(document, "#toast"),
    live: must(document, "#live"),
  };

  async function callServerTool(
    name: string,
    args: Record<string, unknown>,
    options?: { signal?: AbortSignal; timeout?: number },
  ): Promise<ToolCallReply> {
    return app.callServerTool({ name, arguments: args }, options) as Promise<ToolCallReply>;
  }

  let toastTimer: number | null = null;

  function announce(message: string): void {
    elements.live.textContent = message;
  }

  function showToast(message: string, tone: "info" | "ok" | "error", undo?: { label?: string; onUndo: () => void }): void {
    elements.toast.replaceChildren();
    const text = document.createElement("span");
    text.textContent = message;
    elements.toast.append(text);
    if (undo) {
      const undoBtn = actionButton(undo.label ?? t("common.undo"), () => {
        elements.toast.hidden = true;
        if (toastTimer !== null) { window.clearTimeout(toastTimer); toastTimer = null; }
        undo.onUndo();
      }, "toast-undo");
      elements.toast.append(undoBtn);
    }
    elements.toast.dataset.tone = tone;
    elements.toast.hidden = false;
    if (toastTimer !== null) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      elements.toast.hidden = true;
      toastTimer = null;
    }, undo ? 5500 : 3200);
  }

  async function sendHostMessage(text: string): Promise<void> {
    if (!canSendHostMessage(app)) {
      showToast(t("chrome.sync.messageUnavailable"), "error");
      return;
    }
    try {
      if (!await deliverHostMessage(app, text)) throw new Error("unavailable");
    } catch {
      showToast(t("chrome.sync.leadUnavailable"), "error");
    }
  }

  function avatarFor(node: UiNode): ResolvedAvatar | undefined {
    const plane = state.avatarPlane;
    return plane ? resolveAvatar(node, plane.avatars, plane.bindings, plane.packBindings) : undefined;
  }

  function findNode(id: string | null): UiNode | null {
    if (!id) return null;
    const snapshot = state.snapshot;
    if (!snapshot) return null;
    const cache = lookupFor(snapshot);
    return findIndexed(snapshot.nodes, id, cache.nodes, index => { cache.nodes = index; });
  }

  function findTask(id: string | null): UiTask | null {
    if (!id) return null;
    const snapshot = state.snapshot;
    if (!snapshot) return null;
    const cache = lookupFor(snapshot);
    return findIndexed(snapshot.tasks, id, cache.tasks, index => { cache.tasks = index; });
  }

  return { state, elements, app, callServerTool, sendHostMessage, announce, showToast, avatarFor, findNode, findTask };
}

export type ViewContext = ReturnType<typeof createViewContext>;

export function reportBoardOperationError(
  { showToast }: ViewContext, recoverStaleBoard: () => void, failure: I18nKey, result?: unknown,
): void {
  const error = readRecord(payloadOf(result)?.error);
  const code = readString(error?.code);
  const message = readString(error?.message);
  if (code === "TEAM_UI_VIEW_EXPIRED") {
    showToast(t("chrome.board.sessionExpired"), "info");
    recoverStaleBoard();
    return;
  }
  // Map diagnostics to safe, localized guidance instead of displaying server paths or exception text.
  const detail = code === "TEAM_CONFLICT"
    ? message.includes("archive marker") ? "chrome.board.archiveRequired" : "chrome.board.mutationConflict"
    : code === "TEAM_INVALID_ARGUMENT" ? "chrome.board.mutationInvalid"
    : code === "TEAM_TASK_PERSISTENCE_UNCONFIRMED" ? "chrome.board.mutationUnconfirmed"
    : code === "TEAM_UNAUTHORIZED" ? "chrome.board.mutationUnauthorized"
    : "chrome.board.mutationUnavailable";
  const diagnostic = /^TEAM_[A-Z0-9_]{1,64}$/u.test(code) ? ` (${code})` : "";
  showToast(`${t(failure)} ${t(detail)}${diagnostic}`, "error");
}
