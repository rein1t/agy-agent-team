import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UiNode, UiTask } from "../src/ui/contract.js";
import { setLocale } from "../ui/i18n/index.js";

interface BoardState {
  tasks: UiTask[];
  nodes: UiNode[];
  focusedMemberId: string | null;
  focusedTaskId: string | null;
}

// Keep the browser module out of the server TypeScript project.
const boardModule = "../ui/board-view.ts";
const { createTaskBoardView } = await import(boardModule) as {
  createTaskBoardView(options: object): {
    render(state: BoardState): void;
    resetFilters(): void;
    refreshLocale(): void;
    reveal(id: string): void;
    dispose(): void;
  };
};

function mountDom(kanban: boolean) {
  const writes: { node: Element; kind: string }[] = [];
  const layout = vi.fn();
  const animation = vi.fn();
  class Element extends EventTarget {
    className = "";
    id = "";
    readonly ownerDocument = doc;
    parentElement: Element | null = null;
    readonly children: Element[] = [];
    readonly attributes = new Map<string, string>();
    readonly dataset = new Proxy({} as Record<string, string>, {
      set: (target, key, value) => { this.write(`data:${String(key)}`); return Reflect.set(target, key, value); },
      deleteProperty: (target, key) => { this.write(`data:${String(key)}`); return Reflect.deleteProperty(target, key); },
    });
    readonly style = new Proxy({ setProperty: () => this.write("style") }, {
      set: (target, key, value) => { this.write("style"); return Reflect.set(target, key, value); },
    });
    readonly classList = {
      contains: (name: string) => this.className.split(" ").includes(name),
      toggle: (name: string, on: boolean) => {
        this.write("class");
        const names = new Set(this.className.split(" "));
        if (on) names.add(name); else names.delete(name);
        this.className = [...names].join(" ");
      },
      add: (name: string) => this.classList.toggle(name, true),
    };
    #hidden = false;
    #disabled = false;
    #text = "";
    #value = "";
    get hidden() { return this.#hidden; }
    set hidden(value) { this.write("hidden"); this.#hidden = value; }
    get disabled() { return this.#disabled; }
    set disabled(value) { this.write("disabled"); this.#disabled = value; }
    get textContent() { return this.#text; }
    set textContent(value) { this.write("text"); this.#text = value; }
    get value() { return this.#value; }
    set value(value) { this.write("value"); this.#value = value; }
    get title() { return this.getAttribute("title") ?? ""; }
    set title(value) { this.setAttribute("title", value); }
    get isConnected() { return doc.documentElement.contains(this); }
    get firstElementChild(): Element | null { return this.children[0] ?? null; }
    get nextElementSibling(): Element | null { return this.parentElement?.children[this.parentElement.children.indexOf(this) + 1] ?? null; }
    get offsetWidth() { layout(); return 100; }
    get offsetHeight() { layout(); return 24; }
    get offsetTop() { layout(); return 0; }
    get offsetLeft() { layout(); return 0; }
    getBoundingClientRect() { layout(); return { left: 0, top: 0, width: 100, height: 24 }; }
    readonly animate = animation;
    private write(kind: string) { writes.push({ node: this, kind }); }
    setAttribute(name: string, value: string) { this.write(name); this.attributes.set(name, value); }
    getAttribute(name: string) { return this.attributes.get(name) ?? null; }
    toggleAttribute(name: string, on: boolean) { if (on) this.setAttribute(name, ""); else this.attributes.delete(name); }
    contains(target: unknown): boolean { return this === target || this.children.some(child => child.contains(target)); }
    matches(selector: string): boolean {
      if (selector === "[hidden]") return this.hidden;
      if (selector === "[data-compact=true]") return this.dataset.compact === "true";
      if (selector === ".kanban-col[data-col-key]") return this.classList.contains("kanban-col") && !!this.dataset.colKey;
      return selector.startsWith(".") && this.classList.contains(selector.slice(1));
    }
    closest(selector: string): Element | null { return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null; }
    querySelectorAll(selector: string): Element[] {
      return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
    }
    one(selector: string) {
      const result = this.querySelectorAll(selector)[0];
      if (!result) throw new Error(`Missing ${selector}`);
      return result;
    }
    insertBefore(child: Element, before: Element | null) {
      this.write("insert");
      child.remove();
      this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, child);
      child.parentElement = this;
    }
    append(...children: (Element | string)[]) { for (const child of children) if (child instanceof Element) this.insertBefore(child, null); }
    prepend(child: Element) { this.insertBefore(child, this.firstElementChild); }
    replaceChildren(...children: Element[]) {
      this.write("replaceChildren");
      for (const child of [...this.children]) child.remove();
      this.append(...children);
    }
    remove() {
      if (!this.parentElement) return;
      this.write("remove");
      this.parentElement.children.splice(this.parentElement.children.indexOf(this), 1);
      this.parentElement = null;
    }
    focus() {
      const previous = doc.activeElement;
      if (previous === this) return;
      doc.activeElement = this;
      previous?.focusEvent("focusout", this);
      this.focusEvent("focusin", previous);
    }
    private focusEvent(type: string, relatedTarget: Element | null) {
      for (let el: Element | null = this; el; el = el.parentElement) {
        el.dispatchEvent(Object.assign(new Event(type), { relatedTarget }));
      }
    }
    click() { this.dispatchEvent(new Event("click")); }
    readonly scrollIntoView = vi.fn();
  }
  const doc = {
    createElement: () => new Element(), createElementNS: () => new Element(),
    documentElement: undefined as unknown as Element, activeElement: null as Element | null,
  };
  doc.documentElement = new Element();
  vi.stubGlobal("document", doc);
  vi.stubGlobal("HTMLElement", Element);
  vi.stubGlobal("Node", Element);
  vi.stubGlobal("getComputedStyle", () => { layout(); return { getPropertyValue: () => kanban ? "1" : "0" }; });
  vi.stubGlobal("window", { matchMedia: () => ({ matches: true }) });
  return { make: doc.createElement, doc, writes, layout, animation };
}

const alice: UiNode = { id: "ext:dev-a", label: "Alice", kind: "external", state: "idle", avatar_key: "a", task_ids: [], logs: [] };
const bob: UiNode = { id: "ext:dev-b", label: "Bob", kind: "external", state: "idle", avatar_key: "b", task_ids: [], logs: [] };
function task(id: string, extra: Partial<UiTask> = {}): UiTask {
  return { id, revision: 1, subject: "Task", status: "pending", owner: null, ready: false, blocked_by: [], write_scopes: [], has_overlap: false, ...extra };
}
function mount(tasks: UiTask[], kanban = false) {
  setLocale("en");
  const dom = mountDom(kanban);
  const { make, doc } = dom;
  const board = make(), filters = make(), layoutToggle = make(), focusRow = make(), focusLabel = make(), clearFocus = make();
  const searchInput = make(), clearSearch = make(), memberFilter = make(), attentionFilter = make();
  const filterStatus = make(), filterFeedback = make(), resetFilters = make(), depsHint = make(), revealDeps = make();
  filterStatus.append(filterFeedback, resetFilters);
  depsHint.append(revealDeps);
  doc.documentElement.append(board, filters, layoutToggle, focusRow, focusLabel, clearFocus,
    searchInput, clearSearch, memberFilter, attentionFilter, filterStatus, depsHint);
  let state: BoardState = { tasks, nodes: [alice, bob], focusedMemberId: null, focusedTaskId: null };
  function render(patch: Partial<BoardState> = {}) { state = { ...state, ...patch }; view.render(state); }
  const onMember = vi.fn((id: string) => render({ focusedMemberId: id, focusedTaskId: null }));
  const onClearFocus = vi.fn(() => render({ focusedMemberId: null, focusedTaskId: null }));
  const onTask = vi.fn((task: UiTask) => render({ focusedTaskId: task.id, focusedMemberId: null }));
  const view = createTaskBoardView({ board, filters, layoutToggle, focusRow, focusLabel, clearFocus,
    searchInput, clearSearch, memberFilter, attentionFilter, filterStatus, filterFeedback, resetFilters, depsHint, revealDeps,
    onMember, onClearFocus, onTask, avatarFor: () => undefined });
  render();
  function cards() { return board.querySelectorAll(".task-card"); }
  function card(id: string) {
    const result = cards().find(node => node.dataset.taskId === id);
    if (!result) throw new Error(`Missing card ${id}`);
    return result;
  }
  return { ...dom, board, view, render, onMember, onClearFocus, onTask, filters, searchInput, clearSearch, memberFilter, attentionFilter,
    filterStatus, filterFeedback, resetFilters, depsHint, revealDeps, card, cards,
    selectBucket: (key: string) => filters.querySelectorAll(".board-filter").find(node => node.dataset.filter === key)!.click(),
    ids: () => cards().map(node => node.dataset.taskId),
    search(value: string) { searchInput.value = value; searchInput.dispatchEvent(new Event("input")); },
    selectMember(value: string) { memberFilter.value = value; memberFilter.dispatchEvent(new Event("change")); },
    selectAttention(value: string) { attentionFilter.value = value; attentionFilter.dispatchEvent(new Event("change")); },
    clearTrace() { dom.writes.length = 0; dom.layout.mockClear(); dom.animation.mockClear(); },
    poll() { view.render(structuredClone(state)); },
  };
}

afterEach(() => { vi.unstubAllGlobals(); setLocale("zh-CN"); });

const sampleTasks = () => [
  task("task-id-key", { subject: "Subject Needle", owner: alice.id, status: "in_progress", review_status: "in_review",
    write_scopes: ["Scope/Needle.ts"], artifact_paths: ["Artifacts/Proof.md"] }),
  task("task-review", { owner: bob.id, status: "in_progress", review_status: "in_review" }),
  task("task-blocked", { subject: "Other Needle", owner: alice.id, status: "blocked" }),
  task("task-rework", { owner: alice.id, status: "in_progress", review_status: "changes_requested" }),
  task("task-interrupted", { status: "interrupted", owner: "legacy-unknown" }),
  task("task-unclaimed"),
];

describe("board filters", () => {
  it.each(["ID-KEY", "sUbJeCt nEeDlE", "DEV-A", "aLiCe", "SCOPE/NEEDLE.TS", "ARTIFACTS/PROOF.MD"])(
    "matches %s case-insensitively in task fields and resolved labels", needle => {
      const f = mount(sampleTasks().slice(0, 2));
      f.search(` ${needle} `);
      expect(f.ids()).toEqual(["task-id-key"]);
      expect(f.filterFeedback.textContent).toBe("Showing 1 / 2");
    });

  it.each([false, true])("intersects filters and handles count, empty, reset and Esc in kanban=%s", kanban => {
    const f = mount(sampleTasks(), kanban);
    f.selectBucket("in_progress");
    f.search("needle");
    f.selectMember(alice.id);
    f.selectAttention("in_review");
    expect(f.ids()).toEqual(["task-id-key"]);
    expect(f.filterStatus.hidden).toBe(false);
    expect(f.filterFeedback.textContent).toBe("Showing 1 / 6");
    f.selectAttention("changes_requested");
    expect(f.ids()).toEqual([]);
    expect(f.filterFeedback.textContent).toContain("No tasks match");
    const escape = Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape" });
    f.searchInput.dispatchEvent(escape);
    expect(escape.defaultPrevented).toBe(true);
    expect(f.searchInput.value).toBe("");
    expect(f.onClearFocus).not.toHaveBeenCalled();
    expect(f.ids()).toEqual(["task-rework"]);
    f.selectAttention("blocked");
    expect(f.ids()).toEqual(["task-blocked"]);
    f.selectAttention("interrupted");
    expect(f.ids()).toEqual([]);
    f.resetFilters.click();
    expect(f.onClearFocus).toHaveBeenCalledTimes(1);
    expect(f.attentionFilter.value).toBe("");
    expect(f.memberFilter.value).toBe("");
    expect(f.filterStatus.hidden).toBe(true);
    expect(f.ids()).toHaveLength(6);
    f.search("not found");
    f.clearSearch.click();
    expect(f.searchInput.value).toBe("");
    expect(f.clearSearch.disabled).toBe(true);
    expect(f.doc.activeElement).toBe(f.searchInput);
  });

  it("spotlights external focus and reserves hard filters for the member dropdown", () => {
    const tasks = sampleTasks();
    const f = mount(tasks);
    function expectSpotlight(member: UiNode) {
      expect(f.memberFilter.value).toBe("");
      expect(f.ids()).toHaveLength(tasks.length);
      for (const task of tasks) {
        const card = f.card(task.id);
        const focused = task.owner === member.id;
        expect(card.classList.contains("is-member-focus")).toBe(focused);
        expect(card.classList.contains("is-dimmed")).toBe(!focused);
      }
    }

    f.render({ focusedMemberId: alice.id });
    expectSpotlight(alice);
    f.card("task-review").one(".task-owner").click();
    expect(f.onMember).toHaveBeenLastCalledWith(bob.id);
    expectSpotlight(bob);

    f.selectMember(alice.id);
    expect(f.onMember).toHaveBeenLastCalledWith(alice.id);
    expect(f.memberFilter.value).toBe(alice.id);
    expect(f.ids().sort()).toEqual(["task-blocked", "task-id-key", "task-rework"]);
    f.render({ focusedMemberId: alice.id });
    expect(f.memberFilter.value).toBe(alice.id);
    expect(f.ids()).toHaveLength(3);
    f.render({ focusedMemberId: null });
    expect(f.memberFilter.value).toBe("");
    expect(f.ids()).toHaveLength(6);

    f.selectMember(alice.id);
    const unclaimed = f.memberFilter.children.find(option => option.textContent === "Unclaimed")!;
    f.selectMember(unclaimed.value);
    expect(f.onClearFocus).toHaveBeenCalledTimes(1);
    expect(f.ids()).toEqual(["task-unclaimed"]);
    f.poll();
    expect(f.memberFilter.value).toBe(unclaimed.value);
    expect(f.ids()).toEqual(["task-unclaimed"]);
    f.render({ focusedMemberId: bob.id });
    expectSpotlight(bob);

    f.selectMember(alice.id);
    f.render({ focusedMemberId: bob.id });
    expectSpotlight(bob);
    f.selectMember("");
    expect(f.onClearFocus).toHaveBeenCalledTimes(2);
    expect(f.cards().every(card => !card.classList.contains("is-dimmed") && !card.classList.contains("is-member-focus"))).toBe(true);
  });

  it("invalidates path search on a new poll and reveal only discards conflicting filters", () => {
    const tasks = sampleTasks();
    const f = mount(tasks);
    f.search("proof");
    f.render({ tasks: tasks.map(value => ({ ...value, artifact_paths: ["changed.txt"] })) });
    expect(f.ids()).toEqual([]);
    f.search("needle");
    f.selectBucket("completed");
    f.selectMember(bob.id);
    f.selectAttention("in_review");
    f.view.reveal("task-blocked");
    expect(f.searchInput.value).toBe("needle");
    expect(f.memberFilter.value).toBe("");
    expect(f.attentionFilter.value).toBe("");
    expect(f.ids()).toEqual(["task-id-key", "task-blocked"]);
    expect(f.card("task-blocked").scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it("clears extensions when switching boards, including a reused member ID", () => {
    const f = mount(sampleTasks());
    f.search("needle");
    f.selectMember(alice.id);
    f.selectAttention("in_review");
    f.view.resetFilters();
    f.render({ tasks: [task("new-1"), task("new-2", { owner: alice.id })], focusedMemberId: null });
    expect(f.ids()).toEqual(["new-1", "new-2"]);
    expect([f.searchInput.value, f.memberFilter.value, f.attentionFilter.value]).toEqual(["", "", ""]);
    expect(f.filterStatus.hidden).toBe(true);
    // Guard the two integration paths that invoke the reset, without loading main's host/runtime.
    const main = readFileSync(new URL("../ui/main.ts", import.meta.url), "utf8");
    const sessionReset = main.match(/^function clearSessionState\(\)[\s\S]*?^\}/mu)?.[0];
    expect(sessionReset).toContain("renderBoard(true);");
    expect(main).toMatch(/function renderBoard\(resetFilters = false\)[^\n]+\n\s+if \(resetFilters\) taskBoardView\.resetFilters\(\);/u);
    expect(main.slice(main.indexOf("function applySnapshot("))).toContain("renderBoard(boardChanged);");
  });
});

const chain = () => [
  task("done", { status: "completed" }),
  task("prep", { status: "in_progress", blocked_by: ["done"] }),
  task("origin", { status: "blocked", blocked_by: ["prep"] }),
  task("next", { blocked_by: ["origin"] }),
  task("last", { blocked_by: ["next"] }),
  task("other"),
];

describe("board dependency highlighting", () => {
  it("differentiates completed and blocking prerequisites and traverses in both directions", () => {
    const f = mount(chain());
    f.card("origin").dispatchEvent(new Event("pointerenter"));
    expect(f.card("origin").dataset.depRole).toBe("origin");
    expect(f.card("prep").dataset).toMatchObject({ depRole: "upstream", depState: "blocking" });
    expect(f.card("done").dataset).toMatchObject({ depRole: "upstream", depState: "done" });
    expect(f.card("next").dataset.depRole).toBe("downstream");
    expect(f.card("last").dataset.depRole).toBe("downstream");
    expect(f.card("other").dataset.depDim).toBe("true");
    expect(f.card("origin").one(".task-blocked").textContent).toContain("Waiting on 1");
    expect(f.card("origin").one(".task-main").getAttribute("aria-label")).toContain("Waiting on 1");
    f.card("origin").dispatchEvent(new Event("pointerleave"));
    expect(f.cards().every(card => !card.dataset.depRole && !card.dataset.depState && !card.dataset.depDim)).toBe(true);
  });

  it("terminates on loops and treats origin and upstream as higher priority", () => {
    const f = mount([task("a", { blocked_by: ["a", "b"] }), task("b", { blocked_by: ["c"] }), task("c", { blocked_by: ["a"] })]);
    f.card("a").dispatchEvent(new Event("pointerenter"));
    expect(f.card("a").dataset.depRole).toBe("origin");
    expect(f.card("b").dataset.depRole).toBe("upstream");
    expect(f.card("c").dataset.depRole).toBe("upstream");
  });

  it("restores the locked task after previews and never paints, moves rows, or measures on hover/focus", () => {
    const f = mount(chain(), true);
    f.card("origin").one(".task-main").click();
    const before = f.cards();
    const next = f.card("next"), other = f.card("other");
    const keyboard = other.one(".task-main");
    f.clearTrace();
    next.dispatchEvent(new Event("pointerenter"));
    expect(next.dataset.depRole).toBe("origin");
    expect(f.card("origin").dataset.depRole).toBe("upstream");
    const afterFirst = f.writes.length;
    next.dispatchEvent(new Event("pointerenter"));
    expect(f.writes).toHaveLength(afterFirst);
    next.dispatchEvent(new Event("pointerleave"));
    expect(f.card("origin").dataset.depRole).toBe("origin");
    keyboard.focus();
    expect(other.dataset.depRole).toBe("origin");
    f.searchInput.focus();
    expect(f.card("origin").dataset.depRole).toBe("origin");
    expect(f.cards()).toEqual(before);
    expect(f.layout).not.toHaveBeenCalled();
    expect(f.animation).not.toHaveBeenCalled();
    expect(f.writes.length).toBeGreaterThan(0);
    expect(f.writes.every(({ kind }) => /^data:dep(?:Role|Dim|State)$/u.test(kind))).toBe(true);
  });

  it("reports only filtered-out tasks from the snapshot and reveals the chain from a hover preview", () => {
    const tasks = chain();
    tasks[0]!.blocked_by = ["outside-snapshot"];
    const f = mount(tasks);
    f.card("done").dispatchEvent(new Event("pointerenter"));
    expect(f.depsHint.hidden).toBe(true);
    f.selectBucket("in_progress");
    f.selectAttention("blocked");
    const origin = f.card("origin");
    f.clearTrace();
    origin.dispatchEvent(new Event("pointerenter"));
    expect(f.depsHint.hidden).toBe(false);
    expect(f.writes.map(({ kind }) => kind)).toEqual(["data:depRole", "hidden"]);
    origin.dispatchEvent(new Event("pointerleave"));
    expect(f.depsHint.hidden).toBe(false); // The action must remain reachable with the pointer.
    f.revealDeps.click();
    expect(f.ids()).toHaveLength(6);
    expect(f.depsHint.hidden).toBe(true);
    expect(f.doc.activeElement).toBe(origin.one(".task-main"));
    expect(origin.dataset.depRole).toBe("origin");
    expect(f.card("last").dataset.depRole).toBe("downstream");
  });

  it("polls with zero writes, including a visible dependency hint, and caches options by member list and locale", () => {
    const tasks = chain();
    const f = mount(tasks);
    f.card("origin").one(".task-main").click();
    f.selectAttention("blocked");
    expect(f.depsHint.hidden).toBe(false);
    const options = [...f.memberFilter.children];
    f.clearTrace();
    for (let i = 0; i < 20; i++) f.poll();
    expect(f.writes).toEqual([]);
    expect(f.layout).not.toHaveBeenCalled();
    f.render({ nodes: [{ ...alice, state: "thinking" }, bob] });
    expect(f.memberFilter.children).toEqual(options);
    expect(f.writes.some(({ node }) => node === f.memberFilter)).toBe(false);
    setLocale("zh-CN");
    f.view.refreshLocale();
    expect(f.memberFilter.children[0]).not.toBe(options[0]);
    expect(f.memberFilter.children[0]?.textContent).toBe("全部成员");
    f.render({ nodes: [{ ...alice, label: "Alice II" }] });
    expect(f.memberFilter.children.map(child => child.textContent)).toEqual(["全部成员", "未认领", "Alice II"]);
    f.render({ tasks: tasks.map(value => value.id === "origin" ? { ...value, blocked_by: [] } : value) });
    expect(f.depsHint.hidden).toBe(false); // Downstream tasks are still hidden.
    f.render({ tasks: [task("origin", { status: "blocked" })] });
    expect(f.depsHint.hidden).toBe(true);
  });
});
