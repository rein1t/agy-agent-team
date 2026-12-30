import {
  applyStaticI18n, localizeText, LocaleCalibration, onLocaleChange, readStartupLocaleHints,
  resolveInitialLocale, setLocale, t, type I18nKey, type LocalePreference,
} from "./i18n/index.js";
import { HostPostMessageTransport } from "./host-transport.js";
import { SnapshotPolling } from "./snapshot-poll.js";
import { loadAvatarPages, type LoadedAvatarPages } from "./avatar-view.js";
import { attentionScopePrefix, collectAttentionItems, resolveCrewCompact, budgetNotice, verifyNotice } from "./attention.js";
import { createTaskBoardView, findTaskOwner, isRunningNode } from "./board-view.js";
import { createTopology } from "./topology.js";
import { UI_REFRESH_MS, type UiSnapshotUnchanged } from "../src/ui/contract.js";
import {
  createViewContext, store, freshApproval, MAX_TOP_SIZE, MIN_TOP_SIZE, TOP_SIZE_KEY, CREW_COMPACT_KEY,
  VIEW_MODE_KEY, persistDismissedAttentionKeys, type ViewMode,
} from "./view-context.js";
import { DraftStash, boardDraftKey, hasUnsentDraft } from "./draft-stash.js";
import {
  payloadOf, parseJsonText, readRecord, readString, readContentText, readSnapshot, readSnapshotUnchanged, readOpenResult, readToken,
  readBoards, readWorkspaces, type BoardSummary, type UiSnapshotView,
} from "./snapshot-reader.js";
import { clamp } from "./view-utils.js";
import { createActivityView } from "./activity-view.js";
import { createChromeView } from "./chrome-view.js";
import { createDrawerView } from "./drawer-view.js";
import { createMemberView } from "./member-view.js";
import { alignSidebar, closeSharedTransition, resetSharedTransition, resizeReadingPanel } from "./shared-transition.js";
import { flipLayout, swapSurface } from "./interaction-motion.js";
import { MANUAL_WORKTREE_EVENT } from "./worktree-preference.js";
import { createSettingsView } from "./settings-view.js";

const BOOTSTRAP_FALLBACK_MS = 500;

const localeHints = readStartupLocaleHints();
const initialLocale = resolveInitialLocale(localeHints);
setLocale(initialLocale);
applyStaticI18n();
const localeCalibration = new LocaleCalibration(initialLocale, setLocale, localeHints);

const ctx = createViewContext();
const { state, elements, app, callServerTool, showToast, announce, avatarFor, findNode, findTask } = ctx;

// Cross-view callbacks are deferred until interaction: no view imports another pane.
const { renderMemberView, refreshMemberLocale, syncMemberWorktree, syncComposerDraft, resetKillArm, closeMember, continueBlockedNode } = createMemberView(ctx, {
  setSurface, runPoll, setReadingExpanded,
  selectTask: task => {
    drawer.focusTask(task.id);
  },
});
const drawer = createDrawerView(ctx, {
  runPoll, resetKillArm, continueBlockedNode, setSurface, setReadingExpanded, ensureModelAliases, renderBoard, renderTopology,
  resizeBoard: () => taskBoardView.resize(),
  revealTask: id => taskBoardView.reveal(id), revealNode: id => topology.reveal(id),
});
const {
  renderDrawer, refreshDrawerLocale, openDrawer, closeDrawer, clearFocus, focusMemberInBoard, selectNode, openTaskDiff,
  selectTask, focusTask, focusMember, restoreFocus,
} = drawer;
const { renderActivity, setActivityOpen } = createActivityView(ctx, { focusTask, focusMember });
const { renderAttentionBanner, renderStatus, updateHeader, setStatsPopoverOpen, setBoardMenu, renderBoardMenu, setWorkspaceMenu, cleanupFinishedBoards } = createChromeView(ctx, {
  openDrawer, closeDrawer, focusMember, focusTask, connectionLocked: () => settings.connectionLocked(),
  requestBoardSelection, requestWorkspaceSelection, refreshBoardsForAutoFollow, recoverBoard, recoverStaleBoard, runPoll,
});
const settings = createSettingsView(ctx, {
  restartAvatarRequest, setBoardMenu, setWorkspaceMenu, setSurface, renderTopology, recoverBoard, recoverStaleBoard, runPoll, cleanupFinishedBoards,
});
const {
  setHostContext, showSettings, updateSettingsPanels, updateAvatarSettings, connectionShown,
  acceptConnectionNavigation, finishConnectionNavigation, loadApproval, loadRuntimePolicy, invalidateRuntimePolicy,
  hasUnsavedSettingsDraft, disposeSettings, calibrateSurfaceStyle,
} = settings;

// Unsent composer text is kept per board so automatic or explicit board switches
// never silently drop what the user typed. Bounded: old boards are evicted first.
const draftStash = new DraftStash();

let navigationVersion = 0;
let directoryVersion = 0;
let bootTimer: number | undefined;

function updateHostContext(context: Parameters<typeof setHostContext>[0]): void {
  setHostContext(context);
  const hint = readRecord(context)?.locale;
  localeCalibration.updateHints({ hostLocale: hint });
}

function preferenceArgs(): Record<string, unknown> | null {
  return state.token ? { view_token: state.token } : null;
}

async function calibrateLocale(): Promise<void> {
  if (state.destroyed || localeCalibration.preference !== undefined) return;
  const args = preferenceArgs();
  if (!args) return;
  const request = localeCalibration.begin();
  if (!request) return;
  try {
    const result = await callServerTool("team_ui_preferences_get", args);
    if (state.destroyed || result.isError) return;
    const preference = readRecord(payloadOf(result)?.preferences);
    if (preference?.schemaVersion === 1 && localeCalibration.accept(request, preference.locale)) {
      elements.displayLanguage.value = localeCalibration.preference ?? "auto";
    }
  } catch {
    // A preference read must not interrupt opening a board or using the UI.
  } finally {
    localeCalibration.abort(request);
  }
}

let preferenceVersion = 0;
let queuedPreference: { locale: LocalePreference; version: number } | undefined;
let savingPreference = false;

function reportPreferenceSave(key: I18nKey): void {
  elements.displayLanguageStatus.hidden = false;
  localizeText(elements.displayLanguageStatus, key);
}

async function saveLocalePreference(): Promise<void> {
  if (state.destroyed || savingPreference || !queuedPreference) return;
  const args = preferenceArgs();
  if (!args) {
    reportPreferenceSave("settings.language.saveError");
    return;
  }
  const { locale, version } = queuedPreference;
  queuedPreference = undefined;
  savingPreference = true;
  reportPreferenceSave("settings.language.saving");
  let saved = false;
  try {
    const result = await callServerTool("team_ui_preferences_save", { ...args, locale });
    const preference = readRecord(payloadOf(result)?.preferences);
    saved = !result.isError && preference?.schemaVersion === 1 && preference.locale === locale;
  } catch {
    // Keep the local choice even when the global preference could not be saved.
  } finally {
    savingPreference = false;
    if (state.destroyed) return;
    if (version === preferenceVersion) {
      reportPreferenceSave(saved ? "settings.language.saved" : "settings.language.saveError");
    }
    // Serialize writes so a slow older choice cannot persist after the latest one.
    if (queuedPreference) void saveLocalePreference();
  }
}

