import { formatDateTime, getLocale, t, tCompact } from "./i18n/index.js";
import { type ViewContext } from "./view-context.js";
import { backendMessage, canSendHostMessage, deliverHostMessage, hostMessageUnavailable, resolveBackendText } from "./host-transport.js";
import { boardDraftKey, registerPendingDraft, settlePendingDraft, writeDraft, type PendingDraftSettlement } from "./draft-stash.js";
import { isMemberTurnEffort, MEMBER_TURN_REASONING_EFFORTS } from "../src/external/member-capabilities.js";
import type { UiNode, UiTask } from "../src/ui/contract.js";
import { readAvatarImageSrc, renderAvatar, STATE_LABEL, type ResolvedAvatar } from "./avatar-view.js";
import { displayBlockReason, extractNodeErrorSummary } from "./attention.js";
import { continuationExplanation } from "./continuation-explanation.js";
import { animateSection, openSharedTransition } from "./shared-transition.js";
import { glideChoice } from "./interaction-motion.js";
import { createManualWorktreeControls } from "./worktree-controls.js";
import { pickWorktreeSelection } from "./worktree-intent.js";
import { createTranscriptView, renderTranscriptPreview, type TranscriptTab, type TranscriptView } from "./transcript.js";
import { readerSection, readingToggle, refreshReaderCopy, setReaderCopy, updateReadingToggle } from "./reading-mode.js";
import { createMarkdownElement } from "./markdown.js";
import { payloadOf, readRecord, readString } from "./snapshot-reader.js";
import { actionButton, cacheMetrics, chip, compactTokens, copyText, effectiveCostUsd, el, formatLogTime, formatUsd, KIND_LABEL, note, section, setText, shortId } from "./view-utils.js";


const MAX_MESSAGE_LENGTH = 500;
const MAX_RELAY_LENGTH = 500;
const KILL_ARM_MS = 4_000;
const GRANT_FIELDS = {
  extra_turns: { max: 1_000, step: "1", label: "memberDetail.budgetGrant.turns" },
  extra_tokens: { max: 10_000_000, step: "1", label: "memberDetail.budgetGrant.tokens" },
  extra_cost_usd: { max: 1_000_000, step: "any", label: "memberDetail.budgetGrant.cost" },
} as const;
type GrantField = keyof typeof GRANT_FIELDS;
interface BudgetGrantDraft {
  values: Partial<Record<GrantField, string>>;
  error?: string;
  acceptedWindow?: string;
}

function budgetGrantFields(node: UiNode): GrantField[] {
  const fields: GrantField[] = ["extra_turns"];
  if (node.budget_exhausted?.includes("tokens")) fields.push("extra_tokens");
  if (node.budget_exhausted?.includes("cost")) fields.push("extra_cost_usd");
  return fields;
}
const NATIVE_CONVERSATION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;


// DraftStash copies keys verbatim across board switches. Include an incarnation
// only for members that report it; older snapshots continue to use plain IDs.
function draftKey(node: UiNode): string {
  return node.created_at ? node.id + "\u0000" + node.created_at : node.id;
}
// P2-16: rebuilding the member toolbar (poll, preference change) must keep the
// teammate chosen worktree task instead of silently falling back to the first item.
const worktreeSelection = new Map<string, string>();

// Marker for the action controls that survive a focused re-render. A focused
// toolbar is not rebuilt (that would drop the composer draft), so stale abilities
// are disabled in place instead.
const MEMBER_ACTION_ATTR = "data-member-action";

function markAction<T extends HTMLElement>(control: T, action: string): T {
  control.dataset.memberAction = action;
  return control;
}

function tokenRow(label: string, value: number, out: boolean, ratio = 1, pctText = ""): HTMLElement {
  const row = el("div", "token-row" + (out ? " is-out" : ""));
  const labelEl = el("span", "token-label");
  labelEl.textContent = label;
  const track = el("div", "token-track");
  const fill = el("span", "token-fill");
  const clamped = Math.max(0, Math.min(1, ratio));
  fill.style.width = (value > 0 ? clamped * 100 : 0) + "%";
  track.append(fill);
  const valueEl = el("span", "token-value");
  valueEl.textContent = pctText ? compactTokens(value) + " · " + pctText : compactTokens(value);
  row.append(labelEl, track, valueEl);
  return row;
}

