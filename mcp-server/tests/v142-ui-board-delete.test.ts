import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { Script } from "node:vm";
import { transformSync } from "esbuild";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyStaticI18n, onLocaleChange, setLocale } from "../ui/i18n/index.js";

const taskBoardHtml = readFileSync(new URL("../ui/task-board.html", import.meta.url), "utf8");
const modal = taskBoardHtml.match(/<dialog\b[^>]*\bid="board-delete"[^>]*>[\s\S]*?<\/dialog>/u)?.[0] ?? "";

afterEach(() => setLocale("zh-CN"));

describe("archived-board delete modal markup", () => {
  it("names the native dialog, describes the target and warning, and makes Cancel the only autofocus action", () => {
    expect(modal).toMatch(/^<dialog\b[^>]*aria-labelledby="board-delete-title"[^>]*aria-describedby="board-delete-note board-delete-target"/u);
    expect(modal).toMatch(/<h2\b[^>]*id="board-delete-title"/u);
    expect(modal).toMatch(/<p\b[^>]*id="board-delete-note"/u);
    expect(modal).toMatch(/<p\b[^>]*id="board-delete-target"/u);
    expect(modal).toMatch(/<bdi id="board-delete-id"><\/bdi>/u);
    expect(modal).toMatch(/<bdi id="board-delete-root"><\/bdi>/u);
    expect(modal).toMatch(/<button\b[^>]*id="board-delete-cancel"[^>]*\bautofocus\b/u);
    expect(modal).toMatch(/<button class="btn btn-danger" id="board-delete-confirm" type="button"/u);
    expect(modal.match(/\bautofocus\b/gu)).toHaveLength(1);
  });

  it("translates the mounted dialog text in place without replacing the target or action nodes", () => {
    const labels = Array.from(modal.matchAll(/data-i18n="([^"]+)">([^<]*)</gu), ([, key, text]) => ({
      textContent: text ?? "", nodeType: 1, childElementCount: 0,
      querySelectorAll: () => [], matches: () => true, closest: () => null,
      getAttribute: (name: string) => name === "data-i18n" ? key ?? null : null,
      hasAttribute: () => false, setAttribute() {}, removeAttribute() {},
    }));
    const dialogDocument = { nodeType: 9, documentElement: { lang: "" }, querySelectorAll: () => labels };
    const cancel = labels.find(label => label.getAttribute("data-i18n") === "common.cancel");
    const confirm = labels.find(label => label.getAttribute("data-i18n") === "chrome.board.deleteConfirm");
    const warning = labels.find(label => label.getAttribute("data-i18n") === "chrome.board.deleteWarning");
    expect(labels).toHaveLength(6);
    const translate = () => applyStaticI18n(dialogDocument);
    translate();
    expect(cancel?.textContent).toBe("取消");
    expect(confirm?.textContent).toBe("永久删除");
    expect(warning?.textContent).toContain("无法撤销");
    const unbind = onLocaleChange(translate);
    try {
      setLocale("en");
      expect(dialogDocument.documentElement.lang).toBe("en");
      expect(cancel?.textContent).toBe("Cancel");
      expect(confirm?.textContent).toBe("Delete Permanently");
      expect(warning?.textContent).toContain("cannot be undone");
      setLocale("zh-CN");
      expect(cancel?.textContent).toBe("取消");
    } finally {
      unbind();
    }
  });
});