function bindDisplayLanguage(): void {
  elements.displayLanguage.addEventListener("change", () => {
    const choice = elements.displayLanguage.value;
    if (choice !== "auto" && choice !== "zh-CN" && choice !== "en") return;
    localeCalibration.noteUserChoice(choice);
    queuedPreference = { locale: choice, version: ++preferenceVersion };
    void saveLocalePreference();
  });
}

async function fetchSnapshot(token: string, signal: AbortSignal, since?: string): Promise<UiSnapshotView | UiSnapshotUnchanged> {
  const result = await callServerTool("team_ui_get_snapshot", { view_token: token, ...(since === undefined ? {} : { since_version: since }) },
    { signal, timeout: 15_000 });
  const payload = result.structuredContent ?? parseJsonText(readContentText(result.content));
  if (result.isError) {
    const error = readRecord(readRecord(payload)?.error);
    if (error?.code === "TEAM_UI_VIEW_EXPIRED") throw new Error(TOKEN_EXPIRED_MESSAGE);
    throw new Error("snapshot_unavailable");
  }
  const record = readRecord(payload);
  if (record?.unchanged === true) {
    const unchanged = readSnapshotUnchanged(record, since);
    if (!unchanged) throw new Error("snapshot_unavailable");
    return unchanged;
  }
  const snapshot = readSnapshot(payload);
  if (!snapshot) throw new Error("snapshot_unavailable");
  return snapshot;
}

function fetchAvatars(token: string, signal: AbortSignal): Promise<LoadedAvatarPages> {
  return loadAvatarPages(async (cursor) => {
    const result = await callServerTool("team_ui_get_avatars", { view_token: token, ...(cursor ? { cursor } : {}) }, { signal, timeout: 10_000 });
    if (result.isError) throw new Error("avatars_unavailable");
    return payloadOf(result);
  }, signal);
}
let avatarRequest: AbortController | null = null;
let avatarsToken: string | null = null;

let nextAvatarAttemptAt = 0;

function invalidateAvatarRequest(): void {
  avatarRequest?.abort();
  avatarRequest = null;
  avatarsToken = null;
  nextAvatarAttemptAt = 0;
}

function restartAvatarRequest(): void {
  invalidateAvatarRequest();
  void ensureAvatars();
}

async function ensureAvatars(): Promise<void> {
  const token = state.token;
  if (state.destroyed || avatarRequest || !token || !state.snapshot?.nodes.length || avatarsToken === token) return;
  if (document.hidden || Date.now() < nextAvatarAttemptAt) return;
  const request = new AbortController();
  avatarRequest = request;
  nextAvatarAttemptAt = Date.now() + 5_000;
  try {
    const response = await fetchAvatars(token, request.signal);
    if (!response.avatars.size || avatarRequest !== request || token !== state.token) return;
    state.avatarPlane = response;
    avatarsToken = token;
    state.avatarRevision += 1;
    renderTopology();
    renderBoard();
    if (state.surface === "member") renderMemberView();
    else renderDrawer();
  } catch {
    // Optional artwork must not interrupt polling. Existing fallbacks remain.
  } finally {
    if (avatarRequest === request) avatarRequest = null;
  }
}

const TOKEN_EXPIRED_MESSAGE = "view_token_expired";

let pollTimer: number | null = null;
let pollStopped = false;
let pollInFlight = false;
let pollAbort: AbortController | null = null;
let pollGeneration = 0;
const snapshotPolling = new SnapshotPolling();
let pollToken: string | null = null;
let pollDueAt = 0;

function pollDelay(): number {
  return snapshotPolling.delay();
}

function activatePolling(): void {
  const previousDelay = pollDelay();
  snapshotPolling.activate();
  const delay = pollDelay();
  if (delay < previousDelay && pollInFlight && pollAbort && !pollAbort.signal.aborted) {
    // Fence a request that started before the cadence was accelerated.
    pollGeneration += 1;
    pollAbort.abort();
  }
  if (pollTimer !== null && pollDueAt > Date.now() + delay) clearPollTimer();
  schedulePoll(delay);
}

function startPolling(): void {
  if (!pollStopped) return;
  pollStopped = false;
  schedulePoll(pollDelay());
}

function clearPollTimer(): void {
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
    pollTimer = null;
  }
}

function stopPolling(): void {
  pollStopped = true;
  pollGeneration += 1;
  clearPollTimer();
  if (pollAbort) {
    pollAbort.abort();
    pollAbort = null;
  }
}

function schedulePoll(delay: number): void {
  if (pollStopped || document.hidden || !state.token || pollTimer !== null) return;
  pollDueAt = Date.now() + delay;
  pollTimer = window.setTimeout(() => {
    pollTimer = null;
    void runPoll();
  }, delay);
}

async function runPoll(): Promise<void> {
  if (pollStopped || document.hidden) return;
  clearPollTimer();
  if (pollInFlight) {
    // A previous request can still be unwinding after a visibility or token
    // change. Never lose the only scheduled refresh for the current view.
    schedulePoll(Math.min(UI_REFRESH_MS, pollDelay()));
    return;
  }
  const token = state.token;
  if (!token) return;
  if (token !== pollToken) {
    snapshotPolling.reset();
    pollToken = token;
  }
  pollInFlight = true;
  const generation = ++pollGeneration;
  const controller = new AbortController();
  pollAbort = controller;
  try {
    const requestStartedAt = Date.now();
    const reply = await fetchSnapshot(token, controller.signal, state.snapshot ? snapshotPolling.version : undefined);
    if (generation !== pollGeneration || document.hidden || controller.signal.aborted) return;
    if (token !== state.token) return;
    const recovered = state.statusKind === "error";
    if ("unchanged" in reply) {
      const snapshot = state.snapshot;
      if (!snapshot || reply.version !== snapshotPolling.version) throw new Error("snapshot_unavailable");
      snapshotPolling.success(reply, requestStartedAt);
      applySnapshot(snapshot, false, true);
    } else {
      snapshotPolling.success(reply, requestStartedAt);
      applySnapshot(reply, state.snapshot === null);
    }
    if (recovered) showToast(t("chrome.sync.recovered"), "ok");
  } catch (error) {
    if (generation !== pollGeneration || token !== state.token) return;
    if (document.hidden || controller.signal.aborted) return;
    if (error instanceof Error && error.message === TOKEN_EXPIRED_MESSAGE) {
      recoverStaleBoard();
      return;
    }
    snapshotPolling.failure();
    showSyncError("chrome.sync.snapshotUnavailable");
    if (state.surface === "member") renderMemberView(true);
    else renderDrawer(true);
  } finally {
    pollInFlight = false;
    if (pollAbort === controller) pollAbort = null;
    schedulePoll(pollDelay());
  }
}

const topology = createTopology({
  shell: elements.graphShell,
  canvas: elements.graphCanvas,
  leadTier: elements.graphLead,
  teammateTier: elements.graphTeammates,
  empty: elements.graphEmpty,
  edges: elements.graphEdges,
  flow: elements.flowLayer,
  onSelect: selectNode,
  onDoubleClick: (id) => focusMember(id),
  avatarFor: (node) => avatarFor(node)?.asset,
});