export function createMemberView(ctx: ViewContext, actions: {
  setReadingExpanded(expanded: boolean): void;
  setSurface(surface: "main"): void;
  selectTask(task: UiTask): void;
  runPoll(): Promise<void>;
}) {
  const { state, elements, app, callServerTool, showToast, avatarFor, findNode, findTask } = ctx;
  const { setSurface, selectTask, runPoll } = actions;
  const toggle = readingToggle(state.readingExpanded, () => actions.setReadingExpanded(!state.readingExpanded));
  elements.memberBack.parentElement?.insertBefore(toggle, elements.memberBack);
  const head = elements.viewMember.querySelector<HTMLElement>("#member-head")
    ?? elements.memberMini.parentElement ?? elements.memberBack.parentElement ?? elements.viewMember;
  const headMeta = elements.viewMember.querySelector<HTMLElement>("#member-head-meta") ?? el("div", "member-head-meta");
  if (!headMeta.parentElement) {
    headMeta.id = "member-head-meta";
    headMeta.hidden = true;
    head.append(headMeta);
  }
  const portraitToggle = el("button", "detail-portrait-toggle");
  portraitToggle.type = "button";
  portraitToggle.hidden = true;
  portraitToggle.setAttribute("aria-controls", "member-mini");
  setReaderCopy(portraitToggle, "aria-label", () => t("memberDetail.detailAvatarFor.setAttribute"));
  (elements.memberMini.parentElement ?? head).append(portraitToggle);
  portraitToggle.addEventListener("click", () => { if (memberAvatar) void toggleOriginal(memberAvatar); });

  const overview = el("div", "drawer-overview member-overview");
  const metrics = el("div", "member-metrics");
  const preview = readerSection(() => t("memberDetail.createMemberView.preview"));
  preview.classList.add("member-preview");
  const content = el("div", "member-preview-content");
  const full = setReaderCopy(actionButton("", () => {
    toggle.focus({ preventScroll: true });
    actions.setReadingExpanded(true);
  }, "btn btn-ghost member-preview-open"), null, () => tCompact("memberDetail.createMemberView.full"));
  preview.append(content, full);
  overview.append(metrics, preview);
  let previewPayload: unknown;
  let previewRequest: AbortController | null = null;
  let expanded = false;

  let memberTranscript: { id: string; token: string; view: TranscriptView } | null = null;
  let memberAvatar: DetailAvatarView | null = null;
  let killTimer: number | null = null;
  let renderedActionSignature = "";
  let renderedActionNodeId = "";
  let renderedActionGeneration: string | undefined;
  let renderedSession: number | undefined;
  let nativeLinkMount: { wrap: HTMLElement; composer: HTMLElement; link?: { uri: string; row: HTMLElement } } | undefined;
  const continueControls = new WeakMap<HTMLElement, { increment: number; quick: boolean; revision: number }>();

  const budgetGrantDrafts = new Map<string, BudgetGrantDraft>();
  let budgetGrantMount: {
    form: HTMLFormElement;
    signature: string;
    windows: HTMLElement;
    error: HTMLElement;
    controls: (HTMLInputElement | HTMLButtonElement)[];
  } | undefined;

  function memberTarget(node: UiNode) {
    return { member_id: node.id, ...(node.created_at ? { expected_created_at: Date.parse(node.created_at) } : {}) };
  }

  function isCurrentMember(id: string, key: string, session: number): boolean {
    const live = findNode(id);
    return session === state.sessionGeneration && !!live && draftKey(live) === key;
  }

  interface DetailAvatarView {
    nodeId: string;
    token: string | null;
    packId?: string;
    resolved?: ResolvedAvatar;
    originalSrc?: string;
    showingOriginal: boolean;
    request?: AbortController;
    signature: string;
  }

  function resetDetailAvatar(): void {
    memberAvatar?.request?.abort();
    memberAvatar = null;
    portraitToggle.hidden = true;
  }

  function detailAvatarFor(node: UiNode): DetailAvatarView {
    if (memberAvatar?.nodeId === node.id && memberAvatar.token === state.token) return memberAvatar;
    resetDetailAvatar();
    memberAvatar = { nodeId: node.id, token: state.token, showingOriginal: false, signature: "" };
    return memberAvatar;
  }

  // The avatar plane can rehydrate the same resource into a fresh object. Only
  // an actual change to the current image or sprite should interrupt playback.
  function sameResource(a: ResolvedAvatar | undefined, b: ResolvedAvatar | undefined, state: UiNode["state"]): boolean {
    if (a?.key !== b?.key) return false;
    const x = a?.asset, y = b?.asset;
    if (x === y) return true;
    const sx = x?.sprites?.[state], sy = y?.sprites?.[state];
    return x?.src === y?.src && x?.portraitSrc === y?.portraitSrc && x?.displayMode === y?.displayMode
      && x?.rendering === y?.rendering && x?.accent === y?.accent
      && sx?.src === sy?.src && sx?.frames === sy?.frames && sx?.fps === sy?.fps;
  }

  function refreshAvatarLabel(host: HTMLElement, label: string, portrait = false): void {
    const fallback = host.querySelector<HTMLElement>(".avatar-fallback");
    if (fallback) setText(fallback, Array.from(label.trim())[0]?.toUpperCase() ?? "?");
    if (portrait) {
      const original = host.querySelector("img");
      if (original) setReaderCopy(original, "alt", () => t("topology.portraitAlt", { member: label }));
    }
  }

  function updateDetailAvatar(node: UiNode): void {
    const view = detailAvatarFor(node);
    const resolved = avatarFor(node);
    const packId = state.avatarPlane?.activePackId;
    if (!sameResource(view.resolved, resolved, node.state) || view.packId !== packId) {
      view.request?.abort();
      view.request = undefined;
      view.resolved = resolved;
      view.packId = packId;
      view.originalSrc = undefined;
      view.showingOriginal = false;
      view.signature = "";
    }
    // A rename changes copy, not the mounted sprite or its animation.
    const signature = JSON.stringify([getLocale(), node.state, node.accent, node.avatar_key, view.showingOriginal]);
    if (signature !== view.signature) {
      view.signature = signature;
      let asset = resolved?.asset;
      if (view.showingOriginal && view.originalSrc && asset) asset = { ...asset, src: view.originalSrc };
      renderAvatar(elements.memberMini, { label: node.label, state: node.state, asset, accent: node.accent, portrait: view.showingOriginal });
    } else {
      refreshAvatarLabel(elements.memberMini, node.label, view.showingOriginal);
    }
    portraitToggle.hidden = !resolved?.asset.portraitSrc || !packId;
    portraitToggle.setAttribute("aria-disabled", String(Boolean(view.request)));
    portraitToggle.setAttribute("aria-pressed", String(view.showingOriginal));
    portraitToggle.setAttribute("aria-busy", String(Boolean(view.request)));
    setReaderCopy(portraitToggle, null, () => view.request ? t("common.loading") : view.showingOriginal ? t("memberDetail.updateDetailAvatar.setText") : t("memberDetail.updateDetailAvatar.setText2"));
  }

  async function toggleOriginal(view: DetailAvatarView): Promise<void> {
    const { token, packId, resolved, nodeId } = view;
    if (!token || !packId || !resolved?.asset.portraitSrc || view.request) return;
    const currentNode = (): UiNode | null => {
      if (state.destroyed || memberAvatar !== view || state.token !== token || state.selectedNodeId !== nodeId || state.avatarPlane?.activePackId !== packId) return null;
      const node = findNode(nodeId);
      const active = node ? avatarFor(node) : undefined;
      return node && sameResource(active, resolved, node.state) ? node : null;
    };
    const node = currentNode();
    if (!node) return;
    if (view.originalSrc) {
      view.showingOriginal = !view.showingOriginal;
      updateDetailAvatar(node);
      return;
    }
    const request = new AbortController();
    view.request = request;
    updateDetailAvatar(node);
    try {
      const result = await callServerTool("team_ui_avatar_portrait_get", {
        view_token: token, pack_id: packId, avatar_key: resolved.key,
      }, { signal: request.signal, timeout: 10_000 });
      if (!currentNode() || request.signal.aborted) return;
      const src = readAvatarImageSrc(payloadOf(result)?.src);
      if (result.isError || !src) throw new Error("portrait_unavailable");
      const image = new Image();
      image.src = src;
      await image.decode();
      if (!currentNode() || request.signal.aborted) return;
      view.originalSrc = src;
      view.showingOriginal = true;
    } catch {
      if (currentNode() && !request.signal.aborted) showToast(t("memberDetail.toggleOriginal.showToast"), "error");
    } finally {
      if (view.request === request) {
        view.request = undefined;
        const selected = currentNode();
        if (selected) updateDetailAvatar(selected);
      }
    }
  }

  async function continueBlockedNode(node: UiNode, increment: number): Promise<void> {
    const token = state.token;
    if (!token || state.statusKind !== "none" || state.sending) return;
    const live = findNode(node.id);
    if (!live || live.created_at !== node.created_at || !live.can_continue) {
      showToast(t("memberDetail.continueBlockedNode.showToast"), "error");
      return;
    }
    // A newer snapshot can replace the member evidence before the toolbar is repainted.
    if (increment !== continueIncrementFor(live)) {
      if (state.surface === "member" && state.selectedNodeId === live.id) syncActionAvailability(live);
      showToast(t("memberDetail.continueAmountChanged"), "error");
      return;
    }
    const key = draftKey(live), session = state.sessionGeneration;
    const current = () => state.token === token && isCurrentMember(live.id, key, session);
    state.sending = true;
    try {
      const result = await callServerTool("team_ui_member_action", {
        view_token: token, ...memberTarget(live), action: "continue", extra_turns: increment,
      });
      if (!current()) return;
      if (result.isError) {
        const msg = backendMessage(payloadOf(result)?.error);
        showToast(msg || t("memberDetail.continueBlockedNode.showToast2"), "error");
      } else {
        showToast(t("memberDetail.continueBlockedNode.showToast3", { increment }), "ok");
        void runPoll();
      }
    } catch {
      if (current()) showToast(t("memberDetail.continueBlockedNode.showToast2"), "error");
    } finally {
      // The lock belongs to the board session, even if this member was replaced.
      if (state.token === token && state.sessionGeneration === session) {
        state.sending = false;
        const selected = findNode(state.selectedNodeId);
        if (state.surface === "member" && selected) syncActionAvailability(selected);
      }
    }
  }

  async function switchMemberModel(node: UiNode, modelAlias: string, effort: string): Promise<void> {
    const viewToken = state.token;
    if (!viewToken || !modelAlias || state.statusKind !== "none" || state.sending) return;
    const live = findNode(node.id);
    if (!live || live.created_at !== node.created_at || !live.can_switch_model || state.snapshot?.runtime_connected === false) {
      showToast(t("memberDetail.switchMemberModel.showToast"), "error");
      return;
    }
    const key = draftKey(live), session = state.sessionGeneration;
    const current = () => state.token === viewToken && isCurrentMember(live.id, key, session);
    const reasoningEffort = isMemberTurnEffort(effort) && effort !== live.reasoning_effort ? effort : undefined;
    if (modelAlias === (live.model_alias ?? "") && reasoningEffort === undefined) return;
    state.sending = true;
    syncActionAvailability(live);
    try {
      const result = await callServerTool("team_ui_member_switch_model", {
        view_token: viewToken, ...memberTarget(live), model_alias: modelAlias,
        ...(reasoningEffort === undefined ? {} : { reasoning_effort: reasoningEffort }),
      });
      if (!current()) return;
      if (result.isError) {
        const msg = backendMessage(payloadOf(result)?.error);
        showToast(msg || t("memberDetail.switchMemberModel.showToast2"), "error");
      } else {
        showToast(t("memberDetail.switchMemberModel.showToast3", { modelAlias }), "ok");
        void runPoll();
      }
    } catch {
      if (current()) showToast(t("memberDetail.switchMemberModel.showToast2"), "error");
    } finally {
      endMemberAction(viewToken, session);
    }
  }

  function endMemberAction(viewToken: string, session: number): void {
    if (state.token !== viewToken || state.sessionGeneration !== session) return;
    state.sending = false;
    const selected = findNode(state.selectedNodeId);
    if (state.surface === "member" && selected) syncActionAvailability(selected);
  }

  function canGrantBudget(node: UiNode): boolean {
    return node.kind === "external" && state.snapshot?.runtime_connected !== false && state.statusKind === "none"
      && node.runtime_live !== false && node.can_continue_budget === true && node.budget_cost_reason !== "unmeasurable";
  }

  function grantWindowKey(node: UiNode): string {
    return JSON.stringify([node.max_turns, node.prompt_tokens_limit, node.prompt_cost_limit]);
  }

  function buildBudgetGrant(node: UiNode, fields: GrantField[], signature: string): NonNullable<typeof budgetGrantMount> {
    const key = draftKey(node);
    const draft: BudgetGrantDraft = budgetGrantDrafts.get(key) ?? { values: {} };
    budgetGrantDrafts.set(key, draft);
    const form = el("form", "member-budget-grant");
    form.noValidate = true;
    const windows = el("div", "member-budget-windows");
    const error = el("div", "member-budget-error");
    error.setAttribute("role", "alert");
    const inputs = fields.map(field => {
      const spec = GRANT_FIELDS[field];
      const label = el("label");
      label.append(setReaderCopy(el("span"), null, () => t(spec.label)));
      const input = el("input");
      input.name = field;
      input.type = "number";
      input.inputMode = field === "extra_cost_usd" ? "decimal" : "numeric";
      if (field !== "extra_cost_usd") input.min = "1";
      input.max = String(spec.max);
      input.step = spec.step;
      input.required = true;
      input.value = draft.values[field] ?? (field === "extra_turns" ? String(continueIncrementFor(node)) : "");
      input.addEventListener("input", () => { draft.values[field] = input.value; });
      label.append(input);
      return { field, label, input };
    });
    const confirm = markAction(el("button", "btn btn-gold"), "budget-grant");
    confirm.type = "submit";
    setReaderCopy(confirm, null, () => t("memberDetail.budgetGrant.confirm"));
    const row = el("div", "member-budget-fields");
    row.append(...inputs.map(({ label }) => label), confirm);
    form.append(windows, row, error);
    form.addEventListener("submit", async event => {
      event.preventDefault();
      const viewToken = state.token, session = state.sessionGeneration;
      const live = findNode(node.id);
      if (!viewToken || state.sending || !elements.memberActions.contains(form) || state.selectedNodeId !== node.id
        || !live || draftKey(live) !== key || !canGrantBudget(live)
        || budgetGrantFields(live).join() !== fields.join()) return;
      const target = memberTarget(live);
      if (target.expected_created_at === undefined || !Number.isSafeInteger(target.expected_created_at) || target.expected_created_at <= 0) {
        draft.error = t("memberDetail.budgetGrant.conflict");
        syncActionAvailability(live);
        return;
      }
      const window = grantWindowKey(live);
      const grants: Partial<Record<GrantField, number>> = {};
      for (const { field, input } of inputs) draft.values[field] = input.value;
      for (const { field, input } of inputs) {
        const value = input.valueAsNumber;
        const spec = GRANT_FIELDS[field];
        if (!Number.isFinite(value) || value <= 0 || value > spec.max || (spec.step === "1" && !Number.isSafeInteger(value))) {
          draft.error = t(spec.step === "1" ? "memberDetail.budgetGrant.invalidInteger" : "memberDetail.budgetGrant.invalidDecimal",
            { field: t(spec.label), max: spec.max });
          syncActionAvailability(live);
          input.focus();
          return;
        }
        grants[field] = value;
      }
      const current = () => state.token === viewToken && isCurrentMember(live.id, key, session);
      state.sending = true;
      syncActionAvailability(live);
      try {
        const result = await callServerTool("team_ui_member_action", {
          view_token: viewToken, ...target, action: "continue", ...grants,
        });
        if (!current()) return;
        const backendError = payloadOf(result)?.error;
        if (result.isError || backendError !== undefined) {
          const conflict = readRecord(backendError)?.code === "TEAM_CONFLICT";
          draft.error = backendMessage(backendError) || t(conflict ? "memberDetail.budgetGrant.conflict" : "memberDetail.budgetGrant.failed");
        } else {
          // A poll can still return the pre-grant snapshot. Don't re-arm that window.
          draft.acceptedWindow = window;
          if (budgetGrantMount?.signature === signature) budgetGrantMount.form.remove();
          showToast(t("memberDetail.budgetGrant.success"), "ok");
          void runPoll();
        }
      } catch {
        if (current()) draft.error = t("memberDetail.budgetGrant.failed");
      } finally {
        endMemberAction(viewToken, session);
      }
    });
    return { form, signature, windows, error, controls: [...inputs.map(({ input }) => input), confirm] };
  }

  function syncBudgetGrant(node: UiNode, anchor: HTMLElement): void {
    const fields = budgetGrantFields(node);
    const key = draftKey(node);
    const eligible = canGrantBudget(node) && fields.length > 1;
    const acceptedWindow = budgetGrantDrafts.get(key)?.acceptedWindow;
    if (acceptedWindow !== undefined && (!eligible || acceptedWindow !== grantWindowKey(node))) budgetGrantDrafts.delete(key);
    if (!eligible || acceptedWindow === grantWindowKey(node)) {
      budgetGrantMount?.form.remove();
      budgetGrantMount = undefined;
      return;
    }
    const signature = JSON.stringify([key, fields]);
    if (budgetGrantMount?.signature !== signature || !elements.memberActions.contains(budgetGrantMount.form)) {
      budgetGrantMount?.form.remove();
      budgetGrantMount = buildBudgetGrant(node, fields, signature);
      anchor.parentElement?.insertBefore(budgetGrantMount.form, anchor);
    }
    const { windows, error, controls } = budgetGrantMount;
    const amounts: string[] = [];
    const show = (value: number | undefined, format: (n: number) => string) => value === undefined ? "—" : format(value);
    if (node.prompt_tokens_used !== undefined || node.prompt_tokens_limit !== undefined) {
      amounts.push(t("memberDetail.budgetGrant.tokenWindow", {
        used: show(node.prompt_tokens_used, n => n.toLocaleString(getLocale())),
        limit: show(node.prompt_tokens_limit, n => n.toLocaleString(getLocale())),
      }));
    }
    if (node.prompt_cost_used !== undefined || node.prompt_cost_limit !== undefined) {
      amounts.push(t("memberDetail.budgetGrant.costWindow", {
        used: show(node.prompt_cost_used, String), limit: show(node.prompt_cost_limit, String),
      }));
    }
    setText(windows, amounts.join(" · "));
    windows.hidden = amounts.length === 0;
    const message = budgetGrantDrafts.get(key)?.error ?? "";
    setText(error, message);
    error.hidden = message === "";
    for (const control of controls) control.disabled = state.sending;
  }

  /** Prefer the value the runtime reports for this member over the board policy. */
  function continueIncrementFor(node: UiNode): number {
    const own = node.continue_turn_increment;
    if (typeof own === "number" && Number.isFinite(own) && own > 0) return Math.round(own);
    return state.snapshot?.continue_turn_increment ?? 30;
  }

  function continueLabel(increment: number, quick: boolean): string {
    return quick ? t("memberDetail.continueLabel.continueWithTurns", { increment }) : t("memberDetail.continueLabel.continueWithTurns2", { increment });
  }

  function continueButton(node: UiNode, quick = false): HTMLElement {
    const shown = { increment: continueIncrementFor(node), quick, revision: 0 };
    const token = state.token, session = state.sessionGeneration;
    const button = markAction(el("button", quick ? "btn btn-ghost" : "btn btn-gold"), "continue");
    button.type = "button";
    button.textContent = continueLabel(shown.increment, quick);
    let pointerPress: { id: number; revision: number } | undefined;
    let spacePress: number | "cancelled" | undefined;
    let keyActivation: number | "cancelled" | undefined;
    // A retained button can be relabelled between press and native click. Tag
    // the press, not just the click, and leave unpaired accessibility clicks usable.
    button.addEventListener("pointerdown", event => {
      if (event.isPrimary && event.button === 0) pointerPress = { id: event.pointerId, revision: shown.revision };
    });
    button.addEventListener("pointercancel", event => {
      if (pointerPress?.id === event.pointerId) pointerPress = undefined;
    });
    button.addEventListener("keydown", event => {
      if (event.key === "Escape" && spacePress !== undefined) spacePress = "cancelled";
      if (event.key !== " " && event.key !== "Enter") return;
      if (event.repeat) { event.preventDefault(); return; }
      if (event.key === " ") spacePress = shown.revision;
      else keyActivation = shown.revision;
    });
    button.addEventListener("keyup", event => {
      if (event.key !== " ") return;
      keyActivation = spacePress;
      spacePress = undefined;
    });
    button.addEventListener("blur", () => {
      if (spacePress !== undefined) spacePress = "cancelled";
      keyActivation = undefined;
    });
    button.addEventListener("click", event => {
      const fromKey = event?.detail === 0;
      const pressedAt = fromKey ? keyActivation : pointerPress?.revision;
      if (fromKey) keyActivation = undefined;
      else pointerPress = undefined;
      if (pressedAt === "cancelled" || button.disabled || !elements.memberActions.contains(button)
        || state.token !== token || state.sessionGeneration !== session || state.selectedNodeId !== node.id) return;
      if (pressedAt !== undefined && pressedAt !== shown.revision) {
        showToast(t("memberDetail.continueAmountChanged"), "error");
        return;
      }
      void continueBlockedNode(node, shown.increment);
    });
    continueControls.set(button, shown);
    return button;
  }

  function isBlocked(node: UiNode): boolean {
    // On both snapshot paths a same-generation live member cannot receive
    // messages only while blocked. Persisted activity can still say "error".
    return node.state === "blocked" || (node.kind === "external" && state.snapshot?.runtime_connected !== false
      && node.runtime_live === true && node.can_message === false);
  }

  function budgetHint(node: UiNode): string | null {
    const exhausted = node.budget_exhausted ?? [];
    if (exhausted.includes("cost")) {
      if (node.budget_cost_reason === "unmeasurable") return t("memberDetail.budgetHint.copy");
      if (node.budget_cost_reason === "exhausted") return t("memberDetail.budgetHint.copy2");
      return t("memberDetail.budgetHint.copy3");
    }
    if (exhausted.includes("tokens")) return t("memberDetail.budgetHint.copy4");
    return null;
  }

  function resizeComposer(input: HTMLTextAreaElement): void {
    input.style.height = "auto";
    // scrollHeight includes padding, but not the two 1px borders.
    if (input.scrollHeight) input.style.height = input.scrollHeight + 2 + "px";
  }

  function nativeConversationUri(node: UiNode): string | undefined {
    return node.kind !== "external" && node.conversation_id && NATIVE_CONVERSATION_ID.test(node.conversation_id)
      ? "conversation://" + node.conversation_id : undefined;
  }

  // A native binding can change within the lifetime of the same member. Sync
  // only the row so focus and unsent input in the relay composer are untouched.
  function syncNativeConversationLink(node: UiNode): void {
    const mount = nativeLinkMount;
    if (!mount) return;
    const uri = state.statusKind === "none" ? nativeConversationUri(node) : undefined;
    if (mount.link?.uri === uri) return;
    mount.link?.row.remove();
    mount.link = undefined;
    if (!uri) return;

    const row = el("div", "member-quick-row");
    const link = { uri, row };
    mount.link = link;
    const { id } = node;
    const key = draftKey(node), token = state.token, session = state.sessionGeneration;
    const current = () => {
      if (nativeLinkMount !== mount || mount.link !== link || state.destroyed || state.surface !== "member"
        || state.selectedNodeId !== id || state.token !== token || state.sessionGeneration !== session
        || state.statusKind !== "none") return false;
      const live = findNode(id);
      return !!live && draftKey(live) === key && nativeConversationUri(live) === uri;
    };
    const fallback = setReaderCopy(note(""), null, () => t("memberDetail.openNative.manually", { uri }));
    fallback.hidden = true;
    fallback.setAttribute("role", "status");
    const jumpBtn = setReaderCopy(actionButton("", async () => {
      if (!current()) return;
      try {
        if (app?.getHostCapabilities?.()?.openLinks && typeof app.openLink === "function") {
          const result = await app.openLink({ url: uri });
          if (result?.isError !== true) return;
        }
      } catch { /* Offer the URI instead of sending an unnegotiated host message. */ }
      if (!current()) return;
      const copied = await copyText(uri);
      if (!current()) return;
      if (copied) showToast(t("memberDetail.openNative.copied"), "ok");
      else fallback.hidden = false;
    }, "btn btn-ghost"), null, () => t("memberDetail.buildNodeActions.jumpBtn"));
    jumpBtn.dataset.nativeConversation = "true";
    row.append(jumpBtn, fallback);
    mount.wrap.insertBefore(row, mount.composer);
  }

  function buildNodeActions(node: UiNode): HTMLElement {
    nativeLinkMount = undefined;
    const key = draftKey(node);
    const session = state.sessionGeneration;
    const wrap = el("div", "action-section");
    if (state.statusKind !== "none") {
      wrap.append(setReaderCopy(note(""), null, () => t("memberDetail.buildNodeActions.note2")));
      return wrap;
    }
    const external = node.kind === "external";
    const runtimeConnected = state.snapshot?.runtime_connected !== false;
    if (external && !runtimeConnected) {
      wrap.append(setReaderCopy(note(""), null, () => t("memberDetail.buildNodeActions.note3")));
      return wrap;
    }
    if (external && node.can_continue) {
      const row = el("div", "member-quick-row");
      row.append(continueButton(node));
      if (displayBlockReason(node)) row.append(setReaderCopy(chip(""), null, () => displayBlockReason(node)));
      wrap.append(row);
    } else if (external && isBlocked(node) && node.block_reason) {
      const row = el("div", "member-quick-row");
      row.append(setReaderCopy(chip(""), null, () => displayBlockReason(node)));
      if (!canGrantBudget(node)) row.append(setReaderCopy(note(""), null, () => t("memberDetail.buildNodeActions.note4")));
      wrap.append(row);
    }
    if (external) {
      const budgetNote = el("div", "empty-note member-budget-hint");
      budgetNote.hidden = true;
      wrap.append(budgetNote);
    }
    if (external && node.can_switch_model && state.availableModelAliases.length > 0) {
      const switchRow = el("div", "member-quick-row member-switch-row");
      const sel = markAction(el("select", "member-model-select"), "model-select");
      setReaderCopy(sel, "aria-label", () => t("memberDetail.buildNodeActions.setAttribute"));
      const aliases = state.availableModelAliases.map(item => item.alias);
      if (node.model_alias && !aliases.includes(node.model_alias)) aliases.unshift(node.model_alias);
      for (const alias of aliases) {
        const opt = document.createElement("option");
        opt.value = alias;
        opt.textContent = alias;
        opt.selected = alias === node.model_alias;
        sel.append(opt);
      }
      if (node.model_alias) sel.value = node.model_alias;
      const effortSel = markAction(el("select", "member-effort-select"), "effort-select");
      setReaderCopy(effortSel, "aria-label", () => t("memberDetail.effort.label"));
      const efforts = ["", ...MEMBER_TURN_REASONING_EFFORTS, ...(node.reasoning_effort === "minimal" ? ["minimal" as const] : [])] as const;
      for (const effort of efforts) {
        const opt = document.createElement("option");
        opt.value = effort;
        opt.disabled = effort === "minimal";
        opt.selected = effort === (node.reasoning_effort ?? "");
        effortSel.append(setReaderCopy(opt, null, () => t(`memberDetail.effort.${effort || "default"}`)));
      }
      effortSel.value = node.reasoning_effort ?? "";
      const syncSelection = () => {
        const live = findNode(node.id);
        if (live && isCurrentMember(live.id, key, session) && elements.memberActions.contains(switchRow)) syncActionAvailability(live);
      };
      sel.addEventListener("change", syncSelection);
      effortSel.addEventListener("change", syncSelection);
      const applyBtn = markAction(setReaderCopy(actionButton("", () => {
        if (state.selectedNodeId === node.id && isCurrentMember(node.id, key, session)
          && elements.memberActions.contains(applyBtn)) void switchMemberModel(node, sel.value, effortSel.value);
      }, "btn btn-ghost"), null, () => t("memberDetail.effort.apply")), "switch-model");
      switchRow.append(sel, effortSel, applyBtn);
      wrap.append(switchRow);
    }
    if (external && node.can_message) {
      const composer = el("div", "composer");
      const modeRow = el("div", "delivery-modes delivery-switch");
      for (const mode of [
        { value: "follow_up" as const, key: "memberDetail.buildNodeActions.followUp" as const },
        { value: "steering" as const, key: "memberDetail.buildNodeActions.steering" as const },
      ]) {
        const btn = el("button", "delivery-btn mode-btn");
        btn.type = "button";
        setReaderCopy(btn, null, () => t(mode.key));
        btn.setAttribute("aria-pressed", String(state.deliveryMode === mode.value));
        btn.addEventListener("click", () => {
          if (state.deliveryMode === mode.value) return;
          const previous = modeRow.querySelector('[aria-pressed="true"]')?.getBoundingClientRect();
          state.deliveryMode = mode.value;
          for (const sibling of modeRow.querySelectorAll<HTMLButtonElement>(".delivery-btn")) {
            sibling.setAttribute("aria-pressed", String(sibling === btn));
          }
          glideChoice(modeRow, previous);
        });
        modeRow.append(btn);
      }
      const barRow = el("div", "member-bar-row");
      const input = el("textarea", "member-bar-input");
      input.rows = 2;
      input.maxLength = MAX_MESSAGE_LENGTH;
      input.dataset.messageInput = node.id;
      setReaderCopy(input, "placeholder", () => t("memberDetail.buildNodeActions.inputPlaceholder", { label: shortId(node.label) }));
      setReaderCopy(input, "aria-label", () => t("memberDetail.buildNodeActions.setAttribute2", { label: node.label }));
      input.value = state.drafts[key] ?? "";
      input.addEventListener("input", () => {
        if (!isCurrentMember(node.id, key, session)) return;
        writeDraft(state, "direct", key, input.value);
        resizeComposer(input);
      });
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          void sendMessageToNode(node);
        }
      });
      const send = el("button", "btn btn-gold");
      send.type = "button";
      setReaderCopy(send, null, () => t("memberDetail.buildNodeActions.send"));
      markAction(send, "send");
      send.addEventListener("click", () => { void sendMessageToNode(node); });
      barRow.append(input, send);
      if (node.can_continue) barRow.append(continueButton(node, true));
      composer.append(modeRow, barRow);
      wrap.append(composer);
    } else if (external) {
      wrap.append(setReaderCopy(note(""), null, () => t("memberDetail.buildNodeActions.note5")));
    } else {
      const composer = el("div", "composer");
      const barRow = el("div", "member-bar-row");
      const input = el("textarea", "member-bar-input");
      input.rows = 2;
      input.maxLength = MAX_RELAY_LENGTH;
      input.dataset.relayInput = node.id;
      setReaderCopy(input, "placeholder", () => t("memberDetail.buildNodeActions.inputPlaceholder2"));
      setReaderCopy(input, "aria-label", () => t("memberDetail.buildNodeActions.setAttribute3"));
      input.value = state.relayDrafts[key] ?? "";
      input.addEventListener("input", () => {
        if (!isCurrentMember(node.id, key, session)) return;
        writeDraft(state, "relay", key, input.value);
        resizeComposer(input);
      });
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing && canSendHostMessage(app)) {
          event.preventDefault();
          void relayToLead(node);
        }
      });
      const send = el("button", "btn btn-ghost");
      send.type = "button";
      setReaderCopy(send, null, () => t("memberDetail.buildNodeActions.relay"));
      markAction(send, "relay");
      send.addEventListener("click", () => { void relayToLead(node); });
      barRow.append(input, send);
      composer.append(barRow);
      const relayHint = note("");
      relayHint.classList.add("member-relay-hint");
      wrap.append(composer, relayHint);
      nativeLinkMount = { wrap, composer };
    }
    if (external && node.can_kill) {
      const zone = el("div", "danger-zone");
      const hint = el("span", "danger-hint");
      setReaderCopy(hint, null, () => t("memberDetail.buildNodeActions.hintTextContent"));
      const armed = state.killArmedNodeId === node.id;
      const kill = el("button", "btn btn-danger" + (armed ? " is-armed" : ""));
      kill.type = "button";
      setReaderCopy(kill, null, () => armed ? t("memberDetail.buildNodeActions.kill") : t("memberDetail.buildNodeActions.kill2"));
      markAction(kill, "kill");
      kill.addEventListener("click", () => { void requestKill(node); });
      zone.append(kill, hint);
      wrap.append(zone);
    }
    return wrap;
  }

  /**
   * A focused toolbar is not rebuilt (the rebuild would drop the composer draft),
   * but abilities can still expire while the user is focused there. Disable the
   * stale controls in place and refresh the labels that depend on runtime state.
   */
  function syncActionAvailability(node: UiNode): void {
    const controls = elements.memberActions.querySelectorAll<HTMLElement>(`[${MEMBER_ACTION_ATTR}]`);
    const external = node.kind === "external";
    const runtimeConnected = state.snapshot?.runtime_connected !== false;
    const interactive = state.statusKind === "none";
    const canOperate = interactive && external && runtimeConnected;
    // Host relay works even with no external runtime attached.
    const hostRelay = canSendHostMessage(app);
    const canRelay = interactive && (node.kind === "lead" || node.kind === "native") && hostRelay;
    const setDisabled = (action: string, disabled: boolean): void => {
      for (const control of controls) {
        if (control.dataset.memberAction === action) (control as HTMLButtonElement).disabled = disabled;
      }
    };
    const canContinue = canOperate && Boolean(node.can_continue);
    setDisabled("continue", !canContinue || state.sending);
    const canSwitch = canOperate && Boolean(node.can_switch_model) && state.availableModelAliases.length > 0 && !state.sending;
    const sel = elements.memberActions.querySelector<HTMLSelectElement>('[data-member-action="model-select"]');
    const effortSel = elements.memberActions.querySelector<HTMLSelectElement>('[data-member-action="effort-select"]');
    setDisabled("model-select", !canSwitch);
    setDisabled("effort-select", !canSwitch);
    const modelUnchanged = sel?.value === (node.model_alias ?? "");
    const effortUnchanged = effortSel?.value === "" || effortSel?.value === (node.reasoning_effort ?? "");
    setDisabled("switch-model", !canSwitch || !sel?.value || (modelUnchanged && effortUnchanged));
    setDisabled("send", !canOperate || !node.can_message || state.sending);
    setDisabled("relay", !canRelay || state.relaySending);
    setDisabled("kill", !canOperate || !node.can_kill);
    const relayHint = elements.memberActions.querySelector<HTMLElement>(".member-relay-hint");
    if (relayHint) setReaderCopy(relayHint, null, () => hostRelay
      ? t("memberDetail.syncActionAvailability.setText")
      : t("memberDetail.syncActionAvailability.setText2", { hostUnavailableMessage: hostMessageUnavailable() }));
    const budgetNote = elements.memberActions.querySelector<HTMLElement>(".member-budget-hint");
    if (budgetNote) {
      syncBudgetGrant(node, budgetNote);
      const hint = canOperate && node.runtime_live !== false && (isBlocked(node) || node.can_continue)
        ? budgetHint(node) : null;
      setText(budgetNote, hint ?? "");
      budgetNote.hidden = hint === null;
    } else {
      budgetGrantMount = undefined;
    }
    const increment = continueIncrementFor(node);
    const armed = state.killArmedNodeId === node.id;
    for (const control of controls) {
      const action = control.dataset.memberAction;
      const shown = continueControls.get(control);
      if (shown && (!canContinue || shown.increment !== increment)) shown.revision++;
      if (shown && shown.increment !== increment) {
        shown.increment = increment;
        control.textContent = continueLabel(increment, shown.quick);
      }
      if (action === "kill") {
        setReaderCopy(control, null, () => armed ? t("memberDetail.buildNodeActions.kill") : t("memberDetail.buildNodeActions.kill2"));
        control.classList.toggle("is-armed", armed);
      }
    }
  }

  function disposeTranscript(): void {
    previewPayload = undefined;
    previewRequest?.abort();
    previewRequest = null;
    content.replaceChildren();
    memberTranscript?.view.destroy();
    memberTranscript = null;
  }

  function paintPreview(): void {
    const latest = renderTranscriptPreview(previewPayload);
    content.replaceChildren(latest.textContent ? latest : setReaderCopy(note(""), null, () => t("memberDetail.refreshPreview.note")));
  }

  async function refreshPreview(node: UiNode, token: string): Promise<void> {
    if (previewRequest || document.hidden || state.statusKind !== "none") return;
    const request = new AbortController();
    previewRequest = request;
    const key = draftKey(node), session = state.sessionGeneration;
    const active = () => previewRequest === request && !state.destroyed && state.surface === "member"
      && state.selectedNodeId === node.id && state.token === token && state.statusKind === "none"
      && isCurrentMember(node.id, key, session);
    try {
      const result = await callServerTool("team_ui_member_transcript", {
        view_token: token, member_id: node.id, tail: true, limit: 6,
      }, { signal: request.signal, timeout: 15_000 });
      if (!active()) return;
      if (result.isError) throw new Error("transcript_unavailable");
      previewPayload = payloadOf(result) ?? undefined;
      paintPreview();
    } catch {
      if (active()) {
        previewPayload = undefined;
        content.replaceChildren(setReaderCopy(note(""), null, () => t("memberDetail.refreshPreview.note2")));
      }
    } finally {
      if (previewRequest === request) previewRequest = null;
    }
  }

  // Only bind explicit task owners, never infer a merge target from a display label.
  // This block is separate from the composer so a preference change preserves unsent input.
  let manualSignature = "";
  function syncMemberWorktree(): void {
    const node = findNode(state.selectedNodeId);
    const tasks = state.showManualWorktreeMerge && node?.kind === "external"
      ? node.task_ids.map(findTask).filter((task): task is UiTask => task?.owner === node.id) : [];
    const scopeKey = JSON.stringify([state.workspaceRoot ?? "", state.boardId, state.sessionGeneration ?? 0]);
    const selectionKey = scopeKey + ":" + (node?.id ?? "");
    const preferred = worktreeSelection.get(selectionKey) ?? null;
    const picked = pickWorktreeSelection(tasks, preferred);
    // A task revision bump changes the confirmation target; re-sync immediately so an
    // armed merge button is disarmed by the worktree toolbar's own freshness check.
    const key = JSON.stringify([state.workspaceRoot ?? "", state.boardId, state.sessionGeneration ?? 0, node?.id, tasks.map(task => [task.id, task.revision, task.subject]), picked.taskId]);
    if (key === manualSignature) return;
    const focused = document.activeElement;
    const selectHadFocus = focused instanceof HTMLElement && focused.matches(".member-worktree select")
      && elements.memberActions.contains(focused);
    manualSignature = key;
    const host = elements.memberActions;
    host.querySelector(".member-worktree")?.remove();
    const first = picked.taskId === null ? undefined : tasks.find(task => task.id === picked.taskId);
    if (!first) { worktreeSelection.delete(selectionKey); return; }
    worktreeSelection.set(selectionKey, first.id);
    const controls = createManualWorktreeControls(ctx, first);
    if (!controls) return;
    const group = el("div", "member-worktree");
    if (tasks.length > 1) {
      const select = el("select", "member-model-select");
      setReaderCopy(select, "aria-label", () => t("memberDetail.syncMemberWorktree.setAttribute"));
      for (const task of tasks) {
        const option = el("option");
        option.value = task.id;
        option.textContent = shortId(task.id) + " · " + task.subject;
        option.selected = task.id === first.id;
        select.append(option);
      }
      select.addEventListener("change", () => {
        const task = tasks.find(candidate => candidate.id === select.value);
        if (!task || task.owner !== node?.id) return;
        worktreeSelection.set(selectionKey, task.id);
        const next = createManualWorktreeControls(ctx, task);
        group.replaceChildren(select, ...next ? [next] : []);
      });
      group.append(select);
    }
    group.append(controls);
    host.append(group);
    if (selectHadFocus) group.querySelector("select")?.focus({ preventScroll: true });
  }

  function closeMember(): void {
    manualSignature = "";
    worktree = undefined;
    nativeLinkMount = undefined;
    budgetGrantMount = undefined;
    resetKillArm();
    resetDetailAvatar();
    disposeTranscript();
    renderedActionSignature = "";
    renderedActionNodeId = "";
    clearHeadMeta();
    metricsKey = "";
    metrics.replaceChildren();
    elements.memberActions.replaceChildren();
    elements.memberBody.replaceChildren();
  }

  // Reuse the same element through snapshot updates. Stale replies only touch a detached node.
  let worktree: { id: string; token: string; label: HTMLElement } | undefined;
  function appendWorktree(overview: HTMLElement, node: UiNode): void {
    const token = state.token;
    if (node.kind !== "external" || !token || !state.snapshot?.runtime_connected) {
      worktree = undefined;
      return;
    }
    if (worktree?.id !== node.id || worktree.token !== token) {
      const label = el("div", "worktree-path");
      label.hidden = true;
      worktree = { id: node.id, token, label };
      void callServerTool("team_ui_worktree_check", { view_token: token, member_id: node.id, path_only: true })
        .then(result => {
          if (result.isError || worktree?.label !== label) return;
          const path = readString(payloadOf(result)?.worktree_path);
          if (path) { label.textContent = "Worktree · " + path; label.hidden = false; }
        }).catch(() => { /* Older or disconnected hosts may not report a worktree. */ });
    }
    overview.append(worktree.label);
  }

  let metricsKey = "", headMetaKey = "";

  function clearHeadMeta(): void {
    headMetaKey = "";
    headMeta.replaceChildren();
    headMeta.hidden = true;
  }

  function updateHeadMeta(node: UiNode, locale: string, runtimeConnected: boolean, force: boolean): void {
    const modelName = expanded && node.model_alias && node.model_name !== node.model_alias && node.model_name !== node.label
      ? node.model_name : undefined;
    const blockReason = displayBlockReason(node);
    const effort = node.kind === "external" ? node.reasoning_effort : undefined;
    const key = JSON.stringify([locale, node.kind, modelName, node.protocol, node.read_only, blockReason, effort,
      expanded ? node.updated_at : null, node.kind === "external" ? [node.turns_used, node.max_turns,
        runtimeConnected ? node.turn_count : null] : null]);
    if (!force && key === headMetaKey) return;
    const meta = el("div", "detail-meta");
    meta.append(setReaderCopy(chip(""), null, () => KIND_LABEL[node.kind]));
    if (modelName) meta.append(chip(modelName));
    if (node.protocol) meta.append(chip(node.protocol));
    if (effort) meta.append(setReaderCopy(chip(""), null, () => t("memberDetail.effort.current", { effort: t(`memberDetail.effort.${effort}`) })));
    if (node.read_only) meta.append(setReaderCopy(chip(""), null, () => t("memberDetail.updateMetrics.chip")));
    if (blockReason) {
      const reason = () => blockReason;
      const badge = setReaderCopy(chip(""), null, reason);
      meta.append(setReaderCopy(badge, "title", reason));
    }
    if (expanded && node.updated_at) meta.append(setReaderCopy(chip(""), null, () => t("memberDetail.updateMetrics.chip2", { time: formatLogTime(node.updated_at ?? "") })));
    headMeta.replaceChildren(meta);
    headMeta.hidden = false;
    if (node.kind === "external") {
      const turns = el("div", "member-turns");
      const { turns_used: used, max_turns: limit } = node;
      turns.append(setReaderCopy(chip(""), null, () => t("memberDetail.updateMetrics.chip3", { used: used ?? "—", limit: limit ?? "—" })));
      if (used !== undefined && limit !== undefined && limit > 0) {
        const progress = el("progress", "member-turn-progress");
        setReaderCopy(progress, "aria-label", () => t("memberDetail.updateMetrics.setAttribute"));
        progress.max = limit;
        progress.value = Math.min(limit, used);
        turns.append(progress);
      }
      turns.append(setReaderCopy(chip(""), null, () => t("memberDetail.updateMetrics.chip4", { totalTurns: runtimeConnected ? node.turn_count ?? "—" : "—" })));
      headMeta.append(turns);
    }
    headMetaKey = key;
  }

  function selectLatestMetricTask(taskId: string): void {
    const task = findTask(taskId);
    if (task) selectTask(task);
  }

  function updateMetrics(node: UiNode, force: boolean, restoreFocus: boolean): void {
    const locale = getLocale();
    const runtimeConnected = state.snapshot?.runtime_connected !== false;
    updateHeadMeta(node, locale, runtimeConnected, force);
    const blocked = isBlocked(node);
    const failed = node.state === "error" && !blocked;
    const recoveryReason = blocked || failed ? extractNodeErrorSummary(node) : "";
    const live = runtimeConnected ? node.runtime_live ?? (node.can_continue || node.can_switch_model ? true : undefined) : undefined;
    const jumps = blocked || failed ? node.task_ids.slice(0, 2).filter(id => findTask(id)) : [];
    const current = expanded ? undefined : node.task_ids.find(id => findTask(id)?.status === "in_progress") ?? node.task_ids[0];
    const tasks = (expanded ? node.task_ids : current ? [current] : []).map(id => [id, findTask(id)] as const);
    const logs = expanded ? node.logs.map(log => [log.at, log.state,
      resolveBackendText((log as typeof log & { label_i18n?: unknown }).label_i18n, log.label), log.tool ?? ""] as const) : [];
    const continuation = node.kind === "external" ? continuationExplanation(node, runtimeConnected) : [];
    const usage = node.usage;
    const showWorktree = node.kind === "external" && Boolean(state.token && state.snapshot?.runtime_connected);
    const key = JSON.stringify([locale, expanded, node.kind, blocked, failed, recoveryReason,
      blocked || failed ? [node.can_message, node.can_continue, live, jumps] : null, showWorktree, continuation,
      usage && [usage.input_tokens, usage.output_tokens, usage.cache_read_tokens, usage.cache_write_tokens, node.cost_usd, node.cost_partial],
      node.task_ids.length, tasks.map(([id, task]) => [id, task?.subject, task?.status]), logs]);
    if (!force && key === metricsKey && (!showWorktree || worktree?.token === state.token)) return;
    metricsKey = key;
    const active = document.activeElement;
    const focusKey = restoreFocus && active instanceof HTMLElement && metrics.contains(active) ? active.dataset.metricKey : null;
    metrics.replaceChildren();
    if (blocked || failed) {
      const recovery = el("div", "member-recovery-banner");
      recovery.dataset.tone = failed ? "error" : "warn";
      const rTitle = el("div", "member-recovery-title");
      setReaderCopy(rTitle, null, () => failed ? t("memberDetail.updateMetrics.rTitleTextContent") : t("memberDetail.updateMetrics.rTitleTextContent2"));
      const rDetail = el("div", "member-recovery-detail");
      setReaderCopy(rDetail, null, () => recoveryReason
        || (failed
          ? t("memberDetail.updateMetrics.rDetailTextContent")
          : node.can_message ? t("memberDetail.updateMetrics.rDetailTextContent2")
            : t("memberDetail.updateMetrics.rDetailTextContent3")));
      recovery.append(rTitle, rDetail);
      const rActions = el("div", "member-recovery-actions");
      if (node.can_message) {
        const focusInput = setReaderCopy(actionButton("", () => {
          const input = elements.memberActions.querySelector<HTMLElement>("textarea, input[type='text']");
          input?.focus();
        }, "btn btn-gold"), null, () => t("memberDetail.updateMetrics.focusInput"));
        focusInput.dataset.metricKey = "compose";
        rActions.append(focusInput);
      } else if (node.kind === "external") {
        const hint = el("div", "member-recovery-hint");
        if (live === true) {
          setReaderCopy(hint, null, () => node.can_continue
            ? t("memberDetail.updateMetrics.hintTextContent")
            : t("memberDetail.updateMetrics.hintTextContent2"));
        } else if (live === false) {
          setReaderCopy(hint, null, () => t("memberDetail.updateMetrics.hintTextContent3"));
        } else {
          setReaderCopy(hint, null, () => t("memberDetail.updateMetrics.hintTextContent4"));
        }
        recovery.append(hint);
        const back = setReaderCopy(actionButton("", () => setSurface("main"), "btn btn-ghost"), null, () => t("drawer.detailClose.closeTitle2"));
        back.dataset.metricKey = "back";
        rActions.append(back);
      }
      for (const taskId of jumps) {
        const jump = setReaderCopy(actionButton("", () => selectLatestMetricTask(taskId), "btn btn-ghost"), null, () => t("memberDetail.updateMetrics.jump", { taskId: shortId(taskId) }));
        jump.dataset.metricKey = "jump:" + taskId;
        rActions.append(jump);
      }
      if (rActions.childElementCount > 0) recovery.append(rActions);
      metrics.append(recovery);
    }
    appendWorktree(metrics, node);
    for (const text of continuation) {
      const explanation = el("div", "settings-note");
      explanation.textContent = text;
      metrics.append(explanation);
    }
    const usageSection = readerSection(() => t("memberDetail.updateMetrics.usageSection"));
    if (node.usage) {
      const bars = el("div", "token-bars");
      setReaderCopy(bars, "title", () => t("memberDetail.updateMetrics.barsTitle"));
      const inTok = node.usage.input_tokens;
      const outTok = node.usage.output_tokens;
      const maxTok = Math.max(inTok, outTok, 1);
      const total = inTok + outTok + (node.usage.cache_read_tokens ?? 0) + (node.usage.cache_write_tokens ?? 0);
      // The bars compare IN and OUT only; total usage also includes cache reads and writes.
      const denom = Math.max(inTok + outTok, 1);
      const inPct = Math.round((inTok / denom) * 100) + "%";
      const outPct = Math.round((outTok / denom) * 100) + "%";
      bars.append(
        tokenRow("IN", inTok, false, inTok / maxTok, inPct),
        tokenRow("OUT", outTok, true, outTok / maxTok, outPct),
      );
      usageSection.append(bars);
      const cost = effectiveCostUsd(total, node.cost_usd);
      const summary = el("div", "settings-note");
      const price = cost === null ? t("chrome.stats.unknownCost")
        : node.cost_partial ? t("memberDetail.updateMetrics.price", { cost: formatUsd(cost) }) : formatUsd(cost);
      setReaderCopy(summary, null, () => t("memberDetail.updateMetrics.summaryTextContent", { tokenCount: compactTokens(total), costSuffix: (price ? " · " + price : "") }));
      usageSection.append(summary);
      const cache = cacheMetrics(node.usage.cache_read_tokens, inTok);
      if (cache) {
        const bar = el("progress", "cache-rate");
        setReaderCopy(bar, "aria-label", () => t("memberDetail.updateMetrics.setAttribute2"));
        bar.value = cache.rate;
        usageSection.append(setReaderCopy(note(""), null, () => t("memberDetail.updateMetrics.note", { hitRate: cache.hitRate, read: cache.read })), bar);
      }
      const cacheWrite = node.usage.cache_write_tokens ?? 0;
      if (cacheWrite > 0) usageSection.append(setReaderCopy(note(""), null, () => t("memberDetail.updateMetrics.note2", { tokenCount: compactTokens(cacheWrite) })));
    } else {
      usageSection.append(setReaderCopy(note(""), null, () => t("memberDetail.updateMetrics.note3")));
    }
    metrics.append(usageSection);
    const taskSection = readerSection(() => expanded ? t("memberDetail.updateMetrics.taskSection") : t("memberDetail.updateMetrics.taskSection2"), () => t("common.itemCount", { count: String(node.task_ids.length) }));
    if (node.task_ids.length > 0) {
      const chips = el("div", "task-chips");
      for (const [taskId, task] of tasks) {
        const chipEl = el("button", "task-chip");
        chipEl.type = "button";
        chipEl.dataset.metricKey = "task:" + taskId;
        chipEl.dataset.status = task ? task.status : "pending";
        const idSpan = el("span", "chip-id");
        idSpan.textContent = shortId(taskId);
        const subjectSpan = el("span", "chip-subject");
        setReaderCopy(subjectSpan, null, () => task ? task.subject : t("drawer.buildTaskDetail.subjectSpanTextContent", { taskId: shortId(taskId) }));
        chipEl.append(idSpan, subjectSpan);
        chipEl.disabled = !task;
        chipEl.addEventListener("click", () => selectLatestMetricTask(taskId));
        chips.append(chipEl);
      }
      taskSection.append(chips);
    } else {
      taskSection.append(setReaderCopy(note(""), null, () => t("memberDetail.updateMetrics.note4")));
    }
    metrics.append(taskSection);
    if (expanded) {
      const logSection = readerSection(() => t("memberDetail.updateMetrics.logSection"), () => t("memberDetail.updateMetrics.logSection2"));
      if (logs.length > 0) {
        const list = el("div", "log-list");
        for (const [at, activity, labelText, toolName] of logs) {
          const row = el("div", "log-row");
          const time = el("span", "log-time");
          time.textContent = formatDateTime(Date.parse(at), { hour: "2-digit", minute: "2-digit", second: "2-digit" });
          const dot = el("span", "log-state");
          dot.dataset.state = activity;
          const label = el("span", "log-label");
          label.textContent = labelText;
          const tool = el("span", "log-tool");
          tool.textContent = toolName;
          row.append(time, dot, label, tool);
          list.append(row);
        }
        logSection.append(list);
      } else {
        logSection.append(setReaderCopy(note(""), null, () => t("memberDetail.updateMetrics.note5")));
      }
      metrics.append(logSection);
    }
    if (focusKey) {
      const target = [...metrics.querySelectorAll("button")].find(b => b.dataset.metricKey === focusKey && !b.disabled);
      (target ?? toggle).focus({ preventScroll: true });
    }
  }

  function updateMemberTabsUi(hasTranscript: boolean): void {
    for (const button of elements.memberTabs) {
      const tab = button.dataset.memberTab as TranscriptTab;
      if (!hasTranscript && tab === "conversation") {
        button.hidden = true;
        button.setAttribute("aria-selected", "false");
      } else {
        button.hidden = false;
        button.setAttribute("aria-selected", String(state.memberTab === tab));
      }
    }
    state.liquidGlass?.syncPill(elements.memberTabsGroup);
  }

  function renderMemberView(force = false, localeOnly = false): void {
    if (state.surface !== "member") return;
    const node = findNode(state.selectedNodeId);
    if (!node) {
      clearHeadMeta();
      setSurface("main");
      return;
    }
    elements.memberMini.hidden = false;
    elements.memberStatus.hidden = false;
    if (elements.memberShell.hidden) {
      const source = [...elements.graphCanvas.querySelectorAll<HTMLElement>(".node")]
        .find(card => card.dataset.nodeId === node.id) ?? null;
      openSharedTransition(ctx, elements.memberShell, elements.viewMember, source);
    }
    const wasExpanded = expanded;
    expanded = state.readingExpanded;
    updateReadingToggle(toggle, state.readingExpanded);
    setText(elements.memberName, node.label);
    const modelText = node.model_alias ?? node.model_name ?? KIND_LABEL[node.kind];
    setReaderCopy(elements.memberModel, null, null);
    setText(elements.memberModel, modelText);
    elements.memberModel.hidden = modelText === node.label;
    elements.memberModel.title = modelText;
    elements.memberStatus.dataset.state = node.state;
    setText(elements.memberStatusLabel, STATE_LABEL[node.state]);
    const hasTranscript = node.kind === "external" && Boolean(state.token);
    const sameNode = renderedActionNodeId === node.id && renderedActionGeneration === node.created_at
      && memberAvatar?.token === state.token && renderedSession === state.sessionGeneration;
    if (renderedSession !== state.sessionGeneration) budgetGrantDrafts.clear();
    if (!sameNode) {
      // Remove only superseded generations of this ID, never unrelated drafts.
      const key = draftKey(node);
      for (const stored of budgetGrantDrafts.keys()) {
        if (stored !== key && (stored === node.id || stored.startsWith(node.id + "\u0000"))) budgetGrantDrafts.delete(stored);
      }
      for (const map of [state.drafts, state.draftVersions, state.relayDrafts, state.relayDraftVersions]) {
        for (const stored of Object.keys(map ?? {})) {
          if (stored !== key && (stored === node.id || stored.startsWith(node.id + "\u0000"))) delete map[stored];
        }
      }
      resetKillArm();
      resetDetailAvatar();
      disposeTranscript();
      worktree = undefined;
      overview.scrollTop = 0;
      elements.memberBody.replaceChildren(overview);
    }
    if (!expanded || !hasTranscript) state.memberTab = "overview";
    else if (!sameNode || !wasExpanded) state.memberTab = "conversation";
    elements.viewMember.classList.toggle("member-reading", expanded && hasTranscript);
    elements.memberTabsGroup.hidden = !hasTranscript;
    updateMemberTabsUi(hasTranscript);

    updateDetailAvatar(node);
    updateMetrics(node, force || !sameNode, sameNode);
    elements.memberActions.hidden = false;
    // Keep the board identity local to this view, never in an element attribute.
    const actionSignature = JSON.stringify([
      state.token, node.id, node.created_at, node.kind, isBlocked(node), node.block_reason,
      (node as UiNode & { reason_i18n?: unknown; block_reason_i18n?: unknown }).reason_i18n,
      (node as UiNode & { block_reason_i18n?: unknown }).block_reason_i18n, node.can_message, node.can_kill, node.can_continue,
      node.can_switch_model, node.model_alias, node.reasoning_effort, state.killArmedNodeId, state.statusKind, state.availableModelAliases,
      state.snapshot?.runtime_connected, state.snapshot?.continue_turn_increment,
      node.continue_turn_increment, node.budget_exhausted, node.budget_cost_reason,
    ]);
    const activeEl = document.activeElement;
    const preserveActions = !force && sameNode && (localeOnly || expanded !== wasExpanded
      || (activeEl instanceof HTMLElement && elements.memberActions.contains(activeEl)));
    const rebuild = !sameNode || (!preserveActions && renderedActionSignature !== actionSignature);
    if (rebuild) {
      renderedActionSignature = actionSignature;
      renderedActionNodeId = node.id;
      renderedActionGeneration = node.created_at;
      renderedSession = state.sessionGeneration;
      elements.memberActions.replaceChildren(buildNodeActions(node));
      manualSignature = "";
    } else if (preserveActions && renderedActionSignature !== actionSignature) {
      // Update existing controls now; rebuild any missing controls once focus leaves.
      renderedActionSignature = "";
    }
    syncNativeConversationLink(node);
    syncActionAvailability(node);
    syncMemberWorktree();
    if (rebuild || expanded !== wasExpanded) {
      const composer = elements.memberActions.querySelector<HTMLTextAreaElement>("textarea");
      if (composer) resizeComposer(composer);
    }

    const token = state.token;
    preview.hidden = expanded;
    full.hidden = !hasTranscript;
    if (!hasTranscript || !token) {
      disposeTranscript();
      const latest = node.logs.at(-1);
      if (!expanded) content.append(latest
        ? createMarkdownElement([latest.tool, resolveBackendText((latest as typeof latest & { label_i18n?: unknown }).label_i18n, latest.label)].filter(Boolean).join(" · "), { compact: true, maxChars: 240 })
        : setReaderCopy(note(""), null, () => t("memberDetail.renderMemberView.note")));
      return;
    }
    if (!expanded) {
      if (memberTranscript) disposeTranscript();
      if (!content.childElementCount) content.append(setReaderCopy(note(""), null, () => t("memberDetail.renderMemberView.note2")));
      if (localeOnly) { if (previewPayload !== undefined) paintPreview(); }
      else void refreshPreview(node, token);
      return;
    }
    const existing = memberTranscript;
    if (existing?.id === node.id && existing.token === token) {
      if (localeOnly) existing.view.refreshLocale();
      else if (state.statusKind === "none") void existing.view.refresh();
      return;
    }
    disposeTranscript();
    const key = draftKey(node), session = state.sessionGeneration;
    const view = createTranscriptView({
      label: node.label,
      // The host keeps the member rail mounted alongside both transcript tabs.
      overview: el("div", "member-transcript-summary"),
      hideTabBar: true,
      onTabChange: (tab) => {
        state.memberTab = tab;
        updateMemberTabsUi(true);
      },
      active: () => !state.destroyed && state.surface === "member" && state.selectedNodeId === node.id
        && state.token === token && isCurrentMember(node.id, key, session),
      load: async (request) => {
        const args: Record<string, unknown> = { view_token: token, member_id: node.id, limit: request.limit };
        if (request.mode === "tail") args.tail = true;
        else if (request.mode === "before" && request.beforeIndex !== undefined) args.before_index = request.beforeIndex;
        else if (request.mode === "after" && request.afterIndex !== undefined) args.after_index = request.afterIndex;
        const result = await callServerTool("team_ui_member_transcript", args, {
          ...(request.signal ? { signal: request.signal } : {}),
          timeout: 15_000,
        });
        if (result.isError) throw new Error("transcript_unavailable");
        return payloadOf(result);
      },
    });
    memberTranscript = { id: node.id, token, view };
    view.setTab?.(state.memberTab);
    elements.memberBody.append(view.element);
    if (state.statusKind === "none") void view.refresh();
  }

  function resetKillArm(): void {
    if (killTimer !== null) {
      window.clearTimeout(killTimer);
      killTimer = null;
    }
    state.killArmedNodeId = null;
    state.killArmedUntil = 0;
  }

  function syncComposerDraft(channel?: "direct" | "relay", key?: string): void {
    if (state.surface !== "member") return;
    const selected = findNode(state.selectedNodeId);
    if (!selected) return;
    const selectedKey = draftKey(selected);
    const selectedChannel = selected.kind === "external" ? "direct" : "relay";
    if ((key !== undefined && key !== selectedKey) || (channel !== undefined && channel !== selectedChannel)) return;
    const selector = selectedChannel === "direct" ? "textarea[data-message-input]" : "textarea[data-relay-input]";
    const input = elements.memberActions.querySelector<HTMLTextAreaElement>(selector);
    if (!input) return;
    const next = (selectedChannel === "direct" ? state.drafts[selectedKey] : state.relayDrafts[selectedKey]) ?? "";
    if (next === input.value) return;
    input.value = next;
    if (!next) input.style.height = "auto";
    else resizeComposer(input);
  }

  function syncComposerAfterSettlement(channel: "direct" | "relay", key: string, settlement: PendingDraftSettlement): void {
    if (settlement.clearedLive || settlement.restoredLive) syncComposerDraft(channel, key);
  }

  async function sendMessageToNode(node: UiNode): Promise<void> {
    const token = state.token;
    if (state.destroyed || !token || state.statusKind !== "none" || state.sending || node.kind !== "external" || !node.can_message) return;
    // A stale toolbar may survive a focused re-render; re-check the live node
    // before the optimistic banner moves the draft into a send.
    const live = findNode(node.id);
    if (!live || live.kind !== "external" || live.created_at !== node.created_at || !live.can_message) {
      showToast(t("memberDetail.sendMessageToNode.showToast"), "error");
      return;
    }
    const key = draftKey(node);
    const original = state.drafts[key] ?? "";
    const draft = original.trim();
    if (draft === "") {
      showToast(t("memberDetail.sendMessageToNode.showToast2"), "error");
      return;
    }
    if (draft.length > MAX_MESSAGE_LENGTH) {
      showToast(t("memberDetail.sendMessageToNode.showToast3", { maxCharacters: MAX_MESSAGE_LENGTH }), "error");
      return;
    }
    const version = state.selectionVersion;
    const draftVersions = state.draftVersions;
    const session = state.sessionGeneration;
    const sameBoard = () => state.token === token && state.sessionGeneration === session && state.draftVersions === draftVersions;
    const sameMember = () => sameBoard() && isCurrentMember(node.id, key, session);
    const optimisticClear = state.surface === "member" && state.selectedNodeId === node.id;
    if (optimisticClear) state.drafts[key] = "";
    const pendingDraft = registerPendingDraft(state, {
      boardKey: boardDraftKey(state.workspaceRoot, state.boardId, token),
      channel: "direct", memberKey: key, original, expectedVersion: draftVersions[key] ?? 0,
    });
    state.sending = true;
    // Optimistic message banner in #view-member so the user sees immediate confirmation.
    let optimisticEl: HTMLElement | null = null;
    if (optimisticClear) {
      optimisticEl = el("div", "member-optimistic-banner");
      const msgText = el("span");
      msgText.textContent = draft;
      const tag = el("span", "member-optimistic-tag");
      setReaderCopy(tag, null, () => t("memberDetail.sendMessageToNode.tagTextContent"));
      optimisticEl.append(msgText, tag);
      elements.memberBody.append(optimisticEl);
      const activeInput = elements.memberActions.querySelector<HTMLTextAreaElement>("textarea[data-message-input]");
      if (activeInput) { activeInput.value = ""; activeInput.style.height = "auto"; }
    }
    let sentOk = false;
    try {
      const result = await callServerTool("team_ui_member_action", {
        view_token: token, ...memberTarget(live), action: "message", message: draft, delivery: state.deliveryMode,
      });
      sentOk = !result.isError;
      if (state.destroyed || !sameMember()) return;
      if (result.isError) {
        optimisticEl?.remove();
        showToast(t("memberDetail.sendMessageToNode.showToast4"), "error");
      } else {
        if (optimisticEl) {
          const tag = optimisticEl.querySelector<HTMLElement>(".member-optimistic-tag");
          if (tag) setReaderCopy(tag, null, () => t("memberDetail.sendMessageToNode.tagTextContent2"));
          window.setTimeout(() => {
            if (!state.destroyed) optimisticEl?.remove();
          }, 2200);
        }
        if (version === state.selectionVersion && state.selectedNodeId === node.id) {
          void memberTranscript?.view.refresh();
        }
        showToast(state.deliveryMode === "steering" ? t("memberDetail.sendMessageToNode.showToast5") : t("memberDetail.sendMessageToNode.showToast6"), "ok");
      }
    } catch {
      if (!state.destroyed) {
        optimisticEl?.remove();
        if (sameMember()) showToast(t("memberDetail.sendMessageToNode.showToast4"), "error");
      }
    } finally {
      if (!state.destroyed) {
        // Switching boards can park the send or reinstall its draft in fresh maps.
        // Only teardown skips settlement entirely.
        const restoredSession = state.draftVersions !== draftVersions && (!state.snapshot || isCurrentMember(node.id, key, state.sessionGeneration));
        const settlement = settlePendingDraft(state, pendingDraft, sentOk, sameMember() || restoredSession);
        syncComposerAfterSettlement("direct", key, settlement);
        if (sameBoard()) {
          state.sending = false;
          const selected = findNode(state.selectedNodeId);
          if (state.surface === "member" && selected) syncActionAvailability(selected);
        }
      }
    }
  }

  async function relayToLead(node: UiNode): Promise<void> {
    if (state.destroyed || state.statusKind !== "none" || state.relaySending) return;
    const live = findNode(node.id);
    if (!live || live.kind === "external" || live.created_at !== node.created_at) return;
    if (!canSendHostMessage(app)) return;
    const token = state.token;
    if (!token) return;
    const key = draftKey(node);
    const original = state.relayDrafts[key] ?? "";
    const draft = original.trim();
    if (draft === "") {
      showToast(t("memberDetail.relayToLead.showToast"), "error");
      return;
    }
    const draftVersions = state.relayDraftVersions;
    const session = state.sessionGeneration;
    const sameBoard = () => state.token === token && state.sessionGeneration === session && state.relayDraftVersions === draftVersions;
    const sameMember = () => sameBoard() && isCurrentMember(node.id, key, session);
    const pendingRelay = registerPendingDraft(state, {
      boardKey: boardDraftKey(state.workspaceRoot, state.boardId, token),
      channel: "relay", memberKey: key, original, expectedVersion: draftVersions[key] ?? 0,
    });
    state.relaySending = true;
    syncActionAvailability(node);
    let sentOk = false;
    try {
      const text = t("memberDetail.relayPrompt", { member: node.label, draft: draft.slice(0, MAX_RELAY_LENGTH) });
      if (!await deliverHostMessage(app, text)) throw new Error("unavailable");
      sentOk = true;
      if (state.destroyed || !sameMember()) return;
      showToast(t("memberDetail.relayToLead.showToast2"), "ok");
    } catch {
      if (!state.destroyed && sameMember()) showToast(t("memberDetail.relayToLead.showToast3"), "error");
    } finally {
      if (!state.destroyed) {
        const restoredSession = state.relayDraftVersions !== draftVersions && (!state.snapshot || isCurrentMember(node.id, key, state.sessionGeneration));
        const settlement = settlePendingDraft(state, pendingRelay, sentOk, sameMember() || restoredSession);
        syncComposerAfterSettlement("relay", key, settlement);
        if (sameBoard()) {
          state.relaySending = false;
          const selected = findNode(state.selectedNodeId);
          if (state.surface === "member" && selected) syncActionAvailability(selected);
        }
      }
    }
  }

  async function requestKill(node: UiNode): Promise<void> {
    const token = state.token;
    if (!token || state.statusKind !== "none" || node.kind !== "external" || !node.can_kill) return;
    const live = findNode(node.id);
    if (!live || live.kind !== "external" || live.created_at !== node.created_at || !live.can_kill) {
      resetKillArm();
      showToast(t("memberDetail.requestKill.showToast"), "error");
      return;
    }
    const now = Date.now();
    if (state.killArmedNodeId !== node.id || now > state.killArmedUntil) {
      state.killArmedNodeId = node.id;
      state.killArmedUntil = now + KILL_ARM_MS;
      if (killTimer !== null) window.clearTimeout(killTimer);
      killTimer = window.setTimeout(() => {
        killTimer = null;
        resetKillArm();
        if (state.selectedNodeId === node.id) renderMemberView(true);
      }, KILL_ARM_MS + 40);
      renderMemberView(true);
      return;
    }
    resetKillArm();
    const key = draftKey(live), session = state.sessionGeneration;
    const current = () => state.token === token && isCurrentMember(live.id, key, session);
    try {
      const result = await callServerTool("team_ui_member_action", {
        view_token: token, ...memberTarget(live), action: "kill",
      });
      if (!current()) return;
      if (result.isError) showToast(t("memberDetail.requestKill.showToast2"), "error");
      else showToast(t("memberDetail.requestKill.showToast3"), "ok");
    } catch {
      if (current()) showToast(t("memberDetail.requestKill.showToast2"), "error");
    }
    if (current() && state.selectedNodeId === node.id) {
      if (state.surface === "member") renderMemberView(true);
    }
  }

  elements.memberBack.addEventListener("click", () => setSurface("main"));
  for (const button of elements.memberTabs) {
    button.addEventListener("click", () => {
      const tab = button.dataset.memberTab as TranscriptTab;
      if (!expanded) {
        if (tab === "conversation") actions.setReadingExpanded(true);
        else overview.scrollTop = 0;
        return;
      }
      if (tab === state.memberTab) return;
      state.memberTab = tab;
      updateMemberTabsUi(Boolean(memberTranscript));
      memberTranscript?.view.setTab?.(tab);
      animateSection(elements.memberBody, tab === "conversation");
    });
  }

  function refreshMemberLocale(): void {
    if (state.surface !== "member") return;
    renderMemberView(false, true);
    refreshReaderCopy(elements.viewMember);
  }

  return { renderMemberView, refreshMemberLocale, syncMemberWorktree, syncComposerDraft, resetKillArm, closeMember, continueBlockedNode };
}
