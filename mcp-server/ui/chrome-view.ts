import { getLocale, t } from "./i18n/index.js";
import { persistDismissedAttentionKeys, reportBoardOperationError, type ViewContext } from "./view-context.js";
import { canSendHostMessage } from "./host-transport.js";
import { togglePopover } from "./interaction-motion.js";
import { animateSection } from "./shared-transition.js";
import { collectAttentionItems, collectDismissSignatures, type AttentionItem } from "./attention.js";
import { payloadOf, type BoardSummary } from "./snapshot-reader.js";
import { STATE_LABEL } from "./avatar-view.js";
import { actionButton, cacheMetrics, clamp, compactTokens, copyText, effectiveCostUsd, el, formatUsd, PLAN_STATUS_LABEL, setText } from "./view-utils.js";

type SummaryFormat = "handover" | "pr";
const MEMBER_PREVIEW_COUNT = 6;

function matchesBoardIdentity(option: BoardSummary, boardId: string, workspaceRoot: string): boolean {
  const windowsPath = /^(?:[A-Za-z]:[\\/]|\\\\)/u;
  if (windowsPath.test(option.workspace_root) && windowsPath.test(workspaceRoot)) {
    return option.board_id.toLowerCase() === boardId.toLowerCase()
      && option.workspace_root.toLowerCase() === workspaceRoot.toLowerCase();
  }
  return option.board_id === boardId && option.workspace_root === workspaceRoot;
}