const taskBoardView = createTaskBoardView({
  board: elements.board,
  filters: elements.boardFilters,
  layoutToggle: elements.boardLayoutToggle,
  focusRow: elements.boardFocus,
  focusLabel: elements.boardFocusLabel,
  clearFocus: elements.clearBoardFocus,
  searchInput: document.getElementById("board-search") as HTMLInputElement | null ?? undefined,
  clearSearch: document.getElementById("board-search-clear") as HTMLButtonElement | null ?? undefined,
  memberFilter: document.getElementById("board-member-filter") as HTMLSelectElement | null ?? undefined,
  attentionFilter: document.getElementById("board-attention-filter") as HTMLSelectElement | null ?? undefined,
  filterStatus: document.getElementById("board-filter-status") ?? undefined,
  filterFeedback: document.getElementById("board-filter-feedback") ?? undefined,
  resetFilters: document.getElementById("board-reset-filters") as HTMLButtonElement | null ?? undefined,
  depsHint: document.getElementById("board-deps-hint") ?? undefined,
  revealDeps: document.getElementById("board-show-deps") as HTMLButtonElement | null ?? undefined,
  onTask: selectTask,
  onMember: focusMemberInBoard,
  onClearFocus: clearFocus,
  onViewDiff: (task) => openTaskDiff(task),
  onIntervene: (task, member) => {
    if (member) focusMember(member.id);
    else openDrawer("task", task.id);
  },
  avatarFor: (node) => avatarFor(node)?.asset,
});

function renderTopology(): void {
  const { nodes, edges, tasks } = state.snapshot ?? { nodes: [], edges: [], tasks: [] };
  const task = findTask(state.focusTaskId);
  const owner = task ? findTaskOwner(task, nodes) : undefined;
  const compact = state.viewMode === "tasks" || (state.viewMode === "split" && state.crewCompact);
  const compactText = String(compact);
  if (elements.topologyPanel.dataset.compact !== compactText) elements.topologyPanel.dataset.compact = compactText;
  const toggle = elements.topologyCompactBtn;
  const toggleLabel = compact ? t("topology.expand") : t("topology.collapse");
  if (toggle.getAttribute("aria-pressed") !== compactText) toggle.setAttribute("aria-pressed", compactText);
  if (toggle.getAttribute("aria-label") !== toggleLabel) toggle.setAttribute("aria-label", toggleLabel);
  if (toggle.title !== toggleLabel) toggle.title = toggleLabel;
  const hideSplitter = state.viewMode !== "split" || compact;
  if (elements.splitter.hidden !== hideSplitter) elements.splitter.hidden = hideSplitter;
  topology.render({ nodes, edges, tasks, selectedNodeId: state.focusedMemberId, ownerNodeId: owner?.id ?? null, compact,
    avatarRevision: state.avatarRevision });
}

function renderBoard(resetFilters = false): void {
  if (resetFilters) taskBoardView.resetFilters();
  const { tasks, nodes } = state.snapshot ?? { tasks: [], nodes: [] };
  taskBoardView.render({
    tasks,
    nodes,
    focusedMemberId: state.focusedMemberId,
    focusedTaskId: state.focusTaskId,
    avatarRevision: state.avatarRevision,
    ...(state.snapshot === null ? {} : { taskCount: state.snapshot.task_count }),
  });
}

/** Repaint mounted surfaces without changing their session or request bindings. */
function refreshLocale(): void {
  const focused = document.activeElement;
  const controls = "button, a[href], [tabindex]";
  const repaintRoots = [elements.attentionBanner, elements.statsPopover, elements.statusLayer,
    elements.approvalBlock, elements.approvalNote, elements.workspaceMenu];
  const focusRoot = repaintRoots.find(root => root.contains(focused));
  const focusIndex = focusRoot ? [...focusRoot.querySelectorAll(controls)].indexOf(focused!) : -1;
  const scrollNodes = new Set<HTMLElement>([elements.stage, elements.board, ...repaintRoots]);
  for (let ancestor = focused?.parentElement; ancestor; ancestor = ancestor.parentElement) scrollNodes.add(ancestor);
  const scroll = [...scrollNodes].map(node => [node, node.scrollLeft, node.scrollTop] as const);

  applyStaticI18n();
  settings.refreshLocale();
  renderTopology();
  taskBoardView.refreshLocale();
  renderAttentionBanner();
  renderActivity();
  refreshDrawerLocale();
  refreshMemberLocale();
  renderStatus();
  updateHeader();
  if (elements.boardSwitcher.dataset.open === "true") renderBoardMenu();
  else if (elements.workspaceSwitcher.dataset.open === "true") setWorkspaceMenu(true);
  if (focused instanceof HTMLElement && document.activeElement !== focused) {
    const next = focused.isConnected ? focused : focusRoot?.querySelectorAll<HTMLElement>(controls)[focusIndex];
    next?.focus({ preventScroll: true });
  }
  for (const [node, left, top] of scroll) {
    if (node.scrollLeft !== left) node.scrollLeft = left;
    if (node.scrollTop !== top) node.scrollTop = top;
  }
  state.liquidGlass?.syncAllPills(true);
}

async function ensureModelAliases(): Promise<void> {
  const token = state.token;
  if (!token || state.destroyed) return;
  try {
    const result = await callServerTool("team_ui_avatar_settings_get", { view_token: token }, { timeout: 10_000 });
    const payload = payloadOf(result);
    if (!state.destroyed && token === state.token && !result.isError && Array.isArray(payload?.models)) {
      const rows: Array<{ alias: string; label: string }> = [];
      for (const item of payload.models) {
        const rec = readRecord(item);
        const alias = readString(rec?.alias);
        if (alias) rows.push({ alias, label: readString(rec?.label) || alias });
      }
      state.availableModelAliases = rows;
      if (state.surface === "member") renderMemberView();
      else if (state.drawerOpen) renderDrawer();
    }
  } catch { /* Optional list for model switcher. */ }
}

function cancelBootstrap(): void {
  if (bootTimer !== undefined) window.clearTimeout(bootTimer);
  bootTimer = undefined;
}

function confirmWorkspaceRoot(workspaceRoot: string): void {
  const provisional = boardDraftKey(state.workspaceRoot, state.boardId, state.token);
  const confirmed = boardDraftKey(workspaceRoot, state.boardId);
  const restored = draftStash.confirm(provisional, confirmed, state);
  state.workspaceRoot = workspaceRoot;
  if (restored) syncComposerDraft();
  updateSettingsPanels(); // Includes the existing workspace settings draft promotion.
  void calibrateSurfaceStyle();
}

function updateBoardDirectory(payload: ReturnType<typeof payloadOf>): BoardSummary[] | undefined {
  if (!Array.isArray(payload?.boards)) return;
  const boards = readBoards(payload.boards);
  // A board list is authoritative. The server omits workspaces with fewer than two roots.
  const workspaces = readWorkspaces(payload.workspaces);
  const previousWorkspaces = state.workspaces;
  state.boards = boards;
  state.workspaces = workspaces;
  if (elements.boardSwitcher.dataset.open === "true") renderBoardMenu();
  if (elements.workspaceSwitcher.dataset.open === "true" && previousWorkspaces.some(old =>
    !workspaces.some(next => next.workspace_root === old.workspace_root))) setWorkspaceMenu(false);
  return boards;
}

