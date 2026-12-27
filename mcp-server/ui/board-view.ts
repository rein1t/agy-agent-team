import { getLocale, t, tCompact, type I18nKey } from "./i18n/index.js";
import type { AvatarAsset, UiNode, UiTask } from "../src/ui/contract";
import { extractTurnBadge } from "./attention.js";
import { renderAvatar, STATE_LABEL } from "./avatar-view.js";
import { animateKanbanFlip, syncFilterPill } from "./shared-transition.js";
import { TASK_STATUS_LABEL } from "./view-utils.js";
import { flipLayout } from "./interaction-motion.js";

// Blocked and interrupted tasks stay in the active bucket: they still hold an
// owner and still need attention, so hiding them under "pending" would lie.
const COLUMN_ORDER = ["pending", "in_progress", "completed"] as const;
const FILTER_ORDER = ["all", "in_progress", "pending", "completed"] as const;
type Filter = typeof FILTER_ORDER[number];
const FILTER_KEYS = { all: "board.filter.all", pending: "board.status.pending", in_progress: "board.status.inProgress", completed: "board.status.completed" } as const satisfies Record<Filter, I18nKey>;

type TaskStatus = UiTask["status"];
type BucketStatus = typeof COLUMN_ORDER[number];
const UNASSIGNED = ":unassigned";
const ATTENTION_FILTERS = ["", "blocked", "in_review", "changes_requested", "interrupted"] as const;
type AttentionFilter = typeof ATTENTION_FILTERS[number];

function matchesMember(task: UiTask, member: UiNode | undefined, filter: string): boolean {
  return filter === "" || (filter === UNASSIGNED ? !task.owner?.trim() && !member : (member?.id ?? task.owner) === filter);
}

function matchesAttention(task: UiTask, filter: AttentionFilter): boolean {
  return filter === "" || (filter === "in_review" || filter === "changes_requested"
    ? task.review_status === filter : task.status === filter);
}

function matchesQuery(task: UiTask, member: UiNode | undefined, query: string): boolean {
  return !query || [task.id, task.subject, task.owner, member?.label, ...task.write_scopes, ...(task.artifact_paths ?? [])]
    .some(value => value?.toLowerCase().includes(query));
}

function bucketOf(status: TaskStatus): BucketStatus {
  if (status === "completed") return "completed";
  if (status === "pending") return "pending";
  return "in_progress";
}

interface BoardOptions {
  board: HTMLElement;
  filters: HTMLElement;
  layoutToggle: HTMLButtonElement;
  focusRow: HTMLElement;
  focusLabel: HTMLElement;
  clearFocus: HTMLButtonElement;
  searchInput?: HTMLInputElement | undefined;
  clearSearch?: HTMLButtonElement | undefined;
  memberFilter?: HTMLSelectElement | undefined;
  attentionFilter?: HTMLSelectElement | undefined;
  filterStatus?: HTMLElement | undefined;
  filterFeedback?: HTMLElement | undefined;
  resetFilters?: HTMLButtonElement | undefined;
  depsHint?: HTMLElement | undefined;
  revealDeps?: HTMLButtonElement | undefined;
  onTask(task: UiTask): void;
  onMember(id: string): void;
  onClearFocus(): void;
  onViewDiff?(task: UiTask): void;
  onIntervene?(task: UiTask, member: UiNode | undefined): void;
  avatarFor(node: UiNode): AvatarAsset | undefined;
}

interface BoardState {
  tasks: readonly UiTask[];
  nodes: readonly UiNode[];
  focusedMemberId: string | null;
  focusedTaskId: string | null;
  /**
   * Total tasks the snapshot reports. Above `tasks.length` the rendered list is a
   * capped subset, and the board says so instead of silently showing a short list.
   */
  taskCount?: number;
  avatarRevision?: number;
}

function resolveOwner(task: UiTask, nodes: readonly UiNode[], linked: readonly UiNode[]): UiNode | undefined {
  if (linked.length === 1) return linked[0];
  const owner = task.owner?.trim();
  if (!owner) return undefined;
  const candidates = linked.length > 1 ? linked : nodes;
  const exactId = candidates.find((node) => node.id === owner);
  if (exactId) return exactId;
  const key = owner.toLowerCase();
  const byId = candidates.filter((node) => node.id.toLowerCase() === key);
  if (byId.length === 1) return byId[0];
  const kind = key.startsWith("ext:") ? "external" : key.startsWith("native:") ? "native" : null;
  const name = kind ? key.replace(/^(ext|native):/u, "") : key;
  const byLabel = candidates.filter((node) => {
    const label = node.label.trim().toLowerCase();
    return (!kind || node.kind === kind) && (label === name || label === key || (kind && node.id.toLowerCase() === name));
  });
  // A legacy label is not a reliable identity if multiple members share it.
  return byLabel.length === 1 ? byLabel[0] : undefined;
}

