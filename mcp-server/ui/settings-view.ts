import type { ApprovalState } from "./view-context.js";
import { localizeText, t, type I18nKey } from "./i18n/index.js";
import { type ViewContext, type SettingsTab, type ConnectionScope, type ConnectionTab, store, CREW_COMPACT_KEY, reportBoardOperationError } from "./view-context.js";
import { bindSettingsCopy, createModelSettingsPanel, refreshSettingsCopy, settingsDescriptorText, type SettingsCopy } from "./model-settings.js";
import { createWebSettingsPanel } from "./web-settings.js";
import { readConnectionDiagnosticError } from "./connection-diagnostic.js";
import { createAvatarSettingsPanel, type AvatarPackAction } from "./avatar-settings.js";
import { createAppearanceView } from "./appearance-view.js";
import { createRuntimePolicyView } from "./runtime-policy-view.js";
import { resolveCrewCompact } from "./attention.js";
import { type ApprovalMode, readApprovalSettings, payloadOf, readRecord, readNumber, readString } from "./snapshot-reader.js";
import { actionButton, copyText, el, setText } from "./view-utils.js";
import { animateSection } from "./shared-transition.js";
import { glideChoice } from "./interaction-motion.js";

interface ConnectionPanel {
  update(scope: ConnectionScope, active: boolean, contextKey: string): void;
  isDirty(): boolean;
  isBusy(): boolean;
  dispose(): void;
}