function installBoardResult(result: unknown, ownership?: { explicitOpen?: boolean; manualWorkspaceRoot?: string }): boolean {
  const record = readRecord(result);
  if (!record || record.isError === true) return false;
  const payload = payloadOf(result);
  const open = readOpenResult(payload);
  const token = readToken(readRecord(record._meta)?.view_token);
  const root = readString(payload?.workspace_root).trim();
  const workspaceRoot = root.includes("\u0000") ? "" : root;
  if (!open || (!(token && open.board_id) && !open.needs_selection)) return false;
  updateBoardDirectory(payload);
  if (token && open.board_id) {
    if (ownership?.explicitOpen) state.openedExplicitly = true;
    if (ownership?.manualWorkspaceRoot) state.pinnedWorkspaceRoot = workspaceRoot || ownership.manualWorkspaceRoot;
    const sameBinding = token === state.token && open.board_id === state.boardId;
    if (sameBinding && !state.workspaceRoot && workspaceRoot) {
      // The compact open already started this view. A bound reply can confirm
      // its root without restarting the snapshot, member or settings session.
      confirmWorkspaceRoot(workspaceRoot);
    } else if (!sameBinding || (workspaceRoot && workspaceRoot !== state.workspaceRoot)) {
      clearSessionState();
      state.token = token;
      state.boardId = open.board_id;
      state.workspaceRoot = workspaceRoot;
      draftStash.restore(boardDraftKey(state.workspaceRoot, state.boardId, token), state);
      state.statusKind = "loading";
      renderStatus();
      updateHeader();
      startLiveSync();
      void runPoll();
      void ensureModelAliases();
      updateSettingsPanels();
      if (state.surface === "settings" && state.settingsTab === "orchestration") {
        void loadApproval();
        void loadRuntimePolicy();
      }
      // Bootstrap may report a surface style saved elsewhere; adopt it once per board.
      void calibrateSurfaceStyle();
      void calibrateLocale();
      void saveLocalePreference();
    } else {
      state.workspaceRoot = workspaceRoot || state.workspaceRoot;
    }
    updateHeader();
    return true;
  }
  if (open.needs_selection) {
    const switchedWorkspace = payload?.workspace_changed === true;
    const activeRoot = readString(payload?.active_workspace_root);
    if (switchedWorkspace && ownership?.manualWorkspaceRoot) state.pinnedWorkspaceRoot = activeRoot || ownership.manualWorkspaceRoot;
    if (switchedWorkspace) clearSessionState();
    if (switchedWorkspace && activeRoot) state.workspaceRoot = activeRoot;
    if (!state.token || switchedWorkspace) {
      showNeedsSelection(switchedWorkspace ? "chrome.recover.projectEmpty" : "chrome.recover.none");
    } else updateHeader();
    return true;
  }
  return false;
}

// MCP App discovery uses its view token; host context carries no conversation identity.
function bootstrapArgs(boundToken?: string): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  if (boundToken) args.view_token = boundToken;
  if (state.includeArchived) args.include_archived = true;
  return args;
}

function stopLiveSync(): void {
  stopPolling();
  snapshotPolling.reset();
  pollToken = null;
}

function startLiveSync(): void {
  stopPolling();
  if (state.token !== pollToken) {
    snapshotPolling.reset();
    pollToken = state.token;
  } else {
    snapshotPolling.activate();
  }
  startPolling();
}

function hasCurrentRunningMembers(): boolean {
  const nodes = state.snapshot?.nodes ?? [];
  return nodes.some((node) => isRunningNode(node));
}

function protectsCurrentWorkspace(): boolean {
  return Boolean(state.token && state.workspaceRoot && (state.openedExplicitly
    || state.pinnedWorkspaceRoot?.toLowerCase() === state.workspaceRoot.toLowerCase()
    || hasCurrentRunningMembers()));
}

function discoveredWorkspaceChange(payload: NonNullable<ReturnType<typeof payloadOf>>): { workspaceChanged: boolean; activeRoot?: string } {
  const activeRoot = readString(payload.active_workspace_root).trim() || undefined;
  const workspaceChanged = payload.workspace_changed === true
    || Boolean(activeRoot && state.workspaceRoot && activeRoot.toLowerCase() !== state.workspaceRoot.toLowerCase());
  return { workspaceChanged, ...(activeRoot ? { activeRoot } : {}) };
}

function syncWorkspaceOptions(payload: NonNullable<ReturnType<typeof payloadOf>>): void {
  // This reply belongs to a different project. Its board list (including an empty
  // list) says nothing about this panel's board directory.
  if (Array.isArray(payload.workspaces)) state.workspaces = readWorkspaces(payload.workspaces);
  updateHeader();
}

// Settings drafts are not the only unsent text: member and relay composers keep
// their own maps, so an automatic board switch has to respect both.
function hasUnsavedDraft(): boolean {
  return hasUnsavedSettingsDraft() || hasUnsentDraft(state);
}

function pickAutoFollowCandidate(boards: readonly BoardSummary[]): BoardSummary | null {
  const visible = boards.filter((board) => board.archived !== true);
  if (visible.length === 0) return null;
  const byUpdated = (a: BoardSummary, b: BoardSummary) => (b.updated_at ?? "").localeCompare(a.updated_at ?? "");
  const withRunning = visible.filter((board) => (board.running_member_count ?? 0) > 0).sort(byUpdated)[0];
  if (withRunning) return withRunning;
  const withActive = visible.filter((board) => (board.active_task_count ?? 0) > 0).sort(byUpdated)[0];
  if (withActive) return withActive;
  const nonEmpty = visible.filter((board) => board.task_count > 0).sort(byUpdated)[0];
  return nonEmpty ?? null;
}

function beginBoardBootstrap(boundToken?: string) {
  const args = bootstrapArgs(boundToken);
  const directory = ++directoryVersion;
  const navigation = navigationVersion;
  const { token, boardId, workspaceRoot, draftVersions } = state;
  const provisional = token && args.view_token === token && boardId && !workspaceRoot
    ? boardDraftKey("", boardId, token) : null;
  // Draft maps change on a genuine view replacement, not on its first snapshot.
  const sameView = () => token === state.token && boardId === state.boardId && draftVersions === state.draftVersions;
  return {
    args, token, boardId, provisional, sameView,
    current: () => !state.destroyed && directory === directoryVersion && navigation === navigationVersion
      && sameView(),
  };
}

function bootstrapReply(request: ReturnType<typeof beginBoardBootstrap>, result: unknown) {
  if (state.destroyed) return null;
  const record = readRecord(result);
  if (!record || record.isError === true) return null;
  const payload = payloadOf(result);
  if (!payload) return null;
  const open = readOpenResult(payload);
  const credential = readRecord(record._meta)?.view_token;
  const bound = request.args.view_token !== undefined;
  const matchesBinding = bound && request.args.view_token === request.token && readToken(credential) === request.token
    && Boolean(request.boardId) && open?.board_id === request.boardId && open?.needs_selection !== true;
  const root = readString(payload.workspace_root).trim();
  if (matchesBinding && request.provisional && root && !root.includes("\u0000")) {
    // Ownership evidence is independent of directory freshness. The old view can
    // still be live while a newer manual selection is in flight (or fails).
    if (request.sameView()) {
      if (!state.workspaceRoot) confirmWorkspaceRoot(root);
    } else {
      const active = boardDraftKey(state.workspaceRoot, state.boardId, state.token);
      draftStash.confirmParked(request.provisional, boardDraftKey(root, request.boardId), active);
    }
  }
  const directoryOnly = bound && request.args.view_token === request.token && credential === undefined
    && open?.needs_selection === true && !open.board_id;
  if (!request.current() || (bound && !matchesBinding && !directoryOnly)) return null;
  return { payload, directoryOnly };
}