export function findTaskOwner(task: UiTask, nodes: readonly UiNode[]): UiNode | undefined {
  return resolveOwner(task, nodes, nodes.filter((node) => node.task_ids.includes(task.id)));
}

/** Live states that count as "this member is currently running". */
const RUNNING_STATES: ReadonlySet<UiNode["state"]> = new Set(["thinking", "reading", "coding", "running_cmd", "messaging"]);

/** True while the member is actively working, i.e. a board with it is worth following. */
export function isRunningNode(node: Pick<UiNode, "state">): boolean {
  return RUNNING_STATES.has(node.state);
}

/** True when the member is an external teammate (`ext:*`) that this page can manage. */
export function isExternalOwnerNode(node: Pick<UiNode, "id" | "kind"> | undefined, owner: string | null): boolean {
  if (node !== undefined) return node.kind === "external";
  return typeof owner === "string" && owner.startsWith("ext:");
}

function priority(task: UiTask): number {
  if (task.status === "in_progress") return 0;
  if (task.status === "blocked") return 1;
  if (task.status === "interrupted") return 2;
  if (task.status === "pending") return task.ready ? 3 : 4;
  return 5;
}

function taskPaintFields(task: UiTask) {
  return [task.id, task.subject, task.status, task.owner, task.ready, task.write_scopes.length > 0,
    task.status_reason, task.has_overlap, task.has_scope_conflict, task.review_status,
    task.review_model, task.review_rounds, task.max_review_rounds];
}

function idLabel(id: string): string {
  const display = id.replace(/^task-(?=[0-9]+$)/u, "");
  return "#" + (display.length > 12 ? display.slice(0, 10) + "…" : display);
}

function setText(target: HTMLElement, text: string): void {
  if (target.textContent !== text) target.textContent = text;
}

function setHidden(target: HTMLElement, hidden: boolean): void {
  if (target.hidden !== hidden) target.hidden = hidden;
}

function setData(target: HTMLElement, key: string, value: string | undefined): void {
  if (target.dataset[key] === value) return;
  if (value === undefined) delete target.dataset[key];
  else target.dataset[key] = value;
}

function walkDependencies(origin: string, graph: ReadonlyMap<string, readonly string[]>): Set<string> {
  const visited = new Set([origin]);
  const stack = [origin];
  while (stack.length) {
    for (const id of graph.get(stack.pop()!) ?? []) {
      if (visited.has(id)) continue;
      visited.add(id);
      stack.push(id);
    }
  }
  visited.delete(origin);
  return visited;
}

function syncChildren(parent: HTMLElement, children: readonly HTMLElement[], changedRows?: ReadonlySet<HTMLElement>): void {
  if (changedRows?.size) {
    const wanted = new Set<Element>(children);
    for (let child = parent.firstElementChild; child;) {
      const next = child.nextElementSibling;
      if (!wanted.has(child)) child.remove();
      child = next;
    }
    // A status change can move one row past hundreds of stable siblings. Move
    // the changed row instead of reattaching each sibling before it.
    let after: HTMLElement | null = null;
    for (let i = children.length - 1; i >= 0; --i) {
      const child = children[i]!;
      if (changedRows.has(child) && (!after || after.parentElement === parent)
        && (child.parentElement !== parent || child.nextElementSibling !== after)) {
        parent.insertBefore(child, after);
      }
      after = child;
    }
  }
  // Keep rows and their controls attached when unchanged across snapshot polls.
  let next = parent.firstElementChild;
  for (const child of children) {
    if (child === next) next = child.nextElementSibling;
    else parent.insertBefore(child, next);
  }
  while (next) {
    const old = next;
    next = old.nextElementSibling;
    old.remove();
  }
}