export function createSettingsView(ctx: ViewContext, actions: {
  restartAvatarRequest(): void;
  setBoardMenu(open: boolean): void;
  setWorkspaceMenu(open: boolean): void;
  setSurface(surface: "main" | "settings"): void;
  renderTopology(): void;
  recoverBoard(token?: string): Promise<void>;
  recoverStaleBoard(): void;
  runPoll(): Promise<void>;
  cleanupFinishedBoards(): Promise<void>;
}) {
  const { state, elements, callServerTool, showToast } = ctx;
  const { restartAvatarRequest, setBoardMenu, setWorkspaceMenu, setSurface, renderTopology, recoverBoard, recoverStaleBoard, runPoll, cleanupFinishedBoards } = actions;

  let pendingConnectionNav: { navigate: () => void; returnFocus: HTMLElement | null } | undefined;
  const connectionStateChanged = () => queueMicrotask(updateConnectionLocks);
  let disposed = false;
  let modelSettings: ConnectionPanel | undefined;
  let webSettings: ConnectionPanel | undefined;
  let avatarSettings: ReturnType<typeof createAvatarSettingsPanel> | undefined;
  let runtimePolicy: ReturnType<typeof createRuntimePolicyView> | undefined;

  const { refreshAppearanceLocale, setHostContext, applySurfaceStyle, syncThemeSettingsUi, calibrateSurfaceStyle, disposeAppearance } = createAppearanceView(ctx);

  function mountAvatarSettings() {
    if (avatarSettings) return avatarSettings;
    avatarSettings = createAvatarSettingsPanel({
      container: elements.avatarSettings,
      call: callConnectionSetting,
      callPack: callAvatarPackAction,
      onChanged: restartAvatarRequest,
    });
    // The first-frame appearance scan predates this dialog's lazy mount.
    const dialog = elements.avatarSettings.querySelector<HTMLDialogElement>("#avatar-pack-delete-confirm");
    if (dialog) {
      dialog.classList.add("lg-glass", "lg-glass-regular", "lg-refract");
      state.liquidGlass?.attachRefraction(dialog);
    }
    return avatarSettings;
  }

  function mountRuntimePolicy() {
    // Initialization only resets the hidden form. Surface calibration is owned
    // by appearanceView and remains available before settings are opened.
    return runtimePolicy ??= createRuntimePolicyView(ctx, { applySurfaceStyle, runPoll });
  }

  function mountSettingsPanels(): void {
    if (disposed || state.destroyed) return;
    modelSettings ??= createModelSettingsPanel(elements.modelSettings, callConnectionSetting, connectionStateChanged);
    webSettings ??= createWebSettingsPanel(elements.webSettings, callConnectionSetting, connectionStateChanged);
    mountAvatarSettings();
    mountRuntimePolicy();
  }

  async function loadRuntimePolicy(): Promise<void> {
    if (!disposed && !state.destroyed) await mountRuntimePolicy().loadRuntimePolicy();
  }
  function invalidateRuntimePolicy(): void { runtimePolicy?.invalidateRuntimePolicy(); }
  function promoteConfirmedWorkspaceDraft(root?: string): void { runtimePolicy?.promoteConfirmedWorkspaceDraft(root); }
  function refreshRuntimePolicyPreview(): void { runtimePolicy?.refreshRuntimePolicyPreview(); }
  // One shared lens per tab track; attach only measures geometry, so hidden panels stay cheap.
  const settingsTabsTrack = elements.tabs[0]?.parentElement ?? null;
  const connectionTabsTrack = elements.connectionTabs[0]?.parentElement ?? null;
  state.liquidGlass?.attachSegmentedPill(settingsTabsTrack);
  state.liquidGlass?.attachSegmentedPill(connectionTabsTrack);

  async function callConnectionSetting(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const token = state.token;
    if (state.destroyed || !token) throw new Error(t("settings.error.boardNotOpen"));
    const result = await callServerTool(name, { ...args, view_token: token }, signal ? { signal } : undefined);
    if (state.destroyed || token !== state.token) throw new Error(t("settings.error.boardChanged"));
    if (result.isError === true && (name === "team_ui_models_fetch" || name === "team_ui_models_test" || name === "team_ui_web_config_test")) {
      const diagnostic = readConnectionDiagnosticError(payloadOf(result));
      if (diagnostic) throw diagnostic;
    }
    const payload = payloadOf(result);
    if (result.isError === true || !payload) throw new Error(t("settings.error.operationIncomplete"));
    return payload;
  }

  // Staging operations must keep the token that began the import, including cleanup
  // after a board/scope change. This helper is only used for the avatar pack actions.
  async function callAvatarPackAction(action: AvatarPackAction, viewToken: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const cleanup = action === 'import_abort';
    if (!cleanup && (state.destroyed || viewToken !== state.token || state.selectingBoardVersion !== undefined)) throw new Error(t("settings.avatar.changed"));
    const timeout = action === 'import_commit' ? 30_000 : 15_000;
    const name = action === 'delete' ? 'team_ui_avatar_pack_delete' : `team_ui_avatar_${action}`;
    const result = await callServerTool(name, { ...args, view_token: viewToken }, { timeout });
    const payload = payloadOf(result);
    if (result.isError === true || !payload) {
      const code = readRecord(payload?.error)?.code;
      throw Object.assign(new Error(t("settings.avatar.packIncomplete")), { code: code === 'TEAM_CONFLICT' ? code : undefined });
    }
    return payload;
  }

  function connectionShown(): boolean {
    return !disposed && !state.destroyed && state.surface === "settings" && state.settingsTab === "models";
  }

  function currentConnectionPanel(): ConnectionPanel | undefined {
    return state.connectionTab === "model" ? modelSettings : webSettings;
  }

  function currentConnectionTab(): HTMLButtonElement | undefined {
    return elements.connectionTabs.find((button) => button.dataset.connectionTab === state.connectionTab);
  }

  function connectionLocked(): boolean {
    return connectionShown() && (state.selectingBoardVersion !== undefined || currentConnectionPanel()?.isBusy() === true);
  }

  function updateConnectionLocks(): void {
    if (disposed) return;
    const locked = connectionLocked();
    elements.connectionScope.disabled = !connectionShown() || !state.token || locked;
    for (const button of elements.connectionTabs) button.disabled = locked;
    for (const button of [elements.boardTrigger, elements.workspaceTrigger, elements.settings, elements.settingsBack, ...elements.tabs]) {
      if (locked) button.setAttribute("aria-disabled", "true");
      else button.removeAttribute("aria-disabled");
    }
    if (locked && !elements.boardMenu.hidden) setBoardMenu(false);
    if (locked && !elements.workspaceMenu.hidden) setWorkspaceMenu(false);
  }

  // Sidecar tokens can repeat after switching away and reopening the same board.
  let actionGeneration = 0;

  function settingsActionGuard(token: string): () => boolean {
    const generation = actionGeneration;
    return () => !state.destroyed && state.token === token && actionGeneration === generation;
  }

  function updateSettingsPanels(): void {
    if (disposed) return;
    if (state.surface === "settings") mountSettingsPanels();
    // Installing a board confirms its identity even while orchestration is hidden.
    promoteConfirmedWorkspaceDraft();
    if (!state.token && !state.destroyed) {
      actionGeneration++;
      elements.doctorRunBtn.disabled = false;
      elements.worktreeGcBtn.disabled = false;
      setDoctorSummary(() => t("settings.doctor.initialSummary"));
      elements.doctorList.replaceChildren();
      setText(elements.boardMaintenanceNote, "");
      state.sidecarEnableArmed = state.sidecarEnabling = false;
      elements.sidecarEnableStatus.hidden = true;
      setText(elements.sidecarEnableStatus, "");
    }
    const shown = connectionShown();
    const switchingBoard = state.selectingBoardVersion !== undefined;
    const active = shown && Boolean(state.token) && !switchingBoard;
    const modelActive = active && state.connectionTab === "model";
    const webActive = active && state.connectionTab === "web";
    const focused = document.activeElement;
    const hadPanelFocus = elements.modelSettings.contains(focused) || elements.webSettings.contains(focused);
    elements.connectionNote.hidden = !shown || active;
    localizeText(elements.connectionNote, switchingBoard ? "settings.connection.switching" : "settings.connection.openBoard");
    elements.modelSettings.hidden = !modelActive;
    elements.webSettings.hidden = !webActive;
    for (const button of elements.connectionTabs) {
      const selected = button.dataset.connectionTab === state.connectionTab;
      button.setAttribute("aria-selected", String(selected));
      button.tabIndex = selected ? 0 : -1;
    }
    const contextKey = state.token ?? "";
    modelSettings?.update(state.connectionScope, modelActive, contextKey);
    webSettings?.update(state.connectionScope, webActive, contextKey);
    updateConnectionLocks();
    if (shown && hadPanelFocus && (focused !== document.activeElement || (focused instanceof HTMLElement && focused.closest("[hidden]")))) {
      const tab = currentConnectionTab();
      (tab && !tab.disabled ? tab : elements.settingsBack).focus({ preventScroll: true });
    }
    updateAvatarSettings();
  }

  function acceptConnectionNavigation(navigate: () => void, returnFocus = document.activeElement as HTMLElement | null): void {
    if (connectionLocked() || pendingConnectionNav) return;
    if (!connectionShown() || !currentConnectionPanel()?.isDirty()) { navigate(); return; }
    pendingConnectionNav = { navigate, returnFocus };
    elements.connectionDiscard.showModal();
    elements.connectionStay.focus();
  }

  function finishConnectionNavigation(discard: boolean): void {
    const pending = pendingConnectionNav;
    pendingConnectionNav = undefined;
    if (!elements.connectionDiscard.open) return;
    elements.connectionDiscard.close();
    if (!pending) return;
    if (discard) pending.navigate();
    else if (pending.returnFocus?.isConnected) pending.returnFocus.focus({ preventScroll: true });
  }

  function changeConnectionTab(tab: ConnectionTab): void {
    if (tab === state.connectionTab) return;
    acceptConnectionNavigation(() => {
      const previousIndex = elements.connectionTabs.findIndex((button) => button.dataset.connectionTab === state.connectionTab);
      const nextIndex = elements.connectionTabs.findIndex((button) => button.dataset.connectionTab === tab);
      state.connectionTab = tab;
      updateSettingsPanels();
      elements.stage.scrollTop = 0;
      if (connectionTabsTrack) state.liquidGlass?.syncPill(connectionTabsTrack);
      animateSection(tab === "model" ? elements.modelSettings : elements.webSettings, previousIndex >= 0 && nextIndex < previousIndex);
      currentConnectionTab()?.focus({ preventScroll: true });
    }, currentConnectionTab() ?? null);
  }

  function updateAvatarSettings(): void {
    if (disposed) return;
    const active = !state.destroyed && state.surface === "settings" && state.settingsTab === "appearance";
    // Snapshot callbacks also run on the main surface; they should not mount a panel.
    const panel = active ? mountAvatarSettings() : avatarSettings;
    panel?.setContext({
      active,
      switching: state.selectingBoardVersion !== undefined,
      token: state.token,
      members: state.snapshot?.nodes,
    });
  }

  const approvalLabels: Record<ApprovalMode, I18nKey> = { "follow-host": "settings.followHost", strict: "settings.approval.strict", auto: "settings.language.auto" };
  const approvalModes: readonly ApprovalMode[] = ["follow-host", "strict", "auto"];
  let pendingAutoApproval: { token: string; approval: ApprovalState; scope: ApprovalState["scope"] } | null = null;
  let approvalRequestVersion = 0;
  const approvalRefreshAfterSave = new WeakSet<ApprovalState>();

  // The policy DTO (mode/source/env_mode/workspace_mode/global_mode plus the
  // states and constraint) is read straight from team_ui_approval_get/save.
  // Keeping this map beside the existing snapshot reader avoids changing the
  // settings stored by older views; malformed partial details fail closed.
  type ApprovalSettingState = "missing" | "valid" | "invalid" | "read_error";
  interface ApprovalDetailView {
    env_mode: ApprovalMode | null;
    workspace_mode: ApprovalMode | null;
    global_mode: ApprovalMode | null;
    env_state: ApprovalSettingState;
    workspace_state: ApprovalSettingState;
    global_state: ApprovalSettingState;
    constraint: "global_strict_floor" | "config_error" | null;
  }
  const approvalDetails = new WeakMap<NonNullable<ApprovalState["settings"]>, ApprovalDetailView>();
  function readApprovalModeValue(value: unknown): ApprovalMode | null | undefined {
    if (value === null) return null;
    return value === "follow-host" || value === "strict" || value === "auto" ? value : undefined;
  }
  function readApprovalStateValue(value: unknown): ApprovalSettingState | null {
    return value === "missing" || value === "valid" || value === "invalid" || value === "read_error" ? value : null;
  }
  function readApprovalView(value: unknown): { settings: NonNullable<ApprovalState["settings"]>; detail: ApprovalDetailView | null } | null {
    const record = readRecord(value);
    if (!record) return null;
    const mode = readApprovalModeValue(record.mode);
    if (mode === null || mode === undefined) return null;
    const settings = readApprovalSettings(record);
    if (!settings) return null;
    // workspace_mode/global_mode exist in the legacy DTO too; only the newly
    // added fields distinguish the policy DTO that carries states/constraint.
    const hasNewFields = ["env_mode", "env_state", "workspace_state", "global_state", "constraint"]
      .some((key) => Object.hasOwn(record, key));
    if (!hasNewFields) return { settings, detail: null };
    const envMode = readApprovalModeValue(record.env_mode);
    const workspaceMode = readApprovalModeValue(record.workspace_mode);
    const globalMode = readApprovalModeValue(record.global_mode);
    const envState = readApprovalStateValue(record.env_state);
    const workspaceState = readApprovalStateValue(record.workspace_state);
    const globalState = readApprovalStateValue(record.global_state);
    const constraint = record.constraint === "global_strict_floor" || record.constraint === "config_error"
      ? record.constraint : record.constraint === null || record.constraint === undefined ? null : undefined;
    if (envMode === undefined || workspaceMode === undefined || globalMode === undefined
      || envState === null || workspaceState === null || globalState === null || constraint === undefined) return null;
    return {
      settings,
      detail: {
        env_mode: envMode, workspace_mode: workspaceMode, global_mode: globalMode,
        env_state: envState, workspace_state: workspaceState, global_state: globalState, constraint,
      },
    };
  }
  function approvalStateLabel(scope: "workspace" | "global", state: ApprovalSettingState, mode: ApprovalMode | null): string {
    const name = scope === "workspace" ? t("settings.scope.workspaceConfig") : t("settings.scope.globalConfig");
    if (state === "valid") return t("settings.approval.scopeValid", { scope: name, mode: mode === null ? t("settings.approval.valid") : t(approvalLabels[mode]) });
    if (state === "invalid") return t("settings.approval.scopeInvalid", { scope: name });
    if (state === "read_error") return t("settings.approval.scopeReadError", { scope: name });
    return t("settings.approval.scopeUnset", { scope: name });
  }
  function approvalDetailLines(detail: ApprovalDetailView): string[] {
    const lines: string[] = [];
    if (detail.constraint === "global_strict_floor") {
      lines.push(t("settings.approval.floorConstraint"));
    } else if (detail.constraint === "config_error") {
      lines.push(t("settings.approval.failedClosed"));
    }
    if (detail.env_state === "valid") {
      lines.push(t(detail.constraint === "config_error" ? "settings.approval.envInactive" : "settings.approval.envActive", { mode: detail.env_mode ?? "?" }));
    } else if (detail.env_state === "invalid") {
      lines.push(t("settings.approval.envInvalid"));
    } else if (detail.env_state === "read_error") {
      lines.push(t("settings.approval.envReadError"));
    } else {
      lines.push(t("settings.approval.envUnset"));
    }
    if (detail.global_state === "valid" && detail.global_mode === "strict") {
      lines.push(t("settings.approval.floorActive"));
    } else if (detail.global_state === "missing") {
      lines.push(t("settings.approval.floorUnset"));
    } else if (detail.global_state === "valid") {
      lines.push(t("settings.approval.floorOther", { mode: t(approvalLabels[detail.global_mode ?? "follow-host"]) }));
    } else {
      lines.push(t("settings.approval.floorUnknown"));
    }
    lines.push(approvalStateLabel("global", detail.global_state, detail.global_mode));
    lines.push(approvalStateLabel("workspace", detail.workspace_state, detail.workspace_mode));
    return lines;
  }

  function beginApprovalRequest(token: string, approval: ApprovalState): () => boolean {
    const version = ++approvalRequestVersion;
    const sessionCurrent = settingsActionGuard(token);
    return () => version === approvalRequestVersion && approval === state.approval && sessionCurrent();
  }

  function autoApprovalArmed(): boolean {
    const pending = pendingAutoApproval;
    return pending !== null && pending.token === state.token && pending.approval === state.approval && pending.scope === state.approval.scope;
  }

  function focusApprovalMode(mode: ApprovalMode): void {
    const controls = elements.approvalBlock.querySelector<HTMLElement>(".mode-switch");
    const button = controls?.children[approvalModes.indexOf(mode)];
    if (button instanceof HTMLElement) button.focus({ preventScroll: true });
  }

  function disarmAutoApproval(): void {
    pendingAutoApproval = null;
    renderApproval();
    focusApprovalMode("auto");
  }

  function settingsRow(): HTMLElement { return el("div", "settings-row"); }

  function renderApproval(): void {
    const { approval, token } = state;
    if (pendingAutoApproval !== null && !autoApprovalArmed()) pendingAutoApproval = null;
    const autoArmed = pendingAutoApproval !== null;
    const { settings, status, scope, saving, message } = approval;
    const confirmed = status === "ready" && !saving;
    const block = elements.approvalBlock;
    block.hidden = !token || !settings;
    elements.sidecarNote.hidden = !settings;
    const sidecarId = settings?.sidecarId;
    elements.sidecarEnable.hidden = sidecarId === undefined || settings?.sidecarEnabled === true;
    elements.sidecarEnableBtn.textContent = state.sidecarEnableArmed ? t("settings.sidecar.confirmEnable") : t("settings.sidecar.enable");
    elements.sidecarEnableBtn.disabled = state.sidecarEnabling || !token || sidecarId === undefined;
    elements.sidecarCopyBtn.disabled = !token || sidecarId === undefined;
    setText(elements.sidecarNote, sidecarId === undefined
      ? t("settings.sidecar.notDetected")
      : settings?.sidecarEnabled
        ? t("settings.sidecar.enabled")
        : t("settings.sidecar.disabled"));
    setText(elements.approvalNote, message ? t(message) : (!token ? t("settings.approval.selectBoard")
      : status === "loading" || !settings ? t("settings.approval.loading") : t("settings.approval.choose")));
    elements.approvalNote.querySelector("button")?.remove();
    if (autoArmed) setText(elements.approvalNote, t("settings.approval.autoWarning"));
    if (status === "error") elements.approvalNote.append(" ", actionButton(t("common.retry"), () => void loadApproval()));
    if (!settings || block.hidden) return;
    const current = settingsRow();
    const source = ({ env: t("settings.approval.sourceEnv"), workspace: t("settings.scope.workspace"), global: t("settings.scope.global"), default: t("settings.approval.sourceDefault") } as Record<string, string>)[settings.source] ?? t("settings.approval.sourceUnknown");
    const detail = approvalDetails.get(settings);
    const constraintSuffix = detail?.constraint === "global_strict_floor" ? " · " + t("settings.approval.constraintFloor")
      : detail?.constraint === "config_error" ? " · " + t("settings.approval.constraintError") : "";
    current.textContent = t(confirmed ? "settings.approval.current" : "settings.approval.lastRead", { mode: t(approvalLabels[settings.mode]), source }) + constraintSuffix;
    if (detail) {
      for (const line of approvalDetailLines(detail)) {
        const lineEl = el("div", "empty-note mode-detail");
        lineEl.textContent = line;
        current.append(lineEl);
      }
    }
    const scopes = settingsRow();
    for (const option of ["workspace", "global"] as const) {
      const button = actionButton(option === "workspace" ? t("settings.scope.workspace") : t("settings.scope.global"), () => {
        if (approval.scope === option) return;
        pendingAutoApproval = null;
        const previous = scopes.querySelector('[aria-pressed="true"]')?.getBoundingClientRect();
        approval.scope = option;
        renderApproval();
        const next = block.querySelector<HTMLElement>(".approval-scope");
        next?.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus({ preventScroll: true });
        if (next) glideChoice(next, previous);
      }, "mode-btn");
      button.setAttribute("aria-pressed", String(scope === option));
      button.disabled = saving;
      scopes.append(button);
    }
    scopes.classList.add("approval-scope");
    const controls = el("div", "mode-switch");
    const setting = confirmed ? (scope === "workspace" ? settings.workspaceMode : settings.globalMode) : null;
    const help: Record<ApprovalMode, string> = {
      "follow-host": t("settings.approval.followHostHelp"),
      strict: t("settings.approval.strictHelp"),
      auto: t("settings.approval.autoHelp"),
    };
    for (const mode of approvalModes) {
      const label = mode === "auto" && autoArmed ? t("settings.approval.confirmAuto") : t(approvalLabels[mode]);
      const button = actionButton(label, () => void saveApproval(mode), "mode-btn");
      button.disabled = saving;
      button.title = help[mode];
      button.setAttribute("aria-pressed", String(mode === setting));
      controls.append(button);
    }
    const hint = el("p", "mode-hint");
    hint.textContent = !confirmed ? t("settings.approval.scopeUnconfirmed") : setting ? help[setting] : t("settings.approval.inherited");
    block.replaceChildren(current, scopes, controls, hint);
    if (autoArmed) {
      const confirm = settingsRow();
      confirm.classList.add("approval-confirm");
      confirm.append(actionButton(t("common.cancel"), disarmAutoApproval, "mode-btn"));
      block.append(confirm);
    }
  }

  function refreshSharedApproval(): void {
    const { token, approval } = state;
    if (state.destroyed || !token) return;
    if (approval.saving) {
      approvalRefreshAfterSave.add(approval);
    } else if (state.surface === "settings" && state.settingsTab === "orchestration") {
      // A read already in flight may have snapped the settings before the write.
      void loadApproval(true);
    } else {
      // No background read is needed; opening the panel will read again.
      ++approvalRequestVersion;
      pendingAutoApproval = null;
      approval.status = "unknown";
      approval.message = "settings.approval.unconfirmed";
    }
  }

  async function loadApproval(replacePending = false): Promise<void> {
    const { token, approval } = state;
    if (state.destroyed || !token || approval.saving || (!replacePending && approval.status === "loading")) return;
    const current = beginApprovalRequest(token, approval);
    pendingAutoApproval = null;
    approval.status = "loading";
    approval.message = null;
    renderApproval();
    refreshRuntimePolicyPreview();
    try {
      const result = await callServerTool("team_ui_approval_get", { view_token: token });
      if (!current()) return;
      const view = !result.isError ? readApprovalView(payloadOf(result)) : null;
      if (!view) throw new Error("unavailable");
      approval.settings = view.settings;
      if (view.detail) approvalDetails.set(view.settings, view.detail);
      approval.status = "ready";
    } catch {
      if (!current()) return;
      approval.message = "settings.approval.readFailed";
      approval.status = "error";
    }
    renderApproval();
    refreshRuntimePolicyPreview();
  }

  async function saveApproval(mode: ApprovalMode): Promise<void> {
    const { token, approval, workspaceRoot } = state;
    if (!token || approval.saving) return;
    const scope = approval.scope;
    const autoArmed = mode === "auto" && autoApprovalArmed();
    if (mode === "auto" && !autoArmed) {
      pendingAutoApproval = { token, approval, scope: approval.scope };
      renderApproval();
      focusApprovalMode("auto");
      return;
    }
    pendingAutoApproval = null;
    // Supersede a pending refresh only when a confirmed save actually starts.
    const current = beginApprovalRequest(token, approval);
    const previous = elements.approvalBlock.querySelector('.mode-switch [aria-pressed="true"]')?.getBoundingClientRect();
    approval.saving = true;
    approval.message = "settings.approval.saving";
    renderApproval();
    refreshRuntimePolicyPreview();
    let saved = false;
    try {
      const result = await callServerTool("team_ui_approval_save", { view_token: token, scope, mode });
      const view = !result.isError ? readApprovalView(payloadOf(result)) : null;
      if (!view) throw new Error("unavailable");
      saved = true;
      if (!current()) return;
      approval.settings = view.settings;
      if (view.detail) approvalDetails.set(view.settings, view.detail);
      approval.status = "ready";
      approval.message = "settings.approval.saved";
    } catch {
      if (!current()) return;
      // The superseded read cannot finish the loading state on this path.
      if (approval.status === "loading") approval.status = "error";
      approval.message = "settings.approval.saveFailed";
    } finally {
      approval.saving = false;
      if (!current()) {
        // The reply belongs to the old view. Either board may still be missing its root.
        const currentRoot = state.workspaceRoot;
        const knownDifferentWorkspace = workspaceRoot !== "" && currentRoot !== "" && workspaceRoot !== currentRoot;
        if (saved && (scope === "global" || !knownDifferentWorkspace)) {
          refreshSharedApproval();
        }
      } else if (approvalRefreshAfterSave.delete(approval)) {
        refreshSharedApproval();
      } else {
        renderApproval();
        refreshRuntimePolicyPreview();
        const track = elements.approvalBlock.querySelector<HTMLElement>(".mode-switch");
        if (track && !elements.approvalBlock.hidden) glideChoice(track, previous);
      }
    }
  }

  function showSettings(tab: SettingsTab): void {
    if (disposed || state.destroyed) return;
    mountSettingsPanels();
    pendingAutoApproval = null;
    elements.stage.scrollTop = 0;
    state.settingsTab = tab;
    for (const button of elements.tabs) {
      const selected = button.dataset.tab === tab;
      button.setAttribute("aria-selected", String(selected));
      button.tabIndex = selected ? 0 : -1;
      const panel = document.getElementById(button.getAttribute("aria-controls") ?? "");
      if (panel) panel.hidden = !selected;
    }
    updateSettingsPanels();
    if (tab === "appearance") {
      syncThemeSettingsUi();
    } else if (tab === "orchestration") {
      renderApproval();
      void loadApproval();
      if (!runtimePolicy?.hasPolicyDraft()) void loadRuntimePolicy();
    }
    window.requestAnimationFrame(() => state.liquidGlass?.syncAllPills());
  }

  function hasUnsavedSettingsDraft(): boolean {
    if (disposed || state.surface !== "settings") return false;
    if (runtimePolicy?.hasPolicyDraft() || state.approval.saving || pendingConnectionNav) return true;
    if ([modelSettings, webSettings, avatarSettings].some(panel => panel && (panel.isDirty() || panel.isBusy()))) return true;
    const active = document.activeElement;
    if (active instanceof HTMLElement && elements.viewSettings.contains(active)) {
      const tag = active.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
    }
    return false;
  }

  function setDoctorSummary(copy: SettingsCopy): void {
    // Dynamic reports and errors replace the template fallback.
    elements.doctorSummary.removeAttribute("data-i18n");
    bindSettingsCopy(elements.doctorSummary, "textContent", copy);
  }

  function doctorErrorCopy(payload: Record<string, unknown> | null, fallback: I18nKey): string {
    const error = readRecord(payload?.error);
    const details = readRecord(error?.details) ?? readRecord(payload?.details);
    const message = readString(error?.message) || readString(payload?.message) || t(fallback);
    return settingsDescriptorText(details?.message_i18n,
      settingsDescriptorText(error?.message_i18n ?? payload?.message_i18n, message));
  }

  function renderDoctorReport(payload: Record<string, unknown>): void {
    const checks = Array.isArray(payload.checks) ? payload.checks : [];
    const overall = readString(payload.overall) || "ok";
    const duration = Math.round(readNumber(payload.duration_ms, 0));
    const label = (status: string) => status === "ok" ? t("settings.doctor.ok")
      : status === "warn" ? t("settings.doctor.warn") : status === "error" ? t("settings.doctor.error") : status;
    setDoctorSummary(() => t("settings.doctor.summary", { status: label(overall), duration,
      channel: payload.runtime_connected === true ? t("settings.doctor.connected") : t("settings.doctor.disconnected") }));
    const frag = document.createDocumentFragment();
    for (const raw of checks) {
      const item = readRecord(raw);
      if (!item) continue;
      const card = el("div", "doctor-item");
      const head = el("div", "doctor-item-head");
      const title = el("span", "doctor-item-title");
      bindSettingsCopy(title, "textContent", () => settingsDescriptorText(item.title_i18n, readString(item.title) || readString(item.id)));
      const status = readString(item.status) || "ok";
      const badge = el("span", "doctor-badge");
      badge.dataset.status = status;
      bindSettingsCopy(badge, "textContent", () => label(status));
      head.append(title, badge);
      const summary = el("p", "doctor-item-summary");
      bindSettingsCopy(summary, "textContent", () => {
        const parts = Array.isArray(item.summary_i18n_parts)
          ? item.summary_i18n_parts.map(part => settingsDescriptorText(part, "")) : [];
        return parts.length && parts.every(Boolean) ? parts.join(" · ")
          : settingsDescriptorText(item.summary_i18n, readString(item.summary));
      });
      card.append(head, summary);
      const detailCopy = () => settingsDescriptorText(item.details_i18n, readString(item.details));
      if (detailCopy()) {
        const detail = el("p", "doctor-item-summary");
        bindSettingsCopy(detail, "textContent", detailCopy);
        card.append(detail);
      }
      const fix = readRecord(item.fix_action);
      const fixId = readString(fix?.id);
      const fixLabel = () => settingsDescriptorText(fix?.label_i18n,
        settingsDescriptorText(item.fix_action_i18n, readString(fix?.label)));
      if (fixId && fixLabel()) {
        const row = el("div", "settings-row");
        const button = actionButton(fixLabel(), () => void runDoctorFix(fixId), "btn btn-ghost");
        bindSettingsCopy(button, "textContent", fixLabel);
        row.append(button);
        card.append(row);
      }
      frag.append(card);
    }
    elements.doctorList.replaceChildren(frag);
  }

  async function runDoctor(): Promise<void> {
    const token = state.token;
    if (!token || state.destroyed) return;
    const isCurrent = settingsActionGuard(token);
    elements.doctorRunBtn.disabled = true;
    setDoctorSummary(() => t("settings.doctor.running"));
    try {
      const result = await callServerTool("team_ui_doctor", { view_token: token });
      if (!isCurrent()) return;
      const payload = payloadOf(result);
      if (result.isError || !payload) {
        setDoctorSummary(() => doctorErrorCopy(payload, "settings.doctor.retryLater"));
        showToast(doctorErrorCopy(payload, "settings.doctor.failed"), "error");
        return;
      }
      renderDoctorReport(payload);
    } catch {
      if (!isCurrent()) return;
      setDoctorSummary(() => t("settings.doctor.retryLater"));
      showToast(t("settings.doctor.failed"), "error");
    } finally {
      if (isCurrent()) elements.doctorRunBtn.disabled = false;
    }
  }

  async function runDoctorFix(action: string): Promise<void> {
    const token = state.token;
    if (!token || state.destroyed) return;
    const isCurrent = settingsActionGuard(token);
    elements.doctorRunBtn.disabled = true;
    setDoctorSummary(() => t("settings.doctor.fixing"));
    try {
      const result = await callServerTool("team_ui_doctor_fix", { view_token: token, action });
      if (!isCurrent()) return;
      const payload = payloadOf(result);
      if (result.isError || !payload) {
        const copy = () => doctorErrorCopy(payload, "settings.doctor.fixFailed");
        setDoctorSummary(copy);
        showToast(copy(), "error");
        return;
      }
      const copy = () => settingsDescriptorText(payload.message_i18n, readString(payload.message) || t("settings.doctor.fixed"));
      showToast(copy(), "ok");
      const report = readRecord(payload.report);
      if (report) renderDoctorReport(report);
      else setDoctorSummary(copy);
      void loadApproval();
    } catch {
      if (!isCurrent()) return;
      setDoctorSummary(() => t("settings.doctor.fixFailed"));
      showToast(t("settings.doctor.fixFailed"), "error");
    } finally {
      if (isCurrent()) elements.doctorRunBtn.disabled = false;
    }
  }

  async function runWorktreeGc(): Promise<void> {
    const token = state.token;
    if (!token || state.destroyed) return;
    const isCurrent = settingsActionGuard(token);
    elements.worktreeGcBtn.disabled = true;
    setText(elements.boardMaintenanceNote, t("settings.worktree.cleaning"));
    try {
      const res = await callServerTool("team_ui_worktree_gc", { view_token: token });
      if (!isCurrent()) return;
      const payload = payloadOf(res);
      if (res.isError || !payload) {
        setText(elements.boardMaintenanceNote, t("settings.worktree.cleanupFailed"));
        showToast(t("settings.worktree.cleanupFailed"), "error");
        return;
      }
      const msg = readString(payload.message) || t("settings.worktree.cleanupDone");
      setText(elements.boardMaintenanceNote, msg);
      showToast(msg, "ok");
    } catch {
      if (!isCurrent()) return;
      setText(elements.boardMaintenanceNote, t("settings.worktree.cleanupFailed"));
      showToast(t("settings.worktree.cleanupFailed"), "error");
    } finally {
      if (isCurrent()) elements.worktreeGcBtn.disabled = false;
    }
  }

  async function enableSidecarOneClick(): Promise<void> {
    const token = state.token;
    if (!token || state.destroyed || state.sidecarEnabling || !state.approval.settings?.sidecarId) return;
    const isCurrent = settingsActionGuard(token);
    if (!state.sidecarEnableArmed) {
      state.sidecarEnableArmed = true;
      renderApproval();
      return;
    }
    state.sidecarEnableArmed = false;
    state.sidecarEnabling = true;
    elements.sidecarEnableStatus.hidden = false;
    setText(elements.sidecarEnableStatus, t("settings.sidecar.merging"));
    renderApproval();
    try {
      const result = await callServerTool("team_ui_sidecar_enable", { view_token: token });
      if (!isCurrent()) return;
      const payload = payloadOf(result);
      if (result.isError) {
        const msg = readString(readRecord(payload?.error)?.message) || t("settings.sidecar.writeFormatError");
        setText(elements.sidecarEnableStatus, msg);
        showToast(msg, "error");
      } else {
        setText(elements.sidecarEnableStatus, t("settings.sidecar.enabledStatus"));
        showToast(t("settings.sidecar.enabledToast"), "ok");
        void loadApproval();
      }
    } catch {
      if (!isCurrent()) return;
      setText(elements.sidecarEnableStatus, t("settings.sidecar.writeManual"));
      showToast(t("settings.sidecar.writeFailed"), "error");
    } finally {
      if (isCurrent()) {
        state.sidecarEnabling = false;
        renderApproval();
      }
    }
  }

  async function toggleArchiveCurrentBoard(): Promise<void> {
    const token = state.token;
    if (!token || state.destroyed) return;
    const isCurrent = settingsActionGuard(token);
    const nextArchived = state.snapshot?.archived !== true;
    try {
      const result = await callServerTool("team_ui_board_archive", { view_token: token, archived: nextArchived });
      if (!isCurrent()) return;
      if (result.isError) {
        reportBoardOperationError(ctx, recoverStaleBoard, "settings.maintenance.archiveFailed", result);
      } else {
        const msg = nextArchived ? t("settings.maintenance.archived") : t("settings.maintenance.unarchived");
        setText(elements.boardMaintenanceNote, msg);
        showToast(msg, "ok");
        void recoverBoard(token);
        void runPoll();
      }
    } catch {
      if (!isCurrent()) return;
      reportBoardOperationError(ctx, recoverStaleBoard, "settings.maintenance.archiveFailed");
    }
  }

  function applyCrewCompactOverride(next: boolean | null): void {
    state.crewCompactOverride = next;
    store(CREW_COMPACT_KEY, next === null ? "" : String(next));
    elements.crewCompactMode.value = next === null ? "auto" : String(next);
    elements.crewCompactReset.hidden = next === null;
    state.crewCompact = resolveCrewCompact(elements.app.clientWidth || window.innerWidth, state.crewCompactOverride);
    renderTopology();
  }
  elements.crewCompactMode.addEventListener("change", () => {
    const val = elements.crewCompactMode.value;
    applyCrewCompactOverride(val === "auto" ? null : val === "true");
  });
  elements.crewCompactReset.addEventListener("click", () => {
    applyCrewCompactOverride(null);
    elements.crewCompactMode.focus({ preventScroll: true });
  });
  elements.settings.addEventListener("click", () => acceptConnectionNavigation(() => setSurface(state.surface === "settings" ? "main" : "settings")));
  elements.settingsBack.addEventListener("click", () => acceptConnectionNavigation(() => setSurface("main")));
  elements.connectionStay.addEventListener("click", () => finishConnectionNavigation(false));
  elements.connectionLeave.addEventListener("click", () => finishConnectionNavigation(true));
  elements.connectionDiscard.addEventListener("cancel", (event) => { event.preventDefault(); finishConnectionNavigation(false); });
  elements.connectionScope.addEventListener("change", () => {
    const next: ConnectionScope = elements.connectionScope.value === "global" ? "global" : "workspace";
    elements.connectionScope.value = state.connectionScope;
    if (next === state.connectionScope) return;
    acceptConnectionNavigation(() => {
      state.connectionScope = next;
      elements.connectionScope.value = next;
      updateSettingsPanels();
      elements.stage.scrollTop = 0;
    }, elements.connectionScope);
  });
  for (const [index, button] of elements.connectionTabs.entries()) {
    button.addEventListener("click", () => changeConnectionTab(button.dataset.connectionTab as ConnectionTab));
    button.addEventListener("keydown", (event) => {
      const size = elements.connectionTabs.length;
      const next = event.key === "Home" ? 0 : event.key === "End" ? size - 1
        : event.key === "ArrowLeft" ? (index + size - 1) % size : event.key === "ArrowRight" ? (index + 1) % size : -1;
      if (next < 0) return;
      event.preventDefault();
      changeConnectionTab(elements.connectionTabs[next]!.dataset.connectionTab as ConnectionTab);
    });
  }
  const visitSettingsTab = (button: HTMLButtonElement) => {
    const tab = button.dataset.tab as SettingsTab;
    if (tab === state.settingsTab) return;
    const selected = elements.tabs.find((item) => item.dataset.tab === state.settingsTab);
    const panel = document.getElementById(button.getAttribute("aria-controls") ?? "");
    acceptConnectionNavigation(() => {
      const previousIndex = elements.tabs.findIndex((item) => item.dataset.tab === state.settingsTab);
      showSettings(tab);
      if (settingsTabsTrack) state.liquidGlass?.syncPill(settingsTabsTrack);
      if (panel) animateSection(panel, previousIndex > elements.tabs.indexOf(button));
      button.focus();
    }, selected ?? null);
  };
  for (const [index, button] of elements.tabs.entries()) {
    button.addEventListener("click", () => visitSettingsTab(button));
    button.addEventListener("keydown", (event) => {
      const step = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
      if (!step) return;
      event.preventDefault();
      const next = elements.tabs[(index + step + elements.tabs.length) % elements.tabs.length];
      if (next) visitSettingsTab(next);
    });
  }
  elements.connectionScope.value = state.connectionScope;
  elements.includeArchived.checked = state.includeArchived;

  elements.sidecarEnableBtn.addEventListener("click", () => void enableSidecarOneClick());
  elements.sidecarCopyBtn.addEventListener("click", async () => {
    const sidecarId = state.approval.settings?.sidecarId;
    if (!state.token || state.destroyed || sidecarId === undefined) return;
    const copied = await copyText(JSON.stringify({ sidecars: { [sidecarId]: { enabled: true } } }, null, 2));
    if (copied) showToast(t("settings.sidecar.copied"), "ok");
    else showToast(t("settings.sidecar.copyFailed"), "error");
  });
  elements.boardArchiveBtn.addEventListener("click", () => void toggleArchiveCurrentBoard());
  elements.boardCleanupBtn.addEventListener("click", () => void cleanupFinishedBoards());
  elements.worktreeGcBtn.addEventListener("click", () => void runWorktreeGc());
  elements.includeArchived.addEventListener("change", () => {
    state.includeArchived = elements.includeArchived.checked;
    void recoverBoard(state.token ?? undefined);
  });

  elements.doctorRunBtn.addEventListener("click", () => void runDoctor());
  elements.approvalBlock.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !autoApprovalArmed()) return;
    event.preventDefault();
    disarmAutoApproval();
  });

  function disposeSettings(): void {
    if (disposed) return;
    disposed = true;
    pendingAutoApproval = null;
    invalidateRuntimePolicy();
    disposeAppearance();
    finishConnectionNavigation(false);
    modelSettings?.dispose();
    webSettings?.dispose();
    avatarSettings?.dispose();
  }

  function refreshLocale(): void {
    if (disposed) return;
    refreshAppearanceLocale();
    runtimePolicy?.refreshRuntimePolicyLocale();
    renderApproval();
    refreshSettingsCopy(elements.doctorSummary);
    refreshSettingsCopy(elements.doctorList);
  }

  return {
    refreshLocale, setHostContext, showSettings, updateSettingsPanels, updateAvatarSettings,
    connectionShown, connectionLocked, acceptConnectionNavigation, finishConnectionNavigation, calibrateSurfaceStyle,
    loadApproval, loadRuntimePolicy, invalidateRuntimePolicy, promoteConfirmedWorkspaceDraft, hasUnsavedSettingsDraft, disposeSettings,
  };
}