async function refreshBoardsForAutoFollow(allowSelection = true): Promise<void> {
  if (state.destroyed || state.selectingBoardVersion !== undefined) return;
  try {
    const request = beginBoardBootstrap(state.token ?? undefined);
    const result = await callServerTool("team_ui_bootstrap", request.args, { timeout: 10_000 });
    const reply = bootstrapReply(request, result);
    if (!reply) return;
    const { payload } = reply;
    const { workspaceChanged, activeRoot } = discoveredWorkspaceChange(payload);
    if (workspaceChanged) {
      syncWorkspaceOptions(payload);
      if (protectsCurrentWorkspace() || !Array.isArray(payload.boards)) return;
    }
    // Use the other project's directory to find a candidate, but install it only on a switch.
    const nextBoards = workspaceChanged ? readBoards(payload.boards) : updateBoardDirectory(payload);
    if (!nextBoards) return;
    if (!workspaceChanged) updateHeader();
    if (reply.directoryOnly) return; // A scope refusal can update menus, not navigate the bound view.
    if (!allowSelection || (!state.autoFollowLatestBoard && !workspaceChanged) || hasUnsavedDraft()) return;
    const rawRecId = payload.recommended_board_id ?? payload.board_id;
    const rawRecRoot = payload.recommended_workspace_root ?? payload.workspace_root;
    const preferredId = typeof rawRecId === "string" && rawRecId.trim().length > 0 ? rawRecId.trim() : undefined;
    const preferredRoot = typeof rawRecRoot === "string" && rawRecRoot.trim().length > 0 ? rawRecRoot.trim() : undefined;
    const serverPreferred = preferredId && preferredRoot
      ? nextBoards.find((b) => b.board_id === preferredId && b.workspace_root === preferredRoot && b.archived !== true) ?? null
      : null;
    const candidate = serverPreferred ?? pickAutoFollowCandidate(nextBoards);
    if (!candidate) {
      if (workspaceChanged) {
        installBoardResult({
          structuredContent: {
            needs_selection: true,
            workspace_changed: true,
            boards: payload.boards,
            workspaces: payload.workspaces,
            ...(activeRoot ? { active_workspace_root: activeRoot } : {}),
          },
        });
      }
      return;
    }
    const same = candidate.board_id === state.boardId && candidate.workspace_root === state.workspaceRoot;
    if (same) return;
    if (!workspaceChanged && hasCurrentRunningMembers()) return;
    const isFreshActivity = workspaceChanged
      || serverPreferred !== null
      || (candidate.running_member_count ?? 0) > 0
      || (candidate.active_task_count ?? 0) > 0
      || ((candidate.updated_at ?? "") > (state.snapshot?.updatedAt ?? ""));
    if (!isFreshActivity) return;
    await selectBoard(candidate, { manual: false });
    if (state.boardId === candidate.board_id && state.workspaceRoot === candidate.workspace_root) {
      showToast(t("chrome.follow.switched", { boardId: candidate.board_id }), "info");
    }
  } catch { /* Best-effort background board check. */ }
}

function recoverStaleBoard(): void {
  clearSessionState();
  state.statusKind = "loading";
  state.statusMessage = null;
  renderStatus();
  updateHeader();
  void recoverBoard();
}

async function recoverBoard(boundToken?: string): Promise<void> {
  if (state.destroyed) return;
  ++navigationVersion;
  finishBoardSelection();
  const request = beginBoardBootstrap(boundToken);
  try {
    const result = await callServerTool("team_ui_bootstrap", request.args);
    const reply = bootstrapReply(request, result);
    if (reply && boundToken) {
      // A bound refresh never switches projects.
      if (discoveredWorkspaceChange(reply.payload).workspaceChanged) {
        syncWorkspaceOptions(reply.payload);
        return;
      }
      const boards = updateBoardDirectory(reply.payload);
      if (boards || !reply.directoryOnly) updateHeader();
      return;
    }
    if (reply && installBoardResult(result)) return;
  } catch { /* The host can reject a background call; allow manual recovery. */ }
  if (request.current() && !state.token) showNeedsSelection("chrome.recover.retry");
}

function requestBoardSelection(option: BoardSummary): void {
  elements.boardTrigger.focus();
  setBoardMenu(false);
  if (connectionShown() && option.board_id === state.boardId && option.workspace_root === state.workspaceRoot) return;
  acceptConnectionNavigation(() => void selectBoard(option, { manual: true }), elements.boardTrigger);
}

function requestWorkspaceSelection(workspaceRoot: string): void {
  elements.workspaceTrigger.focus();
  setWorkspaceMenu(false);
  if (workspaceRoot.toLowerCase() === state.workspaceRoot.toLowerCase()) return;
  acceptConnectionNavigation(() => void switchWorkspace(workspaceRoot), elements.workspaceTrigger);
}

async function switchWorkspace(workspaceRoot: string): Promise<void> {
  const version = ++navigationVersion;
  const token = state.token;
  state.selectingBoardVersion = version;
  state.autoFollowLatestBoard = true;
  if (connectionShown()) updateSettingsPanels();
  else if (state.surface === "settings" && state.settingsTab === "appearance") updateAvatarSettings();
  try {
    const args: Record<string, unknown> = {
      ...bootstrapArgs(token ?? undefined),
      switch_workspace_root: workspaceRoot,
    };
    const result = await callServerTool("team_ui_bootstrap", args);
    if (state.destroyed || version !== navigationVersion) return;
    if (installBoardResult(result, { manualWorkspaceRoot: workspaceRoot })) return;
  } catch { /* Retain the current view if workspace switch fails. */ }
  finally {
    finishBoardSelection(version);
  }
  if (!state.destroyed && version === navigationVersion) showToast(t("chrome.workspace.switchFailed"), "error");
}

async function selectBoard(option: BoardSummary, opts: { manual?: boolean } = {}): Promise<void> {
  const version = ++navigationVersion;
  const token = state.token;
  state.selectingBoardVersion = version;
  if (opts.manual) {
    const latest = pickAutoFollowCandidate(state.boards);
    const pickedLatest = latest !== null && latest.board_id === option.board_id && latest.workspace_root === option.workspace_root;
    state.autoFollowLatestBoard = pickedLatest;
  }
  if (connectionShown()) updateSettingsPanels();
  else if (state.surface === "settings" && state.settingsTab === "appearance") updateAvatarSettings();
  try {
    const result = await callServerTool("team_ui_select_board", {
      workspace_root: option.workspace_root, board_id: option.board_id, ...(token ? { view_token: token } : {}),
    });
    if (state.destroyed || version !== navigationVersion) return;
    // A poll can make the current board active without changing the navigation version.
    if (opts.manual === false) {
      if (hasUnsavedDraft()) return;
      if (option.workspace_root.toLowerCase() !== state.workspaceRoot.toLowerCase()) {
        if (protectsCurrentWorkspace()) return;
      } else if (hasCurrentRunningMembers()) return;
    }
    if (installBoardResult(result, opts.manual ? { manualWorkspaceRoot: option.workspace_root } : undefined)) return;
  } catch { /* Retain the current view if selection fails. */ }
  finally {
    finishBoardSelection(version);
  }
  if (!state.destroyed && version === navigationVersion) showToast(t("chrome.board.switchFailed"), "error");
}