export function createTaskBoardView(options: BoardOptions) {
  const { board, filters, layoutToggle, focusRow, focusLabel, clearFocus } = options;
  const document = board.ownerDocument;
  function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    node.className = className;
    return node;
  }
  function button(className: string): HTMLButtonElement {
    const value = el("button", className);
    value.type = "button";
    return value;
  }
  function list(className: string): HTMLUListElement {
    const value = el("ul", className);
    value.setAttribute("role", "list");
    return value;
  }
  function createRow(task: UiTask) {
    const item = el("li", "task-row task-card");
    item.dataset.taskId = task.id;
    const main = button("task-main");
    const dot = el("span", "task-dot");
    dot.setAttribute("aria-hidden", "true");
    const id = el("span", "task-id");
    id.textContent = idLabel(task.id);
    id.title = task.id;
    const subject = el("span", "task-subject");
    main.append(dot, id, subject);

    const meta = el("div", "task-meta");
    const owner = button("task-owner");
    const avatar = el("span", "task-owner-avatar avatar");
    avatar.setAttribute("aria-hidden", "true");
    const name = el("span", "task-owner-name");
    owner.append(avatar, name);
    const fallbackOwner = el("span", "task-owner task-owner-name");
    const blocked = el("span", "task-blocked");
    const overlap = el("span", "task-overlap");
    const review = el("span", "task-review");
    const ctxBadge = el("span", "task-ctx-badge");
    ctxBadge.hidden = true;
    const ctxAction = button("task-ctx-action");
    ctxAction.hidden = true;
    meta.append(blocked, overlap, review, ctxBadge, ctxAction);
    item.append(main, meta);

    const row = {
      task, member: undefined as UiNode | undefined, memberId: null as string | null, paintKey: "",
      avatarKey: "", avatarAsset: undefined as AvatarAsset | undefined,
      item, main, subject, meta, owner, avatar, name, fallbackOwner, blocked, overlap, review, ctxBadge, ctxAction,
    };
    main.addEventListener("click", () => options.onTask(row.task));
    owner.addEventListener("click", () => { if (row.memberId) options.onMember(row.memberId); });
    ctxAction.addEventListener("click", (event) => {
      event.stopPropagation();
      if (ctxAction.dataset.kind === "diff") options.onViewDiff?.(row.task);
      else if (ctxAction.dataset.kind === "intervene") options.onIntervene?.(row.task, row.member);
    });
    item.addEventListener("click", ({ target }) => {
      if (!(target instanceof Node) || main.contains(target) || owner.contains(target) || ctxAction.contains(target)) return;
      main.focus({ preventScroll: true });
      main.click();
    });
    item.addEventListener("pointerenter", () => previewTask("pointer", task.id));
    item.addEventListener("pointerleave", () => endPreview("pointer", task.id));
    item.addEventListener("focusin", ({ relatedTarget }) => {
      if (!(relatedTarget instanceof Node) || !item.contains(relatedTarget)) previewTask("keyboard", task.id);
    });
    item.addEventListener("focusout", ({ relatedTarget }) => {
      if (!(relatedTarget instanceof Node) || !item.contains(relatedTarget)) endPreview("keyboard", task.id);
    });
    return row;
  }

  const rows = new Map<string, ReturnType<typeof createRow>>();
  const flow = list("board-list board-flow");
  const empty = el("p", "board-empty");
  // Read-only notice shown only while the snapshot reports more tasks than the UI
  // list holds; textContent only, so a task subject can never become markup.
  const truncated = el("p", "board-truncated");
  truncated.id = "board-truncated";
  truncated.setAttribute("role", "status");
  truncated.hidden = true;
  const columns = new Map(COLUMN_ORDER.map((status) => {
    const root = el("section", "board-column kanban-col");
    root.dataset.colKey = status;
    root.dataset.status = status;
    const title = el("h3", "board-title");
    const count = el("span", "board-count");
    const label = el("span", "board-column-label");
    title.append(label, " ", count);
    const items = list("board-list");
    const empty = el("p", "board-empty");
    empty.textContent = t("board.empty.column");
    root.append(title, items, empty);
    return [status, { root, label, count, items, empty }] as const;
  }));
  let state: BoardState = { tasks: [], nodes: [], focusedMemberId: null, focusedTaskId: null };
  let filter: Filter = "all";
  let memberFilter = "";
  let memberOptionsKey = "";
  let attentionFilter: AttentionFilter = "";
  let query = "";
  let visibleIds = new Set<string>();
  let graphKey = "";
  const taskStatus = new Map<string, TaskStatus>();
  const upstreamMap = new Map<string, readonly string[]>();
  const downstreamMap = new Map<string, string[]>();
  const preview = { pointer: null as string | null, keyboard: null as string | null };
  let previewMode: keyof typeof preview = "pointer";
  let depOrigin: string | null = null;
  let hiddenChainOrigin: string | null = null;
  let preferKanban = true;
  let lastPaint = "";
  let lastAssets: (AvatarAsset | undefined)[] = [];
  let disposed = false;
  const controls = new AbortController();
  const { searchInput, clearSearch, attentionFilter: attentionSelect, memberFilter: memberSelect,
    filterStatus, filterFeedback, resetFilters: resetButton, depsHint, revealDeps } = options;
  const onClick = (target: HTMLButtonElement | undefined, callback: () => void) => {
    target?.addEventListener("click", callback, { signal: controls.signal });
  };

  function syncFilterControls(locale: string): void {
    if (memberSelect) {
      const key = JSON.stringify([locale, state.nodes.map(({ id, label }) => [id, label])]);
      if (key !== memberOptionsKey) {
        memberOptionsKey = key;
        const members: [string, string][] = [["", t("board.filter.allMembers")], [UNASSIGNED, t("board.filter.unassigned")],
          ...state.nodes.map(({ id, label }): [string, string] => [id, label])];
        memberSelect.replaceChildren(...members.map(([id, label]) => {
          const option = el("option", "");
          option.value = id;
          option.textContent = label;
          return option;
        }));
      }
      if (memberSelect.value !== memberFilter) memberSelect.value = memberFilter;
    }
    if (attentionSelect && attentionSelect.value !== attentionFilter) attentionSelect.value = attentionFilter;
    syncClearSearch();
  }

  function syncDependencyHighlight(refresh = false): void {
    const activePreview = [preview[previewMode], preview[previewMode === "pointer" ? "keyboard" : "pointer"]]
      .find(id => id !== null && visibleIds.has(id));
    const locked = state.focusedTaskId;
    const origin = activePreview ?? (locked !== null && taskStatus.has(locked) ? locked : null);
    if (!refresh && origin === depOrigin) return;
    depOrigin = origin;
    const upstream = origin === null ? undefined : walkDependencies(origin, upstreamMap);
    const downstream = origin === null ? undefined : walkDependencies(origin, downstreamMap);
    for (const id of visibleIds) {
      const { item } = rows.get(id)!;
      // Upstream takes precedence if a cycle makes a card both a prerequisite and a dependent.
      const role = id === origin ? "origin" : upstream?.has(id) ? "upstream" : downstream?.has(id) ? "downstream" : undefined;
      setData(item, "depRole", role);
      setData(item, "depState", role === "upstream" ? (taskStatus.get(id) === "completed" ? "done" : "blocking") : undefined);
      setData(item, "depDim", origin !== null && !role ? "true" : undefined);
    }
    if (depsHint && (origin !== null || refresh)) {
      // Keep a preview-only notice reachable after the pointer/keyboard leaves
      // its card. A new preview, persistent selection or repaint updates it.
      const isHidden = (id: string) => taskStatus.has(id) && !visibleIds.has(id);
      hiddenChainOrigin = upstream && [...upstream].some(isHidden) || downstream && [...downstream].some(isHidden)
        ? origin : null;
      setHidden(depsHint, hiddenChainOrigin === null);
    }
  }

  function previewTask(mode: keyof typeof preview, id: string): void {
    if (!visibleIds.has(id)) return;
    preview[mode] = id;
    previewMode = mode;
    syncDependencyHighlight();
  }

  function endPreview(mode: keyof typeof preview, id: string): void {
    if (preview[mode] !== id) return;
    preview[mode] = null;
    syncDependencyHighlight();
  }
  const filterViews = new Map(FILTER_ORDER.map((status) => {
    const control = button("board-filter");
    control.dataset.filter = status;
    control.setAttribute("aria-controls", board.id);
    const label = el("span", "board-filter-label");
    const count = el("span", "board-filter-count");
    control.append(label, " ", count);
    onClick(control, () => {
      if (filter === status) return;
      filter = status;
      if (board.dataset.layout === "kanban") animateKanbanFlip(board, () => paint(true));
      else flipLayout(board, ".task-card", () => paint(true));
      board.scrollTop = 0;
    });
    return [status, { control, label, count }] as const;
  }));
  const pill = el("span", "filter-pill-bg");
  pill.setAttribute("aria-hidden", "true");
  filters.replaceChildren(pill, ...[...filterViews.values()].map(({ control }) => control));
  const alignPill = (immediate = true) => syncFilterPill(pill, filterViews.get(filter)!.control, immediate);
  layoutToggle.type = "button";
  layoutToggle.textContent = t("board.layout.kanban");
  layoutToggle.setAttribute("aria-controls", board.id);
  clearFocus.type = "button";
  onClick(layoutToggle, () => {
    if (layoutToggle.hidden) return;
    preferKanban = !preferKanban;
    flipLayout(board, ".task-card", () => resize(true));
  });
  onClick(clearFocus, () => options.onClearFocus());

  function clearQuery(): void {
    query = "";
    if (searchInput?.value) searchInput.value = "";
    syncClearSearch();
  }

  function resetExtended(): void {
    clearQuery();
    memberFilter = attentionFilter = "";
  }

  function resetFromControls(): void {
    const restoreFocus = document.activeElement === resetButton || document.activeElement === revealDeps;
    filter = "all";
    resetExtended();
    if (state.focusedMemberId) options.onClearFocus();
    paint();
    if (restoreFocus) (searchInput ?? filterViews.get("all")!.control).focus({ preventScroll: true });
  }

  // Clicking a field is not a click on the background (which clears focus).
  for (const field of [searchInput, memberSelect, attentionSelect]) {
    field?.addEventListener("click", event => event.stopPropagation(), { signal: controls.signal });
  }
  function syncClearSearch(): void {
    const disabled = !searchInput?.value;
    if (clearSearch && clearSearch.disabled !== disabled) clearSearch.disabled = disabled;
  }

  searchInput?.addEventListener("input", () => {
    query = searchInput.value.trim().toLowerCase();
    syncClearSearch();
    paint();
  }, { signal: controls.signal });
  searchInput?.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.isComposing || !searchInput.value) return;
    event.preventDefault();
    clearQuery();
    paint();
  }, { signal: controls.signal });
  onClick(clearSearch, () => {
    searchInput?.focus({ preventScroll: true });
    clearQuery();
    paint();
  });
  memberSelect?.addEventListener("change", () => {
    memberFilter = memberSelect.value;
    if (memberFilter && memberFilter !== UNASSIGNED) options.onMember(memberFilter);
    else if (state.focusedMemberId) options.onClearFocus();
    paint();
  }, { signal: controls.signal });
  attentionSelect?.addEventListener("change", () => {
    const value = ATTENTION_FILTERS.find(value => value === attentionSelect.value);
    attentionFilter = value ?? "";
    paint();
  }, { signal: controls.signal });
  onClick(resetButton, resetFromControls);
  onClick(revealDeps, () => {
    const id = hiddenChainOrigin;
    resetFromControls();
    const row = id === null ? undefined : rows.get(id);
    if (!row) return;
    row.main.focus({ preventScroll: true });
    row.item.scrollIntoView({ block: "nearest", inline: "nearest" });
  });

  function updateRow(
    row: ReturnType<typeof createRow>, task: UiTask, member: UiNode | undefined, focus: UiNode | undefined,
    blockers: readonly string[], turn: string, asset: AvatarAsset | undefined,
  ): void {
    const { item, main, subject, meta, owner, avatar, name, fallbackOwner, blocked, overlap, review, ctxBadge, ctxAction } = row;
    const statusBadge = task.status === "blocked" || task.status === "interrupted";
    const memberMatch = !!focus && member?.id === focus.id;
    const selected = state.focusedTaskId === task.id;
    item.dataset.status = task.status;
    item.dataset.blocked = String(blockers.length > 0);
    item.classList.toggle("is-focus", selected);
    item.classList.toggle("is-member-focus", memberMatch);
    item.classList.toggle("is-dimmed", !!focus && !memberMatch);
    main.setAttribute("aria-pressed", String(selected));
    setText(subject, task.subject);
    subject.title = task.subject;
    const ownerControl = member ? owner : task.owner ? fallbackOwner : null;
    const currentOwner = meta.firstElementChild;
    if (currentOwner !== ownerControl) {
      if (currentOwner === owner || currentOwner === fallbackOwner) currentOwner.remove();
      if (ownerControl) meta.prepend(ownerControl);
    }
    if (member) {
      const avatarKey = JSON.stringify([getLocale(), state.avatarRevision, member.id, member.label, member.state, member.accent]);
      if (row.avatarKey !== avatarKey || row.avatarAsset !== asset) {
        row.avatarKey = avatarKey;
        row.avatarAsset = asset;
        renderAvatar(avatar, { label: member.label, state: member.state, asset, accent: member.accent });
      }
      setText(name, member.label);
      owner.title = t("board.focus.owner", { member: member.label });
      owner.setAttribute("aria-label", owner.title);
      owner.setAttribute("aria-pressed", String(memberMatch));
    } else {
      row.avatarKey = "";
      row.avatarAsset = undefined;
      if (task.owner) {
        setText(fallbackOwner, task.owner);
        fallbackOwner.title = task.owner;
      }
    }
    const waiting = blockers.length ? t("board.deps.waiting", { count: blockers.length }) : "";
    blocked.hidden = !waiting && !statusBadge;
    setText(blocked, [statusBadge ? TASK_STATUS_LABEL[task.status] : "", waiting].filter(Boolean).join(" · "));
    const reason = task.status_reason ?? TASK_STATUS_LABEL[task.status];
    blocked.title = statusBadge
      ? (blockers.length ? t("board.blockers.waitingCount", { reason, count: blockers.length }) : reason)
      : blockers.length ? t("board.blockers.waitingList", { tasks: blockers.map(idLabel).join(getLocale() === "en" ? ", " : "、") }) : "";
    overlap.hidden = !task.has_overlap && !task.has_scope_conflict;
    setText(overlap, overlap.hidden ? "" : t("board.scope.conflict"));
    overlap.title = [task.has_overlap ? t("board.scope.overlap") : "", task.has_scope_conflict ? t("board.scope.outside") : ""]
      .filter(Boolean).join(" · ");
    const reviewLabel = task.review_status === "passed" ? t("board.review.passed")
      : task.review_status === "caught_and_fixed" ? t("board.review.fixed")
      : task.review_status === "in_review" ? t("board.review.inProgress")
      : task.review_status === "changes_requested" ? t("board.review.changesRequested")
      : "";
    review.hidden = reviewLabel === "";
    if (!review.hidden) {
      review.dataset.review = task.review_status ?? "";
      setText(review, reviewLabel);
      const rounds = task.review_rounds ?? 0;
      const maxRounds = task.max_review_rounds ?? 2;
      review.title = [
        reviewLabel,
        task.review_model ? t("board.review.model", { model: task.review_model }) : "",
        rounds > 0 ? t("board.review.round", { round: rounds, maxRounds }) : "",
      ].filter(Boolean).join(" · ");
    } else {
      delete review.dataset.review;
      setText(review, "");
      review.title = "";
    }
    if (task.status === "completed" && task.write_scopes.length > 0) {
      ctxAction.hidden = false;
      ctxAction.dataset.kind = "diff";
      setText(ctxAction, t("board.task.diff"));
      ctxAction.title = t("board.task.diffHint");
      ctxBadge.hidden = true;
    } else if (task.status === "blocked" || task.status === "interrupted") {
      ctxAction.hidden = false;
      ctxAction.dataset.kind = "intervene";
      setText(ctxAction, t("board.task.intervene"));
      ctxAction.title = t("board.task.interveneHint");
      ctxBadge.hidden = true;
    } else if (task.status === "in_progress") {
      ctxAction.hidden = true;
      delete ctxAction.dataset.kind;
      const phase = member ? STATE_LABEL[member.state] : t("board.status.inProgress");
      const badgeText = turn ? t("board.task.phase", { turn, phase }) : phase;
      ctxBadge.hidden = !badgeText;
      setText(ctxBadge, badgeText);
    } else {
      ctxAction.hidden = true;
      delete ctxAction.dataset.kind;
      ctxBadge.hidden = true;
    }
    meta.hidden = !ownerControl && blocked.hidden && overlap.hidden && review.hidden && ctxAction.hidden && ctxBadge.hidden;
    main.setAttribute("aria-label", [idLabel(task.id), task.subject, TASK_STATUS_LABEL[task.status], blocked.textContent, overlap.title, reviewLabel]
      .filter(Boolean).join(" · "));
  }

  function paint(animate = false, force = animate): void {
    const compact = board.closest("[data-compact=true]") !== null;
    // Project the fields the board actually paints. Polls reconstruct the DTOs,
    // and runtime-only changes (for example log timestamps) need not touch rows.
    const locale = getLocale();
    const taskFields = state.tasks.map(taskPaintFields);
    const turns = new Map(state.nodes.map(node => [node, extractTurnBadge(node)]));
    const signature = JSON.stringify([
      state.focusedMemberId, state.focusedTaskId, state.taskCount,
      filter, query, memberFilter, attentionFilter, board.dataset.layout, compact, locale, state.avatarRevision,
      state.tasks.map((task, index) => [taskFields[index], task.blocked_by, query && [task.write_scopes, task.artifact_paths]]),
      state.nodes.map(node => [node.id, node.label, node.kind, node.state, node.accent, node.task_ids, turns.get(node)]),
    ]);
    const assets = state.nodes.map(node => options.avatarFor(node));
    if (!force && signature === lastPaint && assets.every((asset, index) => asset === lastAssets[index])) {
      // Event handlers still receive the latest snapshot objects, including data
      // that is not visible in the board (for example diff write scopes).
      const nodesById = new Map(state.nodes.map(node => [node.id, node]));
      for (const task of state.tasks) {
        const row = rows.get(task.id);
        if (row) {
          row.task = task;
          row.member = row.memberId === null ? undefined : nodesById.get(row.memberId);
        }
      }
      return;
    }
    lastPaint = signature;
    lastAssets = assets;
    const avatars = new Map(state.nodes.map((node, index) => [node, assets[index]]));
    const active = document.activeElement;
    const boardHadFocus = active instanceof HTMLElement &&
      (board.contains(active) || layoutToggle === active || clearFocus === active);
    const counts = { all: state.tasks.length, pending: 0, in_progress: 0, completed: 0 };
    const visibleCounts = { pending: 0, in_progress: 0, completed: 0 };
    const extended = Boolean(query || memberFilter || attentionFilter);
    const nextGraphKey = JSON.stringify(state.tasks.map(({ id, status, blocked_by }) => [id, status, blocked_by]));
    if (graphKey !== nextGraphKey) {
      graphKey = nextGraphKey;
      taskStatus.clear();
      upstreamMap.clear();
      downstreamMap.clear();
      for (const { id, status, blocked_by } of state.tasks) {
        taskStatus.set(id, status);
        upstreamMap.set(id, blocked_by);
        for (const predecessor of blocked_by) {
          const dependents = downstreamMap.get(predecessor);
          if (dependents) dependents.push(id);
          else downstreamMap.set(predecessor, [id]);
        }
      }
    }
    const focus = state.nodes.find((node) => node.id === state.focusedMemberId);
    const ownersByTask = new Map<string, UiNode[]>();
    for (const node of state.nodes) {
      for (const id of node.task_ids) {
        const linked = ownersByTask.get(id);
        if (linked) linked.push(node);
        else ownersByTask.set(id, [node]);
      }
    }
    const entries = [];
    const changedRows = new Set<HTMLElement>();
    const kanban = board.dataset.layout === "kanban";
    for (const [index, task] of state.tasks.entries()) {
      const status = bucketOf(task.status);
      counts[status] += 1;
      let row = rows.get(task.id);
      const inBucket = filter === "all" || status === filter;
      if (!inBucket && !row) continue;
      const member = resolveOwner(task, state.nodes, ownersByTask.get(task.id) ?? []);
      const visible = inBucket && (!extended || (matchesMember(task, member, memberFilter)
        && matchesAttention(task, attentionFilter) && matchesQuery(task, member, query)));
      if (!visible && !row) continue;
      if (!row) { row = createRow(task); rows.set(task.id, row); }
      row.task = task;
      row.member = member;
      row.memberId = member?.id ?? null;
      if (!visible) continue;
      ++visibleCounts[status];
      const blockers = task.status === "completed" ? [] : [...new Set(task.blocked_by)].filter((id) => {
        const predecessor = taskStatus.get(id);
        return predecessor === undefined ? !task.ready : predecessor !== "completed";
      });
      const turn = task.status === "in_progress" && member ? turns.get(member) ?? "" : "";
      const asset = member && avatars.get(member);
      const paintKey = JSON.stringify([
        taskFields[index], blockers, member && [member.id, member.label, member.state, member.accent, turn],
        state.focusedTaskId === task.id, Boolean(focus), Boolean(focus && member?.id === focus.id),
        filter, locale, state.avatarRevision,
      ]);
      if (force || row.paintKey !== paintKey || row.avatarAsset !== asset) {
        updateRow(row, task, member, focus, blockers, turn, asset);
        row.paintKey = paintKey;
        if (!force) changedRows.add(row.item);
      }
      entries.push({ task, item: row.item, rank: priority(task) + (focus && member?.id !== focus.id ? 4 : 0) });
    }
    entries.sort((left, right) => left.rank - right.rank);
    visibleIds = new Set(entries.map(({ task }) => task.id));
    for (const mode of ["pointer", "keyboard"] as const) {
      const id = preview[mode];
      if (id !== null && !visibleIds.has(id)) preview[mode] = null;
    }
    for (const id of rows.keys()) {
      if (!taskStatus.has(id)) { rows.get(id)?.item.remove(); rows.delete(id); }
    }
    setHidden(focusRow, !focus);
    setText(focusLabel, focus ? t("board.focus.active", { member: focus.label }) : "");
    setData(board, "filter", filter);
    for (const [status, view] of filterViews) {
      const pressed = String(filter === status);
      if (view.control.getAttribute("aria-pressed") !== pressed) view.control.setAttribute("aria-pressed", pressed);
      const key = FILTER_KEYS[status];
      setText(view.label, compact ? tCompact(key) : t(key));
      const title = compact ? t(key) : "";
      if (view.control.title !== title) view.control.title = title;
      setText(view.count, "(" + counts[status] + ")");
    }
    syncFilterControls(locale);
    const queryEmpty = !entries.length && (extended || filter !== "all");
    if (filterFeedback) setText(filterFeedback, [
      extended ? t("board.filter.count", { shown: entries.length, total: state.tasks.length }) : "",
      queryEmpty ? t("board.filter.noMatches") : "",
    ].filter(Boolean).join(" · "));
    if (filterStatus) setHidden(filterStatus, !extended && !queryEmpty);
    const total = state.taskCount ?? state.tasks.length;
    const capped = total > state.tasks.length;
    if (truncated.hidden !== !capped) truncated.hidden = !capped;
    setText(truncated, capped
      ? t("board.list.capped", { shown: state.tasks.length, total })
      : "");

    if (kanban) {
      const visibleColumns: HTMLElement[] = [];
      for (const [status, column] of columns) {
        if (filter !== "all" && filter !== status) continue;
        setText(column.label, t(FILTER_KEYS[status]));
        setText(column.empty, t("board.empty.column"));
        setText(column.count, String(visibleCounts[status]));
        setHidden(column.empty, visibleCounts[status] > 0);
        syncChildren(column.items, entries.filter((entry) => bucketOf(entry.task.status) === status).map(({ item }) => item), changedRows);
        if (!queryEmpty || !filterFeedback) visibleColumns.push(column.root);
      }
      syncChildren(board, [truncated, ...visibleColumns]);
    } else {
      syncChildren(flow, entries.map(({ item }) => item), changedRows);
      setText(empty, extended ? t("board.filter.noMatches") : filter === "all" ? t("board.empty.shared")
        : t("board.empty.filtered", { status: t(FILTER_KEYS[filter]) }));
      const content = entries.length ? [flow] : queryEmpty && filterFeedback ? [] : [empty];
      syncChildren(board, [truncated, ...content]);
    }
    syncDependencyHighlight(true);
    alignPill(!animate);
    if (boardHadFocus) {
      if (!active.isConnected || active.closest("[hidden]")) filterViews.get(filter)?.control.focus({ preventScroll: true });
      else if (active !== document.activeElement) active.focus({ preventScroll: true });
    }
  }

  function resize(force = false): void {
    if (disposed) return;
    // Read the same fractional content-box breakpoint CSS uses. The stage reserves
    // its scrollbar gutter so this decision never changes its own input width.
    const wide = getComputedStyle(board).getPropertyValue("--kanban-ready").trim() === "1";
    const layout = wide && preferKanban ? "kanban" : "list";
    const focusedToggle = layoutToggle === document.activeElement && !wide;
    if (layoutToggle.hidden !== !wide) layoutToggle.hidden = !wide;
    const isKanban = layout === "kanban";
    const pressed = String(isKanban);
    if (layoutToggle.getAttribute("aria-pressed") !== pressed) layoutToggle.setAttribute("aria-pressed", pressed);
    setText(layoutToggle, isKanban ? t("board.layout.kanban") : t("board.layout.list"));
    const toggleHint = isKanban ? t("board.layout.switchToList") : t("board.layout.switchToKanban");
    if (layoutToggle.getAttribute("aria-label") !== toggleHint) layoutToggle.setAttribute("aria-label", toggleHint);
    if (layoutToggle.title !== toggleHint) layoutToggle.title = toggleHint;
    const layoutChanged = board.dataset.layout !== layout;
    if (layoutChanged) board.dataset.layout = layout;
    if (layoutChanged || force) paint(false, true);
    if (focusedToggle) filterViews.get(filter)?.control.focus({ preventScroll: true });
    if (!layoutChanged && !force) alignPill();
  }

  const observer = typeof ResizeObserver === "function" ? new ResizeObserver(() => resize()) : undefined;
  observer?.observe(board, { box: "border-box" });
  observer?.observe(filters);
  resize();

  return {
    refreshLocale() { resize(true); },
    render(next: BoardState): void {
      if (disposed) return;
      if (memberSelect && state.focusedMemberId !== next.focusedMemberId) {
        // External focus spotlights; only the dropdown opts into a hard filter.
        if (next.focusedMemberId === null) {
          if (memberFilter === state.focusedMemberId) memberFilter = "";
        } else if (memberFilter && memberFilter !== next.focusedMemberId) {
          memberFilter = "";
        }
      }
      if (memberFilter && memberFilter !== UNASSIGNED && !next.nodes.some(node => node.id === memberFilter)) {
        memberFilter = "";
      }
      state = next;
      paint();
    },
    resetFilters(): void {
      if (disposed) return;
      resetExtended();
      preview.pointer = preview.keyboard = null;
      const priorPaint = lastPaint;
      paint();
      if (priorPaint === lastPaint) syncDependencyHighlight(true);
    },
    resize() { resize(true); },
    reveal(id: string): void {
      if (disposed) return;
      const task = state.tasks.find((task) => task.id === id);
      if (!task) return;
      if (!visibleIds.has(id)) {
        const member = findTaskOwner(task, state.nodes);
        if (filter !== "all" && bucketOf(task.status) !== filter) filter = "all";
        if (!matchesQuery(task, member, query)) clearQuery();
        if (!matchesAttention(task, attentionFilter)) attentionFilter = "";
        if (!matchesMember(task, member, memberFilter)) {
          memberFilter = "";
          if (state.focusedMemberId) options.onClearFocus();
        }
        paint();
      }
      resize();
      rows.get(id)?.item.scrollIntoView({ block: "nearest", inline: "nearest" });
    },
    dispose(): void {
      disposed = true;
      observer?.disconnect();
      controls.abort();
      for (const row of rows.values()) row.item.remove();
      rows.clear();
      visibleIds.clear();
      truncated.remove();
    },
  };
}