// Run the real browser recovery and delete handlers without booting the unrelated MCP panes.
function viewScript(file: string, names: string[]) {
  const source = ts.createSourceFile(file, readFileSync(new URL(`../ui/${file}`, import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
  const methods: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isFunctionDeclaration(node) && names.includes(node.name?.text ?? "")) methods.push(node.getText(source));
    ts.forEachChild(node, visit);
  }
  visit(source);
  return new Script(transformSync(`${methods.join("\n")}\n${names[0]};`, { loader: "ts" }).code);
}

const coordinator = viewScript("main.ts", ["recoverStaleBoard", "recoverBoard", "beginBoardBootstrap", "bootstrapArgs", "bootstrapReply",
  "clearSessionState", "installBoardResult", "updateBoardDirectory", "showNeedsSelection"]);
const readerPath = "../ui/snapshot-reader.ts";
const reader = await import(readerPath);

function recoveryFixture() {
  const state = {
    token: "previous-view", boardId: "archived", workspaceRoot: "/workspace", includeArchived: true,
    snapshot: { archived: true } as object | null, destroyed: false, statusKind: "none", statusMessage: null as string | null,
    sessionGeneration: 1, drafts: { member: "old draft" }, draftVersions: { member: 1 }, workspaces: [], boards: [],
  };
  let reply!: (value: unknown) => void;
  const callServerTool = vi.fn(() => {
    expect(state.token).toBeNull();
    expect(state.snapshot).toBeNull();
    expect(state.boardId).toBe("");
    expect(state.statusKind).toBe("loading");
    return new Promise(resolve => { reply = resolve; });
  });
  const noop = () => {};
  const stopLiveSync = vi.fn(), stopPolling = vi.fn(), startLiveSync = vi.fn();
  const recoverStaleBoard = coordinator.runInNewContext({
    ...reader, state, navigationVersion: 0, directoryVersion: 0,
    elements: { boardSwitcher: { dataset: {} }, workspaceSwitcher: { dataset: {} } },
    callServerTool, boardDraftKey: noop, draftStash: { stow: noop, restore: noop },
    resetSharedTransition: noop, closeMember: noop, freshApproval: noop, updateHeader: noop, renderStatus: noop,
    stopLiveSync, stopPolling, startLiveSync, runPoll: noop, finishConnectionNavigation: noop, updateSettingsPanels: noop,
    invalidateRuntimePolicy: noop, setActivityOpen: noop, invalidateAvatarRequest: noop, clearFocus: noop,
    renderTopology: noop, renderBoard: noop, renderActivity: noop, finishBoardSelection: noop,
    ensureModelAliases: noop, calibrateSurfaceStyle: noop, calibrateLocale: noop, saveLocalePreference: noop,
  }) as () => void;
  return { recoverStaleBoard, state, stopLiveSync, stopPolling, startLiveSync, callServerTool, reply: (value: unknown) => reply(value) };
}

describe("chrome board deletion identity", () => {
  const deleteScript = viewScript("chrome-view.ts", ["confirmBoardDelete", "matchesBoardIdentity"]);
  const boardAt = (workspace_root: string, board_id = "old-board") => ({ board_id, workspace_root, task_count: 1, archived: true });

  function fixture(workspaceRoot: string, option: ReturnType<typeof boardAt>, boards: ReturnType<typeof boardAt>[]) {
    const state = { token: "view", boardId: "old-board", workspaceRoot, destroyed: false, boards };
    const deleteDialog = { open: true };
    const recoverStaleBoard = vi.fn(), refreshBoardsForAutoFollow = vi.fn(), setBoardMenu = vi.fn();
    const confirmBoardDelete = deleteScript.runInNewContext({
      payloadOf: reader.payloadOf, state, pendingDelete: { option, viewToken: state.token },
      deleteDialog, deleteConfirm: { disabled: false }, deleteCancel: null,
      closeBoardDelete: () => { deleteDialog.open = false; },
      callServerTool: async () => ({ structuredContent: { deleted: true, deleted_current: false } }),
      t: (key: string) => key, showToast: vi.fn(), recoverStaleBoard, refreshBoardsForAutoFollow, setBoardMenu,
      elements: { boardSwitcher: { dataset: {} }, boardTrigger: { focus() {} } },
    }) as () => Promise<void>;
    return { state, confirmBoardDelete, recoverStaleBoard, refreshBoardsForAutoFollow, setBoardMenu };
  }

  it("leaves the current POSIX board alone when only the target root's case differs", async () => {
    const current = boardAt("/srv/App");
    const target = boardAt("/srv/app");
    const other = boardAt("/srv/app", "OLD-BOARD");
    const f = fixture(current.workspace_root, target, [current, target, other]);
    await f.confirmBoardDelete();
    expect(f.state.boards).toEqual([current, other]);
    expect(f.recoverStaleBoard).not.toHaveBeenCalled();
    expect(f.refreshBoardsForAutoFollow).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("filters the Windows board and recovers despite directory casing differences", async () => {
    const directoryEntry = boardAt("F:\\Projects\\App", "OLD-BOARD");
    const target = boardAt("f:\\projects\\app");
    const other = boardAt(target.workspace_root, "another-board");
    const f = fixture(directoryEntry.workspace_root, target, [directoryEntry, other]);
    await f.confirmBoardDelete();
    expect(f.state.boards).toEqual([other]);
    expect(f.setBoardMenu).toHaveBeenCalledExactlyOnceWith(false);
    expect(f.recoverStaleBoard).toHaveBeenCalledExactlyOnceWith();
    expect(f.refreshBoardsForAutoFollow).not.toHaveBeenCalled();
  });
});

describe("main board mutation recovery", () => {
  it("clears the stale snapshot and stops polling before bootstrapping without an old token", async () => {
    const f = recoveryFixture();
    f.recoverStaleBoard();
    expect(f.stopLiveSync).toHaveBeenCalledOnce();
    expect(f.callServerTool).toHaveBeenCalledExactlyOnceWith("team_ui_bootstrap", { include_archived: true });
    expect(f.state).toMatchObject({ token: null, boardId: "", workspaceRoot: "", snapshot: null, sessionGeneration: 2, statusKind: "loading" });
    expect(Object.keys(f.state.drafts)).toEqual([]);
    f.reply({ structuredContent: { needs_selection: true, boards: [] } });
    await setImmediate();
    expect(f.state.statusKind).toBe("needs_selection");
    expect(f.state.statusMessage).toBe("chrome.recover.none");
    expect(f.stopPolling).toHaveBeenCalledOnce();
    expect(f.startLiveSync).not.toHaveBeenCalled();
    expect(f.callServerTool).toHaveBeenCalledOnce();
  });

  it("binds live sync to a replacement board if the server offers one", async () => {
    const f = recoveryFixture();
    const replacement = { board_id: "next", workspace_root: "/workspace", task_count: 1 };
    const nextToken = "n".repeat(43);
    f.recoverStaleBoard();
    f.reply({ _meta: { view_token: nextToken }, structuredContent: { ...replacement, boards: [replacement] } });
    await setImmediate();
    expect(f.state).toMatchObject({ token: nextToken, boardId: "next", workspaceRoot: "/workspace" });
    expect(f.state.boards).toEqual([replacement]);
    expect(f.startLiveSync).toHaveBeenCalledOnce();
    expect(f.callServerTool).toHaveBeenCalledOnce();
  });
});