function handleToolResult(result: unknown): void {
  if (state.destroyed) return;
  const record = readRecord(result);
  const token = readToken(readRecord(record?._meta)?.view_token);
  if (!token) {
    // An empty manual launch may refresh the directory, but it must not clear
    // an already bound view or its drafts.
    if (record?.isError !== true && readOpenResult(payloadOf(result))?.needs_selection === true) {
      cancelBootstrap();
      void recoverBoard(state.token ?? undefined);
    }
    return;
  }
  if (!installBoardResult(result, { explicitOpen: true })) return;
  cancelBootstrap();
  void recoverBoard(token);
}

function finishBoardSelection(version = state.selectingBoardVersion): void {
  if (version === undefined || version !== state.selectingBoardVersion) return;
  state.selectingBoardVersion = undefined;
  if (connectionShown()) updateSettingsPanels();
  else if (state.surface === "settings" && state.settingsTab === "appearance") updateAvatarSettings();
}

function clearSessionState(): void {
  // Stash before the reset below empties the draft maps; clearSessionState also
  // runs when switching boards, and installBoardResult restores the new board's text.
  draftStash.stow(boardDraftKey(state.workspaceRoot, state.boardId, state.token), state);
  resetSharedTransition();
  if (state.surface === "member") setSurface("main", true);
  stopLiveSync();
  state.token = null;
  // Invalidate armed confirmations, cached panels and in-flight replies from the old session.
  state.sessionGeneration = (state.sessionGeneration ?? 0) + 1;
  finishConnectionNavigation(false);
  updateSettingsPanels();
  state.attentionExpanded = false;
  state.snapshot = null;
  state.boardId = "";
  state.workspaceRoot = "";
  state.drafts = Object.create(null) as Record<string, string>;
  state.draftVersions = Object.create(null) as Record<string, number>;
  invalidateRuntimePolicy();
  closeMember();
  state.availableModelAliases = [];
  state.relayDraftVersions = Object.create(null) as Record<string, number>;
  state.relayDrafts = Object.create(null) as Record<string, string>;
  state.avatarPlane = null;
  state.sending = state.relaySending = false;
  state.approval = freshApproval();
  setActivityOpen(false);
  invalidateAvatarRequest();
  clearFocus(false);
  renderTopology();
  renderBoard(true);
  renderActivity();
}

function showNeedsSelection(message: I18nKey): void {
  stopPolling();
  state.statusKind = "needs_selection";
  state.statusMessage = message;
  renderStatus();
  updateHeader();
}

function showSyncError(message: I18nKey): void {
  state.statusKind = "error";
  state.statusMessage = message;
  renderStatus();
  updateHeader();
}

let autoFollowPollTick = 0;

function applySnapshot(snapshot: UiSnapshotView, initial: boolean, unchanged = false): void {
  if (unchanged) {
    if (state.statusKind !== "none") {
      state.statusKind = "none";
      state.statusMessage = null;
      renderStatus();
      updateHeader();
      if (state.surface === "member") renderMemberView();
      else renderDrawer();
    }
  } else {
    const prevSnapshot = state.snapshot;
    const prior = prevSnapshot?.plan;
    const statusChanged = state.statusKind !== "none";
    const boardChanged = !prevSnapshot || prevSnapshot.board_id !== snapshot.board_id;
    state.snapshot = snapshot;
    state.boardId = snapshot.board_id || state.boardId;
    state.statusKind = "none";
    state.statusMessage = null;
    if (boardChanged) {
      // A board switch can reuse the workspace and board-scoped IDs;
      // advance the generation so the newly installed board never inherits old state.
      state.sessionGeneration = (state.sessionGeneration ?? 0) + 1;
      state.attentionExpanded = false;
      state.focusedMemberId = null;
    }
    const { workspaceRoot, dismissedAttentionKeys } = state;
    const boardId = snapshot.board_id;
    if (workspaceRoot && boardId && dismissedAttentionKeys.size > 0) {
      const prefix = attentionScopePrefix(workspaceRoot, boardId);
      const activeSignatures = new Set(collectAttentionItems(snapshot, { workspaceRoot, boardId }).map(item => item.signature));
      const removed: string[] = [];
      for (const signature of dismissedAttentionKeys) {
        if (signature.startsWith(prefix) && !activeSignatures.has(signature)) {
          dismissedAttentionKeys.delete(signature);
          removed.push(signature);
        }
      }
      if (removed.length > 0) persistDismissedAttentionKeys({ removed });
    }
    const plan = snapshot.plan;
    if (prior && plan?.status === "approved" && (prior.status !== "approved" || prior.revision < plan.revision)) {
      showToast(t("chrome.plan.approvedSummary", { revision: plan.revision, count: plan.task_count }), "ok");
      announce(t("chrome.plan.approvedAnnouncement"));
    }
    // 4 Key-Event Lightweight Toasts (only on transitions, zero noise on routine logs)
    if (prevSnapshot && prevSnapshot.board_id === snapshot.board_id) {
      if ((snapshot.blocked_budget_count ?? 0) > (prevSnapshot.blocked_budget_count ?? 0)) {
        showToast(budgetNotice(snapshot, prevSnapshot), "error");
      } else if ((snapshot.blocked_verify_count ?? 0) > (prevSnapshot.blocked_verify_count ?? 0)) {
        showToast(verifyNotice(snapshot, prevSnapshot), "error");
      } else if ((snapshot.interrupted_count ?? 0) > (prevSnapshot.interrupted_count ?? 0)) {
        showToast(t("board.task.interruptedToast"), "info");
      } else if (snapshot.all_completed === true && prevSnapshot.all_completed !== true) {
        showToast(t("board.task.allDone"), "ok");
      }
    }
    if (state.focusedMemberId && !findNode(state.focusedMemberId)) state.focusedMemberId = null;
    if (state.focusTaskId && !findTask(state.focusTaskId)) state.focusTaskId = null;
    if (state.surface === "main" && ((state.selectedTaskId && !findTask(state.selectedTaskId)) || (state.selectedPlan && !plan))) {
      closeDrawer(false);
    }
    renderTopology();
    renderBoard(boardChanged);
    renderAttentionBanner();
    if (state.surface === "member") renderMemberView();
    else renderDrawer();
    // Activity labels and filtering use event content, member identities, and task
    // subjects/owners, but not routine node logs, usage or the snapshot timestamp.
    const activityInputs = (view: UiSnapshotView) => JSON.stringify([
      view.events,
      view.nodes.map(node => [node.id, node.label, node.kind]),
      view.tasks.map(task => [task.id, task.subject, task.owner]),
    ]);
    if (boardChanged || activityInputs(prevSnapshot) !== activityInputs(snapshot)) renderActivity();
    if (boardChanged || statusChanged) renderStatus();
    updateHeader();
    if (initial) announce(t("chrome.sync.connected"));
    // Settings already refresh on surface, binding and selection transitions.
    if (boardChanged) updateAvatarSettings();
  }
  void ensureAvatars();
  autoFollowPollTick += 1;
  if (snapshot.workspace_changed === true && state.surface !== "settings") {
    const protectedWorkspace = protectsCurrentWorkspace();
    // Still keep the manual project switcher current, without following the other project.
    if (!protectedWorkspace || autoFollowPollTick % 3 === 0) void refreshBoardsForAutoFollow(!protectedWorkspace);
  } else if (state.autoFollowLatestBoard && !hasCurrentRunningMembers() && state.surface !== "settings" && autoFollowPollTick % 3 === 0) {
    void refreshBoardsForAutoFollow();
  }
}