export function createChromeView(ctx: ViewContext, actions: {
  openDrawer(mode: "plan"): void;
  closeDrawer(): void;
  focusMember(id: string): void;
  focusTask(id: string): void;
  connectionLocked(): boolean;
  requestBoardSelection(option: BoardSummary): void;
  requestWorkspaceSelection(workspaceRoot: string): void;
  refreshBoardsForAutoFollow(allowSelection?: boolean): Promise<void>;
  recoverBoard(token?: string): Promise<void>;
  recoverStaleBoard(): void;
  runPoll(): Promise<void>;
}) {
  const { state, elements, app, sendHostMessage, callServerTool, showToast } = ctx;
  const { openDrawer, closeDrawer, focusMember, focusTask, connectionLocked, requestBoardSelection, requestWorkspaceSelection, refreshBoardsForAutoFollow, recoverBoard, recoverStaleBoard, runPoll } = actions;

  // A subset of chrome may be mounted without a native delete dialog.
  const deleteDialog = typeof elements.boardDelete?.showModal === "function" ? elements.boardDelete : null;
  const deleteCancel = deleteDialog?.querySelector<HTMLButtonElement>("#board-delete-cancel");
  const deleteConfirm = deleteDialog?.querySelector<HTMLButtonElement>("#board-delete-confirm");

  // Some hosts/tests mount just the original chrome, without the export controls.
  const summaryTrigger = document.getElementById?.("summary-trigger") as HTMLButtonElement | null | undefined;
  const summaryMenu = document.getElementById?.("summary-menu");
  let summaryBinding: string | null = null;
  let summaryGeneration = 0;
  let summaryPending = false;

  function summaryTarget(): string | null {
    return state.token && state.snapshot && state.boardId && !state.destroyed
      ? JSON.stringify([state.token, state.boardId, state.workspaceRoot, state.sessionGeneration]) : null;
  }

  function summaryButton(key: "summary.copyHandover" | "summary.copyPr" | "summary.selectAll" | "summary.close", action: () => void, className: string): HTMLButtonElement {
    const button = actionButton(t(key), action, className);
    button.dataset.i18n = key;
    return button;
  }

  function setSummaryMenu(open: boolean, restoreFocus = false): void {
    if (!summaryTrigger || !summaryMenu) return;
    if (!open) {
      if (summaryMenu.hidden) return;
      summaryBinding = null;
      summaryGeneration++;
      summaryPending = false;
      summaryMenu.hidden = true;
      summaryMenu.removeAttribute("aria-busy");
      summaryMenu.replaceChildren();
      summaryTrigger.setAttribute("aria-expanded", "false");
      if (restoreFocus && !summaryTrigger.hidden) summaryTrigger.focus({ preventScroll: true });
      return;
    }
    const binding = summaryTarget();
    if (!binding) return;
    setBoardMenu(false);
    setWorkspaceMenu(false);
    setStatsPopoverOpen(false);
    summaryBinding = binding;
    const handover = summaryButton("summary.copyHandover", () => void copySummary("handover"), "summary-action");
    const pr = summaryButton("summary.copyPr", () => void copySummary("pr"), "summary-action");
    summaryMenu.replaceChildren(handover, pr);
    summaryMenu.hidden = false;
    summaryTrigger.setAttribute("aria-expanded", "true");
    handover.focus({ preventScroll: true });
  }

  function updateSummaryTrigger(): void {
    if (!summaryTrigger) return;
    const binding = summaryTarget();
    const hidden = !binding || !summaryMenu;
    if (summaryTrigger.hidden !== hidden) summaryTrigger.hidden = hidden;
    if (!binding || binding !== summaryBinding) setSummaryMenu(false);
  }

  async function copySummary(format: SummaryFormat): Promise<void> {
    const viewToken = state.token;
    const binding = summaryBinding;
    const generation = summaryGeneration;
    const isCurrent = () => generation === summaryGeneration && binding === summaryTarget();
    if (!summaryMenu || !viewToken || !binding || summaryPending || !isCurrent()) return;
    summaryPending = true;
    summaryMenu.setAttribute("aria-busy", "true");
    try {
      const result = await callServerTool("team_ui_board_summary", {
        view_token: viewToken, format, locale: getLocale() === "en" ? "en" : "zh-CN",
      });
      if (!isCurrent()) return;
      const payload = payloadOf(result);
      if (result.isError || typeof payload?.markdown !== "string" || !payload.markdown.trim()) {
        showToast(t("summary.failed"), "error");
        return;
      }
      const copied = await copyText(payload.markdown).catch(() => false);
      if (!isCurrent()) return;
      if (copied) {
        setSummaryMenu(false, true);
        showToast(t(payload.truncated === true ? "summary.copiedTruncated" : "summary.copied"), "ok");
      } else {
        const hint = el("p", "summary-manual-hint");
        hint.id = "summary-manual-hint";
        hint.dataset.i18n = "summary.manualHint";
        hint.textContent = t("summary.manualHint");
        const area = el("textarea", "summary-markdown");
        area.readOnly = true;
        area.value = payload.markdown;
        area.dataset.i18nAria = "summary.markdown";
        area.setAttribute("aria-label", t("summary.markdown"));
        area.setAttribute("aria-describedby", hint.id);
        const selectAll = () => { area.focus({ preventScroll: true }); area.select(); };
        const buttons = el("div", "summary-manual-actions");
        buttons.append(
          summaryButton("summary.selectAll", selectAll, "btn"),
          summaryButton("summary.close", () => setSummaryMenu(false, true), "btn"),
        );
        summaryMenu.replaceChildren(hint, area, buttons);
        selectAll();
        showToast(t("summary.manualHint"), "info");
      }
    } catch {
      if (isCurrent()) showToast(t("summary.failed"), "error");
    } finally {
      if (isCurrent()) {
        summaryPending = false;
        summaryMenu.removeAttribute("aria-busy");
      }
    }
  }

  function formatDurationShort(durationMs: number): string {
    if (durationMs <= 0) return "";
    const secs = Math.max(1, Math.round(durationMs / 1000));
    if (secs >= 3600) return `${Math.floor(secs / 3600)}h ${Math.floor((secs % 3600) / 60)}m`;
    if (secs >= 60) return `${Math.floor(secs / 60)}m`;
    return `${secs}s`;
  }

  function setStatsPopoverOpen(open: boolean): void {
    if (state.statsPopoverOpen === open) return;
    state.statsPopoverOpen = open;
    elements.statsTrigger.setAttribute("aria-expanded", String(open));
    if (open) {
      setBoardMenu(false);
      setWorkspaceMenu(false);
      setSummaryMenu(false);
      renderStatsPopover();
    }
    togglePopover(elements.statsPopover, elements.statsTrigger, open);
  }

  let expandedModelsFor: string | null = null;
  const expandedMembersFor = new Set<string>();
  let statsSignature = "";
  function renderStatsPopover(): void {
    const { snapshot, statusKind } = state;
    if (!state.statsPopoverOpen) return;
    const totalTokens = snapshot?.totals?.total_tokens ?? 0;
    const totalCost = effectiveCostUsd(totalTokens, snapshot?.totals?.cost_usd);
    const durationMs = snapshot?.totals?.duration_ms ?? 0;
    const reworkCount = snapshot?.totals?.rework_count ?? 0;
    const byModel = snapshot?.totals?.by_model ?? [];
    const syncText = syncStatus(statusKind);
    const identity = JSON.stringify([state.token, state.boardId]);
    const memberIdentity = state.workspaceRoot ? JSON.stringify([state.workspaceRoot, state.boardId]) : identity;
    const expanded = expandedModelsFor === identity;
    const expandedMembers = expandedMembersFor.has(memberIdentity);
    const nodes = snapshot?.nodes ?? [];
    const input = nodes.reduce((sum, node) => sum + (node.usage?.input_tokens ?? 0), 0);
    const memberSignature = nodes.map(({ id, label, kind, state, model_alias, model_name, usage, cost_usd, cost_partial }) => [
      id, label, kind, state, model_alias, model_name, cost_usd, cost_partial,
      usage?.input_tokens, usage?.output_tokens, usage?.cache_read_tokens, usage?.cache_write_tokens,
    ]);
    const signature = JSON.stringify([getLocale(), identity, memberIdentity, expanded, expandedMembers, syncText, snapshot?.totals, memberSignature]);
    if (signature === statsSignature) return;
    const active = document.activeElement;
    const focused = active instanceof HTMLElement && elements.statsPopover.contains(active) ? active : null;
    const focusClasses = focused?.className.split(/\s+/u) ?? [];
    const focusedMemberId = focusClasses.includes("stats-member-row") ? focused?.dataset.memberId : undefined;
    const scroll = elements.statsPopover.scrollTop;

    const frag = document.createDocumentFragment();
    const head = el("div", "stats-popover-head");
    const title = el("span", "stats-popover-title");
    title.textContent = t("chrome.stats.title");
    const syncEl = el("span", "stats-popover-sync");
    syncEl.textContent = syncText;
    head.append(title);
    if (syncText) head.append(syncEl);
    frag.append(head);

    const grid = el("div", "stats-popover-grid");
    const addMetric = (label: string, val: string) => {
      const box = el("div", "stats-popover-metric");
      const l = el("span", "stats-popover-label");
      l.textContent = label;
      const v = el("span", "stats-popover-value");
      v.textContent = val;
      box.append(l, v);
      grid.append(box);
    };
    addMetric(t("chrome.stats.totalTokens"), totalTokens > 0 ? compactTokens(totalTokens) : "0");
    addMetric(t("chrome.stats.totalDuration"), durationMs > 0 ? formatDurationShort(durationMs) : "—");
    addMetric(snapshot?.totals?.cost_partial ? t("chrome.stats.partialCost") : t("chrome.stats.estimatedCost"), totalCost !== null ? formatUsd(totalCost) : "—");
    addMetric(t("chrome.stats.rework"), t("chrome.stats.reworkTimes", { count: reworkCount }));
    const cache = cacheMetrics(
      snapshot?.totals?.cache_read_tokens,
      input,
      snapshot?.totals?.cache_hit_rate,
    );
    if (cache) {
      addMetric(t("chrome.stats.cacheHitRate"), cache.hitRate);
      addMetric(t("chrome.stats.cacheRead"), cache.read + " tok");
    }
    const cacheWrite = snapshot?.totals?.cache_write_tokens ?? 0;
    if (cacheWrite > 0) addMetric(t("chrome.stats.cacheWrite"), compactTokens(cacheWrite) + " tok");
    frag.append(grid);

    let toggle: HTMLButtonElement | undefined;
    if (byModel.length > 0) {
      const basis = snapshot?.totals?.share_basis ?? (totalCost === null ? "tokens" : "cost");
      const basisLabel = basis === "cost" ? t("chrome.stats.costShare") : t("chrome.stats.tokenShare");
      toggle = actionButton(t("chrome.stats.modelSummary", { basis: basisLabel, count: byModel.length }), () => {
        expandedModelsFor = expanded ? null : identity;
        renderStatsPopover();
      }, "stats-model-toggle");
      toggle.setAttribute("aria-expanded", String(expanded));
      toggle.setAttribute("aria-controls", "stats-model-list");
      const prompt = el("span", "");
      prompt.textContent = expanded ? t("chrome.stats.collapseModels") : byModel.length > 6 ? t("chrome.stats.showAllModels") : t("chrome.stats.showFullNames");
      toggle.append(prompt);
      const models = el("div", "stats-popover-models");
      models.id = "stats-model-list";
      models.dataset.expanded = String(expanded);
      for (const share of expanded ? byModel : byModel.slice(0, 6)) {
        const row = el("div", "stats-model-row");
        const alias = el("span", "stats-model-alias");
        alias.textContent = share.alias;
        if (expanded && share.cost_partial) alias.textContent += " · " + t("chrome.stats.incompleteModelCost");
        const costLabel = share.cost_usd === undefined
          ? t("chrome.stats.unknownCost")
          : (share.cost_partial ? t("chrome.stats.partialCost") + " " : "") + formatUsd(share.cost_usd);
        alias.title = `${share.alias}: ${compactTokens(share.total_tokens)} tok · ${costLabel}`;
        const bar = el("span", "stats-model-bar");
        const fill = el("span", "stats-model-fill");
        fill.style.width = `${clamp(share.share_pct, 0, 100)}%`;
        bar.append(fill);
        const pct = el("span", "stats-model-pct");
        pct.textContent = share.share_pct > 0 && share.share_pct < 0.01
          ? "<0.01%" : `${Number(share.share_pct.toFixed(2))}%`;
        row.append(alias, bar, pct);
        models.append(row);
      }
      frag.append(toggle, models);
    }
    let memberToggle: HTMLButtonElement | undefined;
    const memberRows = new Map<string, HTMLButtonElement>();
    if (nodes.length > 0) {
      const ranked = nodes.map(node => {
        const tokens = (node.usage?.input_tokens ?? 0) + (node.usage?.output_tokens ?? 0);
        const reportedCost = effectiveCostUsd(tokens, node.cost_usd);
        // A numeric zero without any usage is not evidence of a priced request.
        const cost = tokens === 0 && reportedCost === 0 ? null : reportedCost;
        return { node, tokens, cost };
      }).sort((a, b) =>
        Number(b.cost !== null) - Number(a.cost !== null)
        || (b.cost ?? 0) - (a.cost ?? 0)
        || b.tokens - a.tokens
        || (a.node.id < b.node.id ? -1 : a.node.id > b.node.id ? 1 : 0));
      const section = el("section", "stats-members");
      const heading = el("h3", "stats-members-title");
      heading.id = "stats-members-title";
      heading.textContent = t("chrome.stats.memberTitle");
      section.setAttribute("aria-labelledby", heading.id);
      section.append(heading);
      if (ranked.length > MEMBER_PREVIEW_COUNT) {
        memberToggle = actionButton(expandedMembers
          ? t("chrome.stats.memberCollapse", { count: MEMBER_PREVIEW_COUNT })
          : t("chrome.stats.memberExpand", { count: ranked.length }), () => {
          if (expandedMembers) expandedMembersFor.delete(memberIdentity);
          else expandedMembersFor.add(memberIdentity);
          renderStatsPopover();
        }, "stats-member-toggle");
        memberToggle.setAttribute("aria-expanded", String(expandedMembers));
        memberToggle.setAttribute("aria-controls", "stats-member-list");
        section.append(memberToggle);
      }
      const list = el("div", "stats-member-list");
      list.id = "stats-member-list";
      for (const { node, tokens, cost } of expandedMembers ? ranked : ranked.slice(0, MEMBER_PREVIEW_COUNT)) {
        const row = actionButton("", () => {
          setStatsPopoverOpen(false);
          focusMember(node.id);
        }, "stats-member-row");
        row.dataset.memberId = node.id;
        memberRows.set(node.id, row);
        const label = el("span", "stats-member-label");
        label.textContent = node.label;
        const status = el("span", "member-status stats-member-status");
        status.dataset.state = node.state;
        const dot = el("span", "member-status-dot");
        dot.setAttribute("aria-hidden", "true");
        const statusLabel = el("span");
        statusLabel.textContent = STATE_LABEL[node.state];
        status.append(dot, statusLabel);
        row.append(label, status);
        const model = node.model_alias || node.model_name;
        if (model) {
          const modelLabel = el("span", "stats-member-model");
          modelLabel.textContent = model;
          row.append(modelLabel);
        }
        const metrics = el("span", "stats-member-metrics");
        const usageLabel = el("span", "stats-member-usage");
        usageLabel.textContent = t("chrome.stats.memberTokens", { tokens: compactTokens(tokens) });
        const costLabel = el("span", "stats-member-cost");
        if (cost !== null) {
          costLabel.textContent = (node.cost_partial ? t("chrome.stats.partialCost") + " " : "") + formatUsd(cost);
        } else if (tokens === 0) {
          costLabel.className += " stats-member-unbilled";
          costLabel.textContent = t(node.kind === "external" ? "chrome.stats.memberUnbilled" : "chrome.stats.memberHostUnbilled");
        } else {
          costLabel.textContent = t("chrome.stats.unknownCost");
        }
        metrics.append(usageLabel, costLabel);
        const cache = cacheMetrics(node.usage?.cache_read_tokens, node.usage?.input_tokens ?? 0);
        if (cache) {
          const cacheLabel = el("span", "stats-member-cache");
          cacheLabel.textContent = t("chrome.stats.memberCacheHit", { rate: cache.hitRate });
          metrics.append(cacheLabel);
        }
        row.append(metrics);
        list.append(row);
      }
      section.append(list);
      frag.append(section);
    }
    elements.statsPopover.replaceChildren(frag);
    statsSignature = signature;
    elements.statsPopover.scrollTop = scroll;
    const restore = focusClasses.includes("stats-model-toggle") ? toggle ?? elements.statsTrigger
      : focusClasses.includes("stats-member-toggle") ? memberToggle ?? elements.statsTrigger
      : focusedMemberId !== undefined ? memberRows.get(focusedMemberId) ?? memberToggle ?? elements.statsTrigger : null;
    restore?.focus({ preventScroll: true });
  }

  function handleAttentionAction(item: AttentionItem): void {
    state.attentionExpanded = false;
    if (item.target.kind === "plan") {
      openDrawer("plan");
    } else if (item.target.kind === "member") {
      focusMember(item.target.memberId);
    } else {
      focusTask(item.target.taskId);
    }
  }

  function dismissAttention(signatures: Iterable<string>): void {
    const added = [...signatures];
    for (const signature of added) state.dismissedAttentionKeys.add(signature);
    persistDismissedAttentionKeys({ added });
    renderAttentionBanner();
  }

  function renderAttentionBanner(): void {
    const banner = elements.attentionBanner;
    if (state.surface === "settings") {
      banner.hidden = true;
      elements.app.dataset.hasAttention = "false";
      return;
    }
    const items = collectAttentionItems(state.snapshot, { workspaceRoot: state.workspaceRoot, boardId: state.boardId })
      .filter((item) => !state.dismissedAttentionKeys.has(item.signature));
    if (items.length === 0) {
      state.attentionExpanded = false;
      banner.hidden = true;
      elements.app.dataset.hasAttention = "false";
      banner.replaceChildren();
      return;
    }
    const top = items[0]!;
    banner.hidden = false;
    banner.dataset.tone = top.tone;
    elements.app.dataset.hasAttention = "true";

    const frag = document.createDocumentFragment();
    const mainRow = el("div", "attention-main");
    const badge = el("span", "attention-badge");
    badge.dataset.tone = top.tone;
    badge.textContent = top.priorityLabel;
    const copy = el("div", "attention-copy");
    const titleEl = el("span", "attention-title");
    titleEl.textContent = top.title;
    titleEl.title = top.title;
    const detailEl = el("span", "attention-detail");
    detailEl.textContent = top.detail;
    detailEl.title = top.detail;
    copy.append(titleEl, detailEl);

    const actions = el("div", "attention-actions");
    if (items.length > 1) {
      const moreBtn = actionButton(
        state.attentionExpanded ? t("attention.collapse") : t("attention.more", { count: items.length - 1 }),
        () => {
          state.attentionExpanded = !state.attentionExpanded;
          renderAttentionBanner();
          const next = banner.querySelector<HTMLElement>(".attention-list");
          if (next) animateSection(next, false);
          banner.querySelector<HTMLElement>(".attention-more-btn")?.focus({ preventScroll: true });
        },
        "attention-more-btn",
      );
      moreBtn.setAttribute("aria-expanded", String(state.attentionExpanded));
      actions.append(moreBtn);
    }
    actions.append(actionButton(top.actionLabel, () => handleAttentionAction(top), "btn btn-gold"));
    const dismissMainBtn = actionButton(
      items.length > 1 && !state.attentionExpanded ? t("attention.dismissAll") : t("attention.dismiss"),
      () => dismissAttention(collectDismissSignatures(items, state.attentionExpanded, top.signature)),
      "attention-dismiss-btn",
    );
    if (!state.attentionExpanded && items.length > 1) {
      dismissMainBtn.title = t("attention.dismissAllHint");
    }
    actions.append(dismissMainBtn);
    mainRow.append(badge, copy, actions);
    frag.append(mainRow);

    if (items.length > 1 && state.attentionExpanded) {
      const list = el("div", "attention-list");
      for (const item of items.slice(1)) {
        const row = el("div", "attention-item");
        const b = el("span", "attention-badge");
        b.dataset.tone = item.tone;
        b.textContent = item.priorityLabel;
        const c = el("div", "attention-copy");
        const itemTitle = el("span", "attention-title");
        itemTitle.textContent = item.title;
        const d = el("span", "attention-detail");
        d.textContent = item.detail;
        c.append(itemTitle, d);
        const itemActions = el("div", "attention-actions");
        itemActions.append(
          actionButton(item.actionLabel, () => handleAttentionAction(item), "btn btn-ghost"),
          actionButton(t("attention.dismiss"), () => dismissAttention([item.signature]), "attention-dismiss-btn"),
        );
        row.append(b, c, itemActions);
        list.append(row);
      }
      frag.append(list);
    }
    banner.replaceChildren(frag);
  }

  function updateHeader(): void {
    const { snapshot, statusKind, boardId } = state;
    updateSummaryTrigger();
    const plan = snapshot?.plan;
    elements.planPill.hidden = !plan || plan.status === "draft";
    elements.planPill.disabled = plan?.status !== "draft";
    elements.planPill.setAttribute("aria-expanded", String(state.drawerOpen && state.selectedPlan));
    if (plan) {
      elements.planPill.dataset.status = plan.status;
      setText(elements.planPill, PLAN_STATUS_LABEL[plan.status] + " · v" + plan.revision + " · " + t("common.itemCount", { count: plan.task_count }));
    }
    const label = boardId || t("chrome.board.select");
    setText(elements.boardLabel, label);
    elements.boardTrigger.title = label;
    const showWorkspaceSwitcher = state.workspaces.length >= 2;
    elements.workspaceSwitcher.hidden = !showWorkspaceSwitcher;
    if (showWorkspaceSwitcher) {
      const currentWs = state.workspaceRoot;
      const matchedWs = state.workspaces.find((w) => w.workspace_root.toLowerCase() === currentWs.toLowerCase());
      const wsLabel = matchedWs?.label || currentWs.replace(/[\\/]+$/u, "").split(/[\\/]/u).pop() || t("chrome.workspace.switch");
      setText(elements.workspaceLabel, wsLabel);
      elements.workspaceTrigger.title = currentWs ? t("chrome.workspace.currentHint", { workspace: currentWs }) : t("chrome.workspace.switch");
    } else if (elements.workspaceSwitcher.dataset.open === "true") {
      setWorkspaceMenu(false);
    }
    setText(elements.settingsBoard, boardId);
    const text = syncStatus(statusKind);
    elements.sync.hidden = !text;
    elements.sync.dataset.tone = statusKind === "loading" ? "busy" : statusKind === "error" ? "error" : "warn";
    elements.sync.title = text;
    setText(elements.syncLabel, text);
    const memberCount = snapshot?.nodes.length ?? 0;
    setText(elements.topologyCount, String(memberCount));
    elements.topologyCount.hidden = memberCount <= 1;
    elements.followLatest.hidden = state.autoFollowLatestBoard;
    const totalTokens = snapshot?.totals?.total_tokens ?? 0;
    const durationMs = snapshot?.totals?.duration_ms ?? 0;
    const durShort = formatDurationShort(durationMs);
    const isNarrow = elements.app.dataset.width === "narrow" || elements.app.dataset.width === "tight";
    if (totalTokens > 0 || durShort) {
      elements.costStats.hidden = false;
      const bits: string[] = [];
      if (isNarrow) {
        if (totalTokens > 0) bits.push(compactTokens(totalTokens));
        else if (durShort) bits.push(durShort);
      } else {
        if (totalTokens > 0) bits.push(compactTokens(totalTokens) + " tok");
        if (durShort) bits.push(durShort);
      }
      setText(elements.costStats, bits.join(" · "));
    } else {
      elements.costStats.hidden = Boolean(text);
      setText(elements.costStats, text ? "" : t("chrome.stats.fallback"));
    }
    renderStatsPopover();
    elements.boardArchiveBtn.textContent = snapshot?.archived ? t("chrome.board.unarchiveCurrent") : t("chrome.board.archiveCurrent");
  }

  function renderStatus(): void {
    const kind = state.statusKind;
    const panel = elements.statusLayer;
    elements.app.dataset.view = state.surface === "settings" ? "settings" : state.surface === "member" ? "member" : kind;
    panel.hidden = kind === "none" || state.surface !== "main";
    if (panel.hidden) return;
    const card = el("div", "status-card");
    card.dataset.tone = kind;
    const heading = el("div", "status-title");
    heading.textContent = kind === "loading" ? t("chrome.sync.loadingBoard") : kind === "error" ? t("chrome.sync.failed") : t("chrome.sync.noBoardBound");
    card.append(heading);
    if (state.statusMessage) {
      const info = el("div", "status-message");
      info.textContent = t(state.statusMessage);
      card.append(info);
    }
    if (kind !== "loading") {
      const actions = el("div", "status-actions");
      const retry = actionButton(t("common.retry"), () => state.token ? void runPoll() : void recoverBoard());
      actions.append(retry);
      if (kind === "needs_selection") {
        const openWithLead = actionButton(t("chrome.sync.openWithLead"), () => void sendHostMessage(
          t("chrome.sync.openWithLeadPrompt"),
        ));
        openWithLead.disabled = !canSendHostMessage(app);
        if (openWithLead.disabled) {
          const hint = el("div", "status-message");
          hint.textContent = t("chrome.sync.messageUnavailable");
          card.append(hint);
        }
        actions.append(openWithLead);
      }
      card.append(actions);
    }
    panel.replaceChildren(card);
  }

  function setBoardMenu(open: boolean, focus = false): void {
    if (open && connectionLocked()) return;
    elements.boardSwitcher.dataset.open = String(open);
    elements.boardTrigger.setAttribute("aria-expanded", String(open));
    if (!open) { togglePopover(elements.boardMenu, elements.boardTrigger, false); return; }
    setSummaryMenu(false);
    setWorkspaceMenu(false);
    setStatsPopoverOpen(false);
    renderBoardMenu();
    togglePopover(elements.boardMenu, elements.boardTrigger, true);
    if (focus) (elements.boardMenu.querySelector<HTMLElement>("[aria-current=true]")
      ?? elements.boardMenu.querySelector<HTMLElement>(".board-option-select"))?.focus();
  }

  function renderBoardMenu(): void {
    const menu = elements.boardMenu;
    const scrollTop = menu.scrollTop;
    const focused = document.activeElement;
    const focusKey = focused && menu.contains(focused) ? focused.getAttribute("data-board-menu-focus") : null;
    const fallbackKey = focusKey ? focused?.getAttribute("data-board-menu-fallback") : null;
    const controls = new Map<string, HTMLButtonElement>();
    function track(button: HTMLButtonElement, key: string, fallback?: string): void {
      button.dataset.boardMenuFocus = key;
      if (fallback) button.dataset.boardMenuFallback = fallback;
      controls.set(key, button);
    }
    const list = document.createDocumentFragment();
    const grouped = new Map<string, (typeof state.boards)[number][]>();
    for (const option of state.boards) {
      const bucket = grouped.get(option.workspace_root);
      if (bucket) bucket.push(option);
      else grouped.set(option.workspace_root, [option]);
    }
    const priorityRoots = state.workspaceRoot ? [state.workspaceRoot.toLowerCase()] : [];
    const orderedGroups = [...grouped.entries()].sort(([leftRoot], [rightRoot]) => {
      const leftIdx = priorityRoots.indexOf(leftRoot.toLowerCase());
      const rightIdx = priorityRoots.indexOf(rightRoot.toLowerCase());
      if (leftIdx !== -1 || rightIdx !== -1) {
        if (leftIdx === -1) return 1;
        if (rightIdx === -1) return -1;
        return leftIdx - rightIdx;
      }
      return 0;
    });
    const showGroupHeaders = orderedGroups.length > 1;
    for (const [workspaceRoot, groupBoards] of orderedGroups) {
      if (showGroupHeaders) {
        const header = el("li", "board-menu-group-header");
        header.setAttribute("role", "presentation");
        const tail = workspaceRoot.replace(/[\\/]+$/u, "").split(/[\\/]/u).pop() || workspaceRoot;
        header.textContent = `${tail} · ${workspaceRoot}`;
        header.title = workspaceRoot;
        list.append(header);
      }
      for (const option of groupBoards) {
        const item = el("li", "board-menu-row");
        const card = el("div", "board-option");
        const button = actionButton("", () => requestBoardSelection(option), "board-option-select");
        const rowKey = JSON.stringify([option.workspace_root, option.board_id]);
        track(button, `select:${rowKey}`);
        const isActive = option.board_id === state.boardId && option.workspace_root === state.workspaceRoot;
        button.setAttribute("aria-current", String(isActive));
        card.dataset.active = String(isActive);
        card.dataset.boardId = option.board_id;
        const name = el("span", "board-option-name");
        name.textContent = option.board_id + (option.archived ? " " + t("chrome.board.archivedState") : "");
        const meta = el("span", "board-option-meta");
        const activeBits: string[] = [t("common.itemCount", { count: option.task_count })];
        if ((option.running_member_count ?? 0) > 0) activeBits.push(t("chrome.board.runningCount", { count: option.running_member_count ?? 0 }));
        meta.textContent = activeBits.join(" · ");
        const shortRoot = el("span", "board-option-root");
        shortRoot.textContent = option.workspace_root;
        shortRoot.title = option.workspace_root;
        button.append(name, meta, shortRoot);
        card.append(button);
        item.append(card);
        const canDelete = state.includeArchived && option.archived === true && deleteConfirm && deleteCancel;
        if (!option.archived || canDelete) {
          const deleting = option.archived === true;
          const icon = actionButton("", () => {
            if (deleting) openBoardDelete(option, icon);
            else void archiveBoardWithUndo(option);
          }, deleting ? "board-option-delete" : "board-option-archive");
          icon.title = t(deleting ? "chrome.board.deleteNamed" : "chrome.board.archiveNamed", { boardId: option.board_id });
          icon.setAttribute("aria-label", icon.title);
          const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
          svg.setAttribute("viewBox", "0 0 16 16");
          svg.setAttribute("aria-hidden", "true");
          const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
          path.setAttribute("d", deleting ? "M2.5 4.5h11m-8 0v-2h5v2m-7 0 1 9h7l1-9m-6 3v3m3-3v3"
            : "M2.5 3.5h11v2.5h-11zm1 2.5h9v6.5a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1zm3 2.5h3");
          path.setAttribute("fill", "none");
          path.setAttribute("stroke", "currentColor");
          path.setAttribute("stroke-width", "1.3");
          path.setAttribute("stroke-linecap", "round");
          path.setAttribute("stroke-linejoin", "round");
          svg.append(path);
          icon.append(svg);
          track(icon, `${deleting ? "delete" : "archive"}:${rowKey}`, `select:${rowKey}`);
          card.append(icon);
        }
        list.append(item);
      }
    }
    if (list.childElementCount === 0) {
      const empty = el("li", "board-menu-empty");
      empty.textContent = t("chrome.board.none");
      list.append(empty);
    }
    const footer = el("li", "board-menu-footer");

    const cleanBtn = actionButton(t("chrome.board.cleanup"), () => void cleanupFinishedBoards(), "btn btn-ghost");
    const toggleArch = actionButton(state.includeArchived ? t("chrome.board.hideArchived") : t("chrome.board.showArchived"), () => {
      state.includeArchived = !state.includeArchived;
      elements.includeArchived.checked = state.includeArchived;
      renderBoardMenu();
      void recoverBoard(state.token ?? undefined);
    }, "btn btn-ghost");
    track(cleanBtn, "cleanup");
    track(toggleArch, "toggle-archived");
    footer.append(cleanBtn, toggleArch);
    list.append(footer);
    menu.replaceChildren(list);
    if (focusKey) {
      const next = controls.get(focusKey) ?? (fallbackKey ? controls.get(fallbackKey) : undefined)
        ?? menu.querySelector<HTMLElement>("[aria-current=true]")
        ?? menu.querySelector<HTMLElement>(".board-option-select") ?? cleanBtn;
      next.focus({ preventScroll: true });
    }
    menu.scrollTop = scrollTop;
  }

  let pendingDelete: { option: BoardSummary; viewToken: string; opener: HTMLButtonElement } | undefined;

  function openBoardDelete(option: BoardSummary, opener: HTMLButtonElement): void {
    const viewToken = state.token;
    if (!viewToken || state.destroyed || !deleteDialog || deleteDialog.open || !deleteCancel) return;
    const id = deleteDialog.querySelector("#board-delete-id");
    const root = deleteDialog.querySelector("#board-delete-root");
    if (!id || !root) return;
    pendingDelete = { option, viewToken, opener };
    id.textContent = option.board_id;
    root.textContent = option.workspace_root;
    deleteDialog.showModal();
    deleteCancel.focus();
  }

  function closeBoardDelete(): void {
    const opener = pendingDelete?.opener;
    pendingDelete = undefined;
    deleteDialog?.close();
    if (!state.destroyed) {
      const menuOpen = elements.boardSwitcher.dataset.open === "true";
      const restore = !menuOpen ? elements.boardTrigger : opener?.isConnected ? opener
        : [...elements.boardMenu.querySelectorAll<HTMLElement>("[data-board-menu-focus]")]
          .find(control => control.dataset.boardMenuFocus === opener?.dataset.boardMenuFocus) ?? elements.boardTrigger;
      restore.focus({ preventScroll: true });
    }
  }

  function cancelBoardDelete(): void {
    if (deleteDialog?.open && !deleteConfirm?.disabled) closeBoardDelete();
  }

  deleteDialog?.addEventListener("cancel", (event) => {
    event.preventDefault();
    cancelBoardDelete();
  });
  deleteCancel?.addEventListener("click", cancelBoardDelete);
  deleteConfirm?.addEventListener("click", () => void confirmBoardDelete());

  async function confirmBoardDelete(): Promise<void> {
    if (!pendingDelete || !deleteDialog?.open || !deleteConfirm || deleteConfirm.disabled || state.destroyed) return;
    const { option, viewToken } = pendingDelete;
    if (viewToken !== state.token) { closeBoardDelete(); return; }
    deleteConfirm.disabled = true;
    deleteCancel?.setAttribute("aria-disabled", "true");
    deleteCancel?.focus();
    let result;
    try {
      result = await callServerTool("team_ui_board_delete", {
        view_token: viewToken, workspace_root: option.workspace_root, board_id: option.board_id, confirm_board_id: option.board_id,
      });
    } catch { /* Report a localized transport failure below, without exposing host exception text. */ }
    deleteConfirm.disabled = false;
    deleteCancel?.removeAttribute("aria-disabled");
    if (deleteDialog.open) closeBoardDelete();
    if (state.destroyed) return;
    const payload = payloadOf(result);
    if (result?.isError || payload?.deleted !== true) {
      if (viewToken === state.token) reportBoardOperationError(ctx, recoverStaleBoard, "chrome.board.deleteFailed", result);
      return;
    }
    const matchesTarget = (boardId: string, workspaceRoot: string) => matchesBoardIdentity(option, boardId, workspaceRoot);
    state.boards = state.boards.filter(board => !matchesTarget(board.board_id, board.workspace_root));
    showToast(t("chrome.board.deleted", { boardId: option.board_id }), "ok");
    if ((viewToken === state.token && payload.deleted_current === true) || matchesTarget(state.boardId, state.workspaceRoot)) {
      setBoardMenu(false);
      elements.boardTrigger.focus();
      recoverStaleBoard();
    } else {
      if (elements.boardSwitcher.dataset.open === "true") renderBoardMenu();
      if (state.token) void refreshBoardsForAutoFollow(false);
    }
  }

  async function archiveBoardWithUndo(option: BoardSummary): Promise<void> {
    const viewToken = state.token;
    if (!viewToken) return;
    const target = { view_token: viewToken, board_id: option.board_id, workspace_root: option.workspace_root };
    async function change(archived: boolean): Promise<void> {
      if (state.destroyed || viewToken !== state.token) return;
      const failure = archived ? "chrome.board.archiveFailed" : "chrome.board.restoreFailed";
      let result;
      try {
        result = await callServerTool("team_ui_board_archive", { ...target, archived });
      } catch {
        if (!state.destroyed && viewToken === state.token) reportBoardOperationError(ctx, recoverStaleBoard, failure);
        return;
      }
      if (state.destroyed || viewToken !== state.token) return;
      if (result.isError) {
        reportBoardOperationError(ctx, recoverStaleBoard, failure, result);
        return;
      }
      if (archived) {
        showToast(t("chrome.board.archived", { boardId: option.board_id }), "ok", { label: t("common.undo"), onUndo: () => void change(false) });
      } else showToast(t("chrome.board.restored", { boardId: option.board_id }), "ok");
      void refreshBoardsForAutoFollow(false);
      if (matchesBoardIdentity(option, state.boardId, state.workspaceRoot)) void runPoll();
    }
    await change(true);
  }

  async function cleanupFinishedBoards(): Promise<void> {
    const viewToken = state.token;
    if (!viewToken) return;
    try {
      const result = await callServerTool("team_ui_boards_cleanup", { view_token: viewToken });
      const payload = payloadOf(result);
      if (result.isError || !payload) {
        showToast(t("chrome.board.archiveBulkFailed"), "error");
        return;
      }
      const archived = Array.isArray(payload.archived) ? payload.archived.length : 0;
      const msg = archived > 0 ? t("chrome.board.archiveBulkDone", { count: archived }) : t("chrome.board.archiveBulkEmpty");
      setText(elements.boardMaintenanceNote, msg);
      showToast(msg, "ok");
      void recoverBoard(viewToken);
    } catch {
      showToast(t("chrome.board.archiveBulkFailed"), "error");
    }
  }

  elements.planPill.setAttribute("aria-controls", elements.drawer.id);
  elements.planPill.addEventListener("click", () => {
    if (state.selectedPlan) closeDrawer();
    else openDrawer("plan");
  });

  function setWorkspaceMenu(open: boolean, focus = false): void {
    if (open && (connectionLocked() || state.workspaces.length < 2)) return;
    elements.workspaceSwitcher.dataset.open = String(open);
    elements.workspaceTrigger.setAttribute("aria-expanded", String(open));
    if (!open) { togglePopover(elements.workspaceMenu, elements.workspaceTrigger, false); return; }
    setSummaryMenu(false);
    setBoardMenu(false);
    setStatsPopoverOpen(false);
    const list = document.createDocumentFragment();
    const currentLower = state.workspaceRoot.toLowerCase();
    for (const option of state.workspaces) {
      const item = el("li");
      const active = currentLower.length > 0 && option.workspace_root.toLowerCase() === currentLower;
      const card = el("div", "board-option");
      card.dataset.active = String(active);
      const button = el("button", "board-option-select");
      button.type = "button";
      button.setAttribute("aria-current", String(active));
      const name = el("span", "board-option-name");
      name.textContent = option.label;
      const meta = el("span", "board-option-meta");
      meta.textContent = active ? t("chrome.workspace.current") : "";
      const root = el("span", "board-option-root");
      root.textContent = option.workspace_root;
      root.title = option.workspace_root;
      button.append(name, meta, root);
      button.addEventListener("click", () => requestWorkspaceSelection(option.workspace_root));
      card.append(button);
      item.append(card);
      list.append(item);
    }
    elements.workspaceMenu.replaceChildren(list);
    togglePopover(elements.workspaceMenu, elements.workspaceTrigger, true);
    if (focus) (elements.workspaceMenu.querySelector<HTMLElement>("[aria-current=true]")
      ?? elements.workspaceMenu.querySelector<HTMLElement>(".board-option-select"))?.focus();
  }

  elements.boardTrigger.addEventListener("click", () => setBoardMenu(elements.boardSwitcher.dataset.open !== "true"));
  elements.boardTrigger.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown") { event.preventDefault(); setBoardMenu(true, true); }
  });
  elements.boardMenu.addEventListener("keydown", (event) => {
    const options = [...elements.boardMenu.querySelectorAll<HTMLElement>(".board-option-select")];
    if (!options.length) return;
    const index = options.indexOf(document.activeElement as HTMLElement);
    const delta = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (delta) { event.preventDefault(); options[(index + delta + options.length) % options.length]?.focus(); }
  });

  elements.workspaceTrigger.addEventListener("click", () => setWorkspaceMenu(elements.workspaceSwitcher.dataset.open !== "true"));
  elements.workspaceTrigger.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown") { event.preventDefault(); setWorkspaceMenu(true, true); }
  });
  elements.workspaceMenu.addEventListener("keydown", (event) => {
    const options = [...elements.workspaceMenu.querySelectorAll<HTMLElement>(".board-option-select")];
    if (!options.length) return;
    const index = options.indexOf(document.activeElement as HTMLElement);
    const delta = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (delta) { event.preventDefault(); options[(index + delta + options.length) % options.length]?.focus(); }
  });

  if (summaryTrigger && summaryMenu) {
    updateSummaryTrigger();
    summaryTrigger.addEventListener("click", () => {
      if (!state.destroyed) setSummaryMenu(summaryMenu.hidden);
    });
    const dismissOutside = (event: Event) => {
      if (state.destroyed || summaryMenu.hidden || !(event.target instanceof Node)) return;
      if (!summaryTrigger.contains(event.target) && !summaryMenu.contains(event.target)) setSummaryMenu(false);
    };
    document.addEventListener("pointerdown", dismissOutside);
    document.addEventListener("click", dismissOutside);
    document.addEventListener("keydown", (event) => {
      if (state.destroyed || summaryMenu.hidden || event.defaultPrevented || event.key !== "Escape") return;
      event.preventDefault();
      setSummaryMenu(false, true);
    });
  }

  elements.statsTrigger.addEventListener("click", () => setStatsPopoverOpen(!state.statsPopoverOpen));

  elements.followLatest.addEventListener("click", () => {
    state.autoFollowLatestBoard = true;
    updateHeader();
    showToast(t("chrome.follow.resumed"), "ok");
    void refreshBoardsForAutoFollow();
  });

  return {
    renderAttentionBanner, renderStatus, updateHeader, setStatsPopoverOpen, setBoardMenu, renderBoardMenu, setWorkspaceMenu, cleanupFinishedBoards,
  };
}

function syncStatus(kind: ViewContext["state"]["statusKind"]): string {
  return kind === "loading" ? t("chrome.sync.loadingBadge") : kind === "needs_selection" ? t("chrome.sync.notBound") : kind === "error" ? t("chrome.sync.failed") : "";
}
