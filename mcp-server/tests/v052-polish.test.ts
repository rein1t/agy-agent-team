import { ZH_CN } from "../ui/i18n/locales/zh-CN.js";
/**
 * Antigravity Agent Team v0.5.2 — Liquid Glass 2.0 & UX Polish Acceptance Tests.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PLUGIN_VERSION, type UiEvent, type UiNode, type UiSnapshot, type UiTask } from "../src/ui/contract.js";
import {
  ACTIVITY_FILTER_OPTIONS,
  collectAttentionItems,
  collectDismissSignatures,
  extractNodeErrorSummary,
  filterActivityEvents,
} from "../ui/attention.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const UI_DIR = path.join(REPO_ROOT, "mcp-server", "ui");
const LIQUID_GLASS_CSS_PATH = path.join(UI_DIR, "liquid-glass.css");
const LIQUID_GLASS_CSS = fs.readFileSync(LIQUID_GLASS_CSS_PATH, "utf8");
const LIQUID_GLASS_TS = fs.readFileSync(path.join(UI_DIR, "liquid-glass.ts"), "utf8");
const STYLES_CSS = fs.readFileSync(path.join(UI_DIR, "styles.css"), "utf8");
const TASK_BOARD_HTML = fs.readFileSync(path.join(UI_DIR, "task-board.html"), "utf8");
const CHROME_TS = fs.readFileSync(path.join(UI_DIR, "chrome-view.ts"), "utf8");
const MEMBER_TS = fs.readFileSync(path.join(UI_DIR, "member-view.ts"), "utf8");
const SETTINGS_TS = fs.readFileSync(path.join(UI_DIR, "settings-view.ts"), "utf8");
const BOARD_VIEW_TS = fs.readFileSync(path.join(UI_DIR, "board-view.ts"), "utf8");

function makeNode(overrides: Partial<UiNode> = {}): UiNode {
  return {
    id: "m-1",
    label: "Builder",
    role: "external",
    kind: "external",
    state: "idle",
    avatar_key: "default",
    task_ids: [],
    logs: [],
    ...overrides,
  } as UiNode;
}

describe("v0.5.2 — Liquid Glass 2.0 Clear Glass, translucency, soft blue accent & scrollbars", () => {
  it("restores Clear Glass SVG refraction without !important blur override and stays within 40 KiB", () => {
    const bytes = fs.statSync(LIQUID_GLASS_CSS_PATH).size;
    expect(bytes).toBeLessThanOrEqual(40 * 1024);

    // Floating pills should not be overridden with blur(14px) !important
    expect(LIQUID_GLASS_CSS).not.toMatch(/\.header-board-pill[\s\S]{0,200}backdrop-filter:\s*blur\(14px\)\s*!important/u);

    // Panel/card aurora translucency & panel-top/panel-bottom glass
    expect(LIQUID_GLASS_CSS).toContain("--lg-panel-bg: rgba(255, 255, 255, 0.44)");
    expect(LIQUID_GLASS_CSS).toContain("--lg-panel-bg: rgba(14, 22, 38, 0.40)");
    expect(LIQUID_GLASS_CSS).toContain(":is(.panel-top, .panel-bottom)");

    // Unified soft cornflower/mist blue accent
    expect(LIQUID_GLASS_CSS).toContain("--gold: #4a80e8");
    expect(LIQUID_GLASS_CSS).toContain("--gold: #6aa6f8");

    // Global scrollbar unification: Firefox-only @supports fallback so Chromium uses ::-webkit-scrollbar
    expect(LIQUID_GLASS_CSS).toContain("@supports not selector(::-webkit-scrollbar)");
    expect(LIQUID_GLASS_CSS).toContain("::-webkit-scrollbar-button");

    // v0.5.1 new components covered by Liquid Glass
    for (const selector of [
      ".attention-banner",
      ".stats-popover",
      ".topology-compact-btn",
    ]) {
      expect(LIQUID_GLASS_CSS).toContain(selector);
    }
  });
});

describe("v0.5.2 — Attention dismiss, error summary & member recovery banner", () => {
  it("extracts concrete error summary and provides stable signatures for dismissible Attention items", () => {
    // 明确可操作条件（P-3）：外部 error 成员仍可发信，因此必须保留节点级 P2 与签名。
    const errNode = makeNode({
      id: "m-err",
      label: "Architect",
      state: "error",
      logs: [{ at: "2026-12-11T10:00:00Z", state: "error", label: "HTTP 429 rate limit exceeded" }],
      can_message: true,
    });
    expect(extractNodeErrorSummary(errNode)).toBe("HTTP 429 rate limit exceeded");

    const snap = {
      board_id: "b-1",
      title: "Test",
      status: "active",
      runtime_connected: true,
      task_count: 0,
      nodes: [errNode],
      tasks: [],
      edges: [],
      activity: [],
      summary: { total: 0, pending: 0, in_progress: 0, completed: 0, blocked: 0 },
    } as unknown as UiSnapshot;

    const items = collectAttentionItems(snap);
    expect(items).toHaveLength(1);
    expect(items[0]?.detail).toContain("HTTP 429 rate limit exceeded");
    expect(items[0]?.signature).toContain("m-err");

    expect(CHROME_TS).toContain("dismissedAttentionKeys");
    expect(CHROME_TS).toContain("collectDismissSignatures");
    expect(CHROME_TS).not.toContain('"全部忽略"');
    expect(MEMBER_TS).toContain("member-recovery-banner");
  });

  it("labels the collapsed multi-item dismiss action 忽略全部 while single and expanded rows stay 忽略", () => {
    expect(CHROME_TS).toContain('items.length > 1 && !state.attentionExpanded ? t("attention.dismissAll") : t("attention.dismiss")');
    expect(ZH_CN["attention.dismissAll"]).toBe("忽略全部");
    expect(ZH_CN["attention.dismiss"]).toBe("忽略");
    expect(CHROME_TS).toContain('t("attention.dismissAllHint")');
    expect(ZH_CN["attention.dismissAllHint"]).toBe("忽略全部待处理项");
    expect(CHROME_TS).not.toContain('"全部忽略"');

    const draft = (revision: number) => collectAttentionItems({
      board_id: "b-draft",
      title: "Draft board",
      status: "active",
      nodes: [],
      tasks: [],
      edges: [],
      activity: [],
      plan: { status: "draft", revision, task_count: 2 },
      summary: { total: 0, pending: 0, in_progress: 0, completed: 0, blocked: 0 },
    } as unknown as UiSnapshot);
    const first = draft(4)[0]!;
    const next = draft(5)[0]!;
    expect(first.actionLabel).toBe("查看计划");
    expect(collectDismissSignatures([first, next], false)).toEqual([first.signature, next.signature]);
    expect(collectDismissSignatures(draft(4), true, first.signature)).toEqual([first.signature]);
    expect(next.signature).not.toBe(first.signature);
  });
});

describe("v0.5.2 Hotfix — True SVG refraction, shell radius, button contrast, dismiss & 3-bucket activity filter", () => {
  it("defines every --lg-r-* variable referenced by styles.css inside liquid-glass.css and restores --lg-r-shell", () => {
    expect(LIQUID_GLASS_CSS).toContain("--lg-r-shell: 20px");
    expect(STYLES_CSS).toContain("var(--lg-r-shell, 20px)");

    const referencedVars = new Set(
      [...STYLES_CSS.matchAll(/var\((--lg-r-[a-z0-9-]+)(?:,[^)]*)?\)/gu)].map((m) => m[1]!),
    );
    expect(referencedVars.size).toBeGreaterThan(0);
    for (const varName of referencedVars) {
      expect(LIQUID_GLASS_CSS, `${varName} must be defined in liquid-glass.css`).toMatch(
        new RegExp(`${varName}\\s*:`, "u"),
      );
    }
  });

  it("removes Chromium backdrop-refraction blockers and rebuilds SVG <filter> with href set before append", () => {
    expect(LIQUID_GLASS_CSS).not.toContain("isolation: isolate");
    expect(LIQUID_GLASS_CSS).not.toContain("will-change: backdrop-filter");
    expect(LIQUID_GLASS_CSS).not.toMatch(/\.lg-glass[\s\S]{0,400}&::before\s*\{[^}]*z-index:\s*-1/u);
    expect(LIQUID_GLASS_CSS).not.toMatch(/:is\(\.panel-top,\s*\.panel-bottom\)\s*\{[^}]*backdrop-filter/u);

    expect(LIQUID_GLASS_TS).toContain("binding.filter?.remove()");
    expect(LIQUID_GLASS_TS).toContain("createRefractionFilter(binding.id, uri)");
    expect(LIQUID_GLASS_TS).not.toMatch(/svg\("feImage",\s*\{[^}]*x:\s*"0%"/u);
  });

  it("keeps primary buttons high-contrast on hover/focus without falling back to --lg-card-bg-hover", () => {
    expect(LIQUID_GLASS_CSS).toContain(":where(.btn,.as-button:not(.as-thumbnail,.as-binding-label),.ms-button,.web-settings-button)");
    expect(LIQUID_GLASS_CSS).toMatch(
      /\.btn\.btn-primary[\s\S]{0,400}&:is\(:hover,:focus-visible\):not\(:disabled\)\{[^}]*background:linear-gradient[^}]*color:#ffffff/u,
    );
    expect(LIQUID_GLASS_CSS).toMatch(
      /&:is\(:hover,\s*:focus-visible\):not\(:disabled\)\s*\{\s*background:\s*linear-gradient\(180deg,\s*#8cc0fc,\s*#669ef0\);\s*color:\s*#061322;/u,
    );
  });

  it("dismisses all attention items when collapsed and only the targeted item when expanded", () => {
    // 两条告警均可操作：运行时已连接，两个成员均可发信。
    const snap = {
      board_id: "b-1",
      title: "Test",
      status: "active",
      runtime_connected: true,
      task_count: 0,
      nodes: [
        makeNode({ id: "m-1", label: "A", state: "error", block_reason: "err A", can_message: true }),
        makeNode({ id: "m-2", label: "B", state: "blocked", block_reason: "blk B", can_message: true }),
      ],
      tasks: [],
      edges: [],
      activity: [],
      summary: { total: 0, pending: 0, in_progress: 0, completed: 0, blocked: 0 },
    } as unknown as UiSnapshot;

    const items = collectAttentionItems(snap);
    expect(items).toHaveLength(2);
    expect(collectDismissSignatures(items, false, items[0]!.signature)).toEqual(items.map((i) => i.signature));
    expect(collectDismissSignatures(items, true, items[0]!.signature)).toEqual([items[0]!.signature]);
    expect(collectDismissSignatures(items, true, items[1]!.signature)).toEqual([items[1]!.signature]);
  });

  it("P-3 counterexample: drops an inactive historical external error member from attention signatures without hiding its error detail", () => {
    const ghost = makeNode({
      id: "ext:ghost",
      label: "Ghost",
      kind: "external",
      state: "error",
      task_ids: ["t-done"],
      logs: [{ at: "2026-12-11T10:00:00Z", state: "error", label: "HTTP 429 rate limit exceeded" }],
      can_message: false,
      can_continue: false,
      can_resume: false,
      can_switch_model: false,
      can_kill: false,
    });
    const snap = {
      board_id: "b-1",
      title: "Test",
      status: "active",
      runtime_connected: true,
      task_count: 1,
      nodes: [ghost],
      tasks: [{ id: "t-done", subject: "Docs", status: "completed", owner: "ext:ghost", write_scopes: [], depends_on: [] }],
      edges: [],
      activity: [],
      summary: { total: 1, pending: 0, in_progress: 0, completed: 1, blocked: 0 },
    } as unknown as UiSnapshot;

    const items = collectAttentionItems(snap);
    expect(items).toEqual([]);
    expect(collectDismissSignatures(items, false)).toEqual([]);
    // 异常详情仍可查：摘要函数与节点日志保持不变。
    expect(ghost.logs).toHaveLength(1);
    expect(extractNodeErrorSummary(ghost)).toBe("HTTP 429 rate limit exceeded");

    // 反例：同一节点只要有真实动作（可发信），必须继续保留告警条目与可忽略签名。
    const reachable = { ...ghost, can_message: true };
    const withAction = collectAttentionItems({ ...snap, nodes: [reachable] } as unknown as UiSnapshot);
    expect(withAction.map((item) => item.id)).toEqual(["p2:node:ext:ghost"]);
    expect(collectDismissSignatures(withAction, false)).toEqual([withAction[0]!.signature]);
  });

  it("exposes exactly 3 fixed activity filters (全部 / Team Lead / 其他) and filters events accurately", () => {
    expect(ACTIVITY_FILTER_OPTIONS.map((o) => o.label)).toEqual(["全部", "Team Lead", "其他"]);

    const nodes = [
      makeNode({ id: "lead-1", label: "Team Lead", kind: "lead" }),
      makeNode({ id: "ext-1", label: "a6api/deepseek-v4.1-flash-1017", kind: "external" }),
    ];
    const tasks = [
      { id: "t-lead", subject: "Plan", status: "in_progress", owner: "lead-1", write_scopes: [], depends_on: [] },
      { id: "t-ext", subject: "Code", status: "in_progress", owner: "ext-1", write_scopes: [], depends_on: [] },
    ] as unknown as UiTask[];
    const events = [
      { at: "2026-12-11T10:00:00Z", kind: "plan", label: "Plan proposed" },
      { at: "2026-12-11T10:01:00Z", kind: "message", member_id: "lead-1", label: "Lead dispatch" },
      { at: "2026-12-11T10:02:00Z", kind: "claim", task_id: "t-lead", label: "Lead task" },
      { at: "2026-12-11T10:03:00Z", kind: "tool", member_id: "ext-1", label: "Worker edit" },
      { at: "2026-12-11T10:04:00Z", kind: "complete", task_id: "t-ext", label: "Worker done" },
    ] as unknown as UiEvent[];

    expect(filterActivityEvents(events, nodes, tasks, "all")).toHaveLength(5);
    expect(filterActivityEvents(events, nodes, tasks, "lead").map((e) => e.label)).toEqual([
      "Plan proposed",
      "Lead dispatch",
      "Lead task",
    ]);
    expect(filterActivityEvents(events, nodes, tasks, "others").map((e) => e.label)).toEqual([
      "Worker edit",
      "Worker done",
    ]);
  });
});

describe("v0.5.2 — Token bar proportion, layout toggle copy, compact split & narrow polish", () => {
  it("computes proportional Token IN/OUT bars instead of hardcoded 100%", () => {
    expect(MEMBER_TS).not.toContain('fill.style.width = "100%"');
    expect(MEMBER_TS).toContain("tokenRow(\"IN\", inTok, false, inTok / maxTok, inPct)");
    expect(MEMBER_TS).toContain("tokenRow(\"OUT\", outTok, true, outTok / maxTok, outPct)");
  });

  it("renames board layout toggle to clear dual-state copy (看板视图 / 列表视图)", () => {
    expect(BOARD_VIEW_TS).toContain('isKanban ? t("board.layout.kanban") : t("board.layout.list")');
    expect(ZH_CN["board.layout.kanban"]).toBe("看板视图");
    expect(ZH_CN["board.layout.list"]).toBe("列表视图");
    expect(TASK_BOARD_HTML).toContain("列表视图");
    expect(TASK_BOARD_HTML).not.toContain(">三列<");
  });

  it("fixes split-mode compact crew grid gap and hides compact toggle in topology/tasks modes", () => {
    expect(STYLES_CSS).toContain("52px minmax(min-content, 1fr)");
    expect(STYLES_CSS).toContain('.view-main:is([data-mode="topology"], [data-mode="tasks"]) .topology-compact-btn { display: none; }');
    expect(STYLES_CSS).toContain("--stage-top: 98px");
  });
});

describe("Settings declutter & plugin version", () => {
  it("removes accent presets, custom price controls and model document preview", () => {
    expect(TASK_BOARD_HTML).not.toContain('id="accent-presets"');
    expect(TASK_BOARD_HTML).not.toContain('id="pricing-block"');
    expect(TASK_BOARD_HTML).not.toContain('id="price-rate"');
    expect(SETTINGS_TS).not.toContain("PRICE_RATE_KEY");

    expect(TASK_BOARD_HTML).not.toContain("model-doc");
  });

  it("bumps plugin version to 1.3.0 consistently", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as { version: string };
    const plugin = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "plugin.json"), "utf8")) as { version: string };
    expect(pkg.version).toBe("1.3.0");
    expect(plugin.version).toBe(pkg.version);
    expect(PLUGIN_VERSION).toBe(pkg.version);
  });
});