function renderLayout(): void {
  elements.viewMain.dataset.mode = state.viewMode;
  elements.boardPanel.hidden = state.viewMode === "topology";
  const compact = state.viewMode === "tasks" || (state.viewMode === "split" && state.crewCompact);
  elements.splitter.hidden = state.viewMode !== "split" || compact;
  for (const button of elements.viewModeButtons) {
    button.setAttribute("aria-pressed", String(button.dataset.viewMode === state.viewMode));
  }
  state.liquidGlass?.syncPill(elements.viewModeGroup);
  resizeTopology(state.topSize, false);
  taskBoardView.resize();
}

function setViewMode(mode: ViewMode): void {
  if (state.viewMode === mode) return;
  state.viewMode = mode;
  store(VIEW_MODE_KEY, mode);
  // The SVG edge renderer reads .node bounds on resize. Move the artwork, never its anchor.
  flipLayout(elements.viewMain, ".node-avatar, .task-card", () => { renderLayout(); renderTopology(); });
}

function resizeTopology(percent: number, save: boolean): void {
  state.topSize = clamp(percent, MIN_TOP_SIZE, MAX_TOP_SIZE);
  elements.splitter.setAttribute("aria-valuenow", String(Math.round(state.topSize)));
  elements.viewMain.style.setProperty("--top-size", String(state.topSize / 100));
  if (save) store(TOP_SIZE_KEY, String(state.topSize));
}

function bindSplitter(): () => void {
  const splitter = elements.splitter;
  const listeners = new AbortController();
  const { signal } = listeners;
  let pointer: number | undefined;
  let dragOffset = 0;

  function finishDrag(event?: PointerEvent): void {
    if (pointer === undefined || (event && event.pointerId !== pointer)) return;
    const id = pointer;
    pointer = undefined;
    if (splitter.hasPointerCapture(id)) splitter.releasePointerCapture(id);
    elements.app.classList.remove("is-dragging");
    store(TOP_SIZE_KEY, String(state.topSize));
  }

  splitter.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || pointer !== undefined) return;
    pointer = event.pointerId;
    dragOffset = event.clientY - splitter.getBoundingClientRect().top;
    try { splitter.setPointerCapture(pointer); } catch { /* The document also tracks this pointer. */ }
    elements.app.classList.add("is-dragging");
    event.preventDefault();
  }, { signal });
  // Embedded browsers can deliver subsequent events to other elements in the frame.
  const documentEvents = { capture: true, signal };
  document.addEventListener("pointermove", (event) => {
    if (event.pointerId !== pointer) return;
    if (event.pointerType === "mouse" && event.buttons === 0) { finishDrag(event); return; }
    const { top } = elements.viewMain.getBoundingClientRect();
    // The floating chrome leaves the view free to grow with its content. Size the
    // split against the viewport room rather than the full scrolling view.
    const stageStyle = getComputedStyle(elements.stage);
    const height = elements.stage.clientHeight
      - parseFloat(stageStyle.paddingBlockStart) - parseFloat(stageStyle.paddingBlockEnd);
    if (height > 0) resizeTopology((event.clientY - top - dragOffset) / height * 100, false);
  }, documentEvents);
  document.addEventListener("pointerup", finishDrag, documentEvents);
  document.addEventListener("pointercancel", finishDrag, documentEvents);
  splitter.addEventListener("lostpointercapture", finishDrag, { signal });
  window.addEventListener("blur", () => finishDrag(), { signal });
  splitter.addEventListener("keydown", (event) => {
    const delta = event.key === "ArrowUp" ? -4 : event.key === "ArrowDown" ? 4 : 0;
    const percent = event.key === "Home" ? MIN_TOP_SIZE : event.key === "End" ? MAX_TOP_SIZE : delta ? state.topSize + delta : undefined;
    if (percent === undefined) return;
    event.preventDefault();
    resizeTopology(percent, true);
  }, { signal });
  return () => { listeners.abort(); finishDrag(); };
}

function setReadingExpanded(expanded: boolean): void {
  const member = state.surface === "member";
  const shell = member ? elements.memberShell : elements.drawer;
  resizeReadingPanel(ctx, expanded, () => {
    if (member) renderMemberView();
    else renderDrawer();
    const focused = document.activeElement;
    if (!(focused instanceof HTMLElement) || !shell.contains(focused) || !focused.getClientRects().length) {
      shell.querySelector<HTMLElement>(".reading-toggle")?.focus({ preventScroll: true });
    }
  });
}

function setSurface(surface: "main" | "member" | "settings", immediate = false): void {
  const settingsChange = (state.surface === "settings") !== (surface === "settings");
  const returning = state.surface === "settings";
  const origin = settingsChange ? (returning ? elements.settingsBack : elements.settings) : null;
  const before = origin?.getBoundingClientRect();
  const leavingMember = state.surface === "member" && surface !== "member";
  if (leavingMember) {
    if (!immediate && surface === "main") {
      closeSharedTransition(() => setSurface(surface, true), drawer.undock);
      return;
    }
    resetSharedTransition();
    state.readingExpanded = false;
    alignSidebar(ctx, elements.memberShell, false);
    state.selectedNodeId = null;
    state.selectionVersion += 1;
  }
  if (surface !== "main") {
    if (surface === "settings") state.readingExpanded = false;
    if (state.drawerOpen) {
      resetSharedTransition();
      state.selectedTaskId = state.focusTaskId = null;
      state.selectedPlan = false;
      state.drawerOpen = false;
      renderDrawer(true);
    }
    setActivityOpen(false);
    setStatsPopoverOpen(false);
  }
  if (leavingMember) closeMember();
  state.surface = surface;
  const showBoard = surface === "main" || surface === "member";
  elements.viewMode.hidden = !showBoard;
  elements.viewMain.hidden = !showBoard;
  elements.viewMember.hidden = surface !== "member";
  elements.viewSettings.hidden = surface !== "settings";
  elements.activity.hidden = !showBoard;
  renderAttentionBanner();
  renderStatus();
  if (surface === "settings") {
    elements.connectionScope.value = state.connectionScope;
    showSettings(state.settingsTab);
    elements.settingsBack.focus();
  } else if (surface === "member") {
    renderMemberView(true);
    if (!elements.memberBack.hidden) elements.memberBack.focus({ preventScroll: true });
  } else {
    updateSettingsPanels();
    renderLayout();
    renderTopology();
    renderBoard();
    if (leavingMember) restoreFocus();
    else elements.settings.focus();
  }
  if (before && origin) {
    swapSurface(origin, before, returning ? elements.settings : elements.settingsBack,
      returning ? elements.viewMain : elements.viewSettings, returning);
  }
  window.requestAnimationFrame(() => state.liquidGlass?.syncAllPills(true));
}

function updateWidth(): void {
  const width = elements.app.clientWidth;
  const prevWidth = elements.app.dataset.width;
  const nextWidth = width < 480 ? "tight" : width < 760 ? "narrow" : "wide";
  elements.app.dataset.width = nextWidth;
  if (nextWidth !== prevWidth) {
    elements.app.dataset.compact = String(nextWidth === "tight");
    applyStaticI18n(elements.app);
    taskBoardView.refreshLocale();
    updateHeader();
  }
  const nextCompact = resolveCrewCompact(width, state.crewCompactOverride);
  if (nextCompact !== state.crewCompact) {
    state.crewCompact = nextCompact;
    renderTopology();
  }
  if (state.surface === "member") {
    if (!elements.memberShell.classList.contains("is-closing")) alignSidebar(ctx, elements.memberShell, true);
  } else renderDrawer();
  if (!elements.scrim.hidden && elements.app.contains(document.activeElement)) {
    (state.surface === "member" ? elements.memberBack : elements.drawerPanel.querySelector<HTMLElement>(".detail-head .detail-close"))?.focus({ preventScroll: true });
  }
}

function onDocumentKeydown(event: KeyboardEvent): void {
  // A base-select picker dispatches Escape from an option before its native close action.
  if (event.defaultPrevented || document.querySelector("dialog:modal")) return;
  if (CSS.supports("selector(select:open)") && document.querySelector("select:open")) return;
  if (event.key === "Escape") {
    if (state.readingExpanded) {
      // Restoring also disarms confirmation; the next Escape can close safely.
      if (state.killArmedNodeId) resetKillArm();
      setReadingExpanded(false);
    } else if (elements.boardSwitcher.dataset.open === "true") { setBoardMenu(false); elements.boardTrigger.focus(); }
    else if (elements.workspaceSwitcher.dataset.open === "true") { setWorkspaceMenu(false); elements.workspaceTrigger.focus(); }
    else if (state.statsPopoverOpen) { setStatsPopoverOpen(false); elements.statsTrigger.focus(); }
    else if (state.activityOpen) { setActivityOpen(false); elements.activityToggle.focus(); }
    else if (state.killArmedNodeId) { resetKillArm(); renderMemberView(true); }
    else if (state.drawerOpen) clearFocus();
    else if (state.surface === "member") setSurface("main");
    else if (state.surface === "settings") acceptConnectionNavigation(() => setSurface("main"));
    else if (state.focusedMemberId || state.focusTaskId) clearFocus();
    else return;
    event.preventDefault();
  } else if (event.key === "Tab" && !elements.scrim.hidden) {
    const panel = state.surface === "member" ? elements.viewMember : elements.drawerPanel;
    const controls = [...panel.querySelectorAll<HTMLElement>("button, textarea, select, input, a[href], [tabindex]")]
      .filter(el => el.tabIndex >= 0 && !el.matches(":disabled") && el.getClientRects().length > 0);
    const first = controls[0];
    const last = controls.at(-1);
    if (event.shiftKey && document.activeElement === first && last) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last && first) { event.preventDefault(); first.focus(); }
  }
}

async function boot(): Promise<void> {
  const docListeners = new AbortController();
  const docSignal = docListeners.signal;
  elements.viewMember.classList.add("morph-inner");
  elements.memberShell.append(elements.viewMember);
  const disposeSplitter = bindSplitter();
  renderLayout();
  renderTopology();
  renderBoard();
  renderActivity();
  renderStatus();
  updateHeader();
  updateHostContext(undefined);
  const stopLocaleRefresh = onLocaleChange(refreshLocale);
  bindDisplayLanguage();
  for (const button of elements.viewModeButtons) {
    button.addEventListener("click", () => setViewMode(button.dataset.viewMode as ViewMode));
  }
  document.addEventListener("pointerdown", (event) => {
    document.documentElement.dataset.navigation = "pointer";
    if (!(event.target instanceof Node) || elements.boardDelete?.open) return;
    if (elements.boardSwitcher.dataset.open === "true"
      && !elements.boardSwitcher.contains(event.target)
      && !elements.boardMenu.contains(event.target)) setBoardMenu(false);
    if (elements.workspaceSwitcher.dataset.open === "true"
      && !elements.workspaceSwitcher.contains(event.target)
      && !elements.workspaceMenu.contains(event.target)) setWorkspaceMenu(false);
    if (state.statsPopoverOpen
      && !elements.statsTrigger.contains(event.target)
      && !elements.statsPopover.contains(event.target)) setStatsPopoverOpen(false);
    if (state.activityOpen && !elements.activity.contains(event.target)) setActivityOpen(false);
  }, { signal: docSignal });
  elements.topologyCompactBtn.addEventListener("click", () => {
    const next = !state.crewCompact;
    state.crewCompact = next;
    state.crewCompactOverride = next;
    store(CREW_COMPACT_KEY, String(next));
    flipLayout(elements.viewMain, ".node-avatar, .task-card", renderTopology);
  });
  const syncManualControls = () => {
    if (state.surface === "member") syncMemberWorktree();
    else if (state.drawerOpen && state.selectedTaskId) drawer.syncTaskWorktree();
  };
  document.addEventListener(MANUAL_WORKTREE_EVENT, syncManualControls, { signal: docSignal });
  document.addEventListener("keydown", () => { document.documentElement.dataset.navigation = "keyboard"; }, { capture: true, signal: docSignal });
  document.addEventListener("keydown", onDocumentKeydown, { signal: docSignal });
  for (const event of ["pointerdown", "keydown", "change"]) document.addEventListener(event, activatePolling, { capture: true, signal: docSignal });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopLiveSync();
    else if (state.token && !state.destroyed) { startLiveSync(); void runPoll(); }
  }, { signal: docSignal });
  const observer = new ResizeObserver(updateWidth);
  observer.observe(elements.app);
  updateWidth();
  void calibrateSurfaceStyle();

  const teardownAll = () => {
    if (state.destroyed) return;
    state.destroyed = true;
    docListeners.abort();
    if (elements.boardDelete?.open) elements.boardDelete.close();
    stopLocaleRefresh();
    drawer.dispose();
    resetSharedTransition();
    disposeSettings();
    cancelBootstrap();
    stopLiveSync();
    closeMember();
    taskBoardView.dispose();
    topology.dispose();
    disposeSplitter();
    invalidateAvatarRequest();
    observer.disconnect();
  };

  app.onhostcontextchanged = (context) => updateHostContext(app.getHostContext() ?? context);
  app.ontoolresult = handleToolResult;
  app.onteardown = async () => {
    teardownAll();
    return {};
  };
  const started = performance.now();
  try {
    await app.connect(new HostPostMessageTransport(window.parent, window.parent));
    updateHostContext(app.getHostContext());
    if (!state.token && !state.destroyed) bootTimer = window.setTimeout(() => void recoverBoard(), Math.max(0, BOOTSTRAP_FALLBACK_MS - (performance.now() - started)));
  } catch {
    showNeedsSelection("chrome.sync.hostUnavailable");
  }
}

void boot();
