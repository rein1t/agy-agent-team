/** Real, offline Git fixtures for the v0.6 safety boundaries. */
import { execFileSync } from "node:child_process";
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createWorkspaceTools, prepareWorkspace, resolveManagedWorktreeRoot } from "../src/external/workspace-tools.js";
import { TaskBoard } from "../src/task-board.js";
import { getScopedTaskDiff } from "../src/ui/task-diff.js";
import { checkWorktreeMergeConflicts, gcStaleWorktrees, mergeWorktreeIntoWorkspace } from "../src/worktree-merge.js";

const temp = realpathSync(tmpdir());
const fixtures: string[] = [];
const redact = (text: string) => text;

function fixture(): string {
  const dir = mkdtempSync(join(temp, "v060-fixture-"));
  fixtures.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of fixtures.splice(0).reverse()) {
    const name = basename(dir);
    expect(name).toMatch(/^(?:agent-team-)?v060-fixture-[a-zA-Z0-9]+$/u);
    expect(dirname(dir)).toBe(name.startsWith("agent-team-") ? realpathSync.native(resolveManagedWorktreeRoot()) : temp);
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false",
    "-c", "core.hooksPath=", ...args,
  ], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function repository(initialCommit = true): string {
  const root = fixture();
  git(root, "init", "-b", "main");
  if (initialCommit) {
    writeFileSync(join(root, ".gitignore"), ".agent-team/\n");
    writeFileSync(join(root, "src.txt"), "baseline\n");
    git(root, "add", ".");
    git(root, "commit", "-m", "base");
  }
  return root;
}

async function managed(workspaceRoot: string) {
  const prepared = await prepareWorkspace({ workspaceRoot, mode: "worktree", memberId: "v060-fixture", redact });
  fixtures.push(dirname(prepared.path));
  return prepared;
}

function linked(root: string): string {
  const wt = join(fixture(), "worktree");
  git(root, "worktree", "add", "--detach", wt, "HEAD");
  return wt;
}

function commitChange(wt: string): string {
  writeFileSync(join(wt, "src.txt"), "changed\n");
  git(wt, "commit", "-am", "change");
  return git(wt, "rev-parse", "HEAD");
}

describe("worktree cleanup requires positive evidence", () => {
  it("keeps a live lease and unreached commits, then honors active borrowers and dry runs after merge", async () => {
    const workspaceRoot = repository();
    const tree = await managed(workspaceRoot);
    const worktreePath = tree.path;
    const gc = (activeWorktreePaths: string[] = [], dryRun = false) =>
      gcStaleWorktrees({ workspaceRoot, activeWorktreePaths, dryRun });
    // A different runtime with no activity snapshot must not collect an idle/paused owner.
    expect((await gc()).skipped_paths).toContain(worktreePath);
    const tip = commitChange(worktreePath);
    expect(await tree.cleanup()).toMatchObject({ removed: false });
    expect((await gc()).removed_paths).toEqual([]);
    expect(git(worktreePath, "rev-parse", "HEAD")).toBe(tip);

    await mergeWorktreeIntoWorkspace({ workspaceRoot, worktreePath, strategy: "merge", confirmed: true });
    expect(git(workspaceRoot, "rev-parse", "HEAD")).toBe(tip);
    expect((await gc([resolve(worktreePath, "child", "..")])).skipped_paths).toContain(worktreePath);
    expect(await gc([], true)).toMatchObject({ pruned: false, removed_paths: [worktreePath] });
    expect(existsSync(worktreePath)).toBe(true);
    expect(await gc()).toMatchObject({ pruned: true, removed_paths: [worktreePath] });
    expect(existsSync(worktreePath)).toBe(false);
  }, 35_000);

  it("will not dispose even an unchanged checkout after main moves away from its starting HEAD", async () => {
    const workspaceRoot = repository();
    const tip = commitChange(workspaceRoot);
    const tree = await managed(workspaceRoot);
    git(workspaceRoot, "reset", "--hard", "HEAD^");
    expect(await tree.cleanup()).toMatchObject({ removed: false });
    expect((await gcStaleWorktrees({ workspaceRoot })).removed_paths).toEqual([]);
    expect(git(tree.path, "rev-parse", "HEAD")).toBe(tip);
  }, 20_000);

  it("skips ignored handoffs, locked/attached trees, failed status checks and altered ownership", async () => {
    const workspaceRoot = repository();
    const tree = await managed(workspaceRoot);
    const wt = tree.path;
    const metadata = git(wt, "rev-parse", "--absolute-git-dir");
    const kept = async () => {
      expect((await gcStaleWorktrees({ workspaceRoot })).skipped_paths).toContain(wt);
      expect(existsSync(wt)).toBe(true);
    };
    const handoff = join(wt, ".agent-team", "artifacts", "board", "proof.txt");
    mkdirSync(dirname(handoff), { recursive: true });
    writeFileSync(handoff, "not committed");
    git(workspaceRoot, "config", "status.showUntrackedFiles", "no");
    expect(await tree.cleanup()).toMatchObject({ removed: false });
    await kept();
    expect(readFileSync(handoff, "utf8")).toBe("not committed");
    rmSync(handoff);
    git(workspaceRoot, "worktree", "lock", wt);
    await kept();
    git(workspaceRoot, "worktree", "unlock", wt);
    git(wt, "checkout", "-b", "keep-me");
    await kept();
    git(wt, "checkout", "--detach");
    const index = join(metadata, "index");
    const saved = readFileSync(index);
    writeFileSync(index, "invalid");
    await kept();
    writeFileSync(index, saved);
    writeFileSync(join(metadata, "agent-team-released-v1"), "{}");
    await kept();
    expect(git(workspaceRoot, "branch", "--list")).toContain("keep-me");
  }, 35_000);

  it("does not prune missing registrations or delete clean look-alike worktrees", async () => {
    const workspaceRoot = repository();
    const fake = join(fixture(), "agent-team-worker-abcdef", "worktree");
    git(workspaceRoot, "worktree", "add", "--detach", fake, "HEAD");
    const missing = linked(workspaceRoot);
    rmSync(missing, { recursive: true });
    const result = await gcStaleWorktrees({ workspaceRoot });
    expect(result).toMatchObject({ pruned: false, removed_paths: [] });
    expect(result.skipped_paths).toEqual(expect.arrayContaining([fake, missing]));
    expect(existsSync(fake)).toBe(true);
    expect(git(workspaceRoot, "worktree", "list", "--porcelain")).toContain(basename(dirname(missing)));
  }, 15_000);
});

describe("merge preflight fails closed", () => {
  it.each(["main status", "worktree status", "diff"])("refuses a failed %s and never mutates main", async (failure) => {
    const workspaceRoot = repository();
    const worktreePath = linked(workspaceRoot);
    const opts = { workspaceRoot, worktreePath };
    const before = git(workspaceRoot, "rev-parse", "HEAD");
    commitChange(worktreePath);
    if (failure === "diff") {
      // A parentless commit has no merge base, so `diff main...wt` fails.
      const orphan = git(worktreePath, "commit-tree", "HEAD^{tree}", "-m", "unrelated");
      git(worktreePath, "reset", "--hard", orphan);
    } else {
      const cwd = failure === "main status" ? workspaceRoot : worktreePath;
      writeFileSync(join(git(cwd, "rev-parse", "--absolute-git-dir"), "index"), "invalid");
    }
    expect(await checkWorktreeMergeConflicts(opts)).toMatchObject({ ok: false, can_merge: false });
    await expect(mergeWorktreeIntoWorkspace({ ...opts, strategy: "merge", confirmed: true }))
      .rejects.toMatchObject({ code: "TEAM_CONFLICT" });
    expect(git(workspaceRoot, "rev-parse", "HEAD")).toBe(before);
    expect(readFileSync(join(workspaceRoot, "src.txt"), "utf8")).toBe("baseline\n");
  }, 25_000);

  it("requires can_merge even for a clean, conflict-free empty commit; checks both sides of a rename", async () => {
    const workspaceRoot = repository();
    const worktreePath = linked(workspaceRoot);
    const opts = { workspaceRoot, worktreePath, writeScopes: ["renamed.txt"] };
    git(worktreePath, "commit", "--allow-empty", "-m", "empty");
    expect(await checkWorktreeMergeConflicts(opts)).toMatchObject({ ok: true, can_merge: false });
    await expect(mergeWorktreeIntoWorkspace({ ...opts, strategy: "merge", confirmed: true }))
      .rejects.toMatchObject({ code: "TEAM_CONFLICT" });
    git(worktreePath, "mv", "src.txt", "renamed.txt");
    git(worktreePath, "commit", "-m", "move");
    expect(await checkWorktreeMergeConflicts(opts)).toMatchObject({
      ok: true, can_merge: false, out_of_scope_files: ["src.txt"],
    });
  }, 20_000);
});

describe("scoped task diff", () => {
  it.each([true, false])("shows staged and unstaged changes (has HEAD: %s)", async (hasHead) => {
    const workspaceRoot = repository(hasHead);
    const board = new TaskBoard({ workspaceRoot, boardId: "diff", stateDir: ".agent-team" });
    try {
      const task = await board.createTask({ subject: "Scoped diff", description: "Review", writeScopes: ["src.txt", "new.txt"] });
      writeFileSync(join(workspaceRoot, "src.txt"), "intermediate\n");
      writeFileSync(join(workspaceRoot, "new.txt"), "only staged\n");
      writeFileSync(join(workspaceRoot, "private.txt"), "unrelated\n");
      git(workspaceRoot, "add", "src.txt", "new.txt", "private.txt");
      writeFileSync(join(workspaceRoot, "src.txt"), "final working copy\n");
      const result = await getScopedTaskDiff(board, { taskId: task.id });
      expect(result).toMatchObject({ available: true, scoped: true, truncated: false });
      expect(result.stat).toContain("new.txt");
      expect(result.stat).toContain("src.txt");
      expect(result.patch).toContain("+only staged");
      expect(result.patch).toContain("+final working copy");
      expect(result.patch).not.toContain("unrelated");
      if (hasHead) {
        expect(result.patch).toContain("-baseline");
        expect(result.patch).not.toContain("intermediate");
        expect(result.patch.match(/^diff --git a\/src\.txt /gmu)).toHaveLength(1);
      } else {
        expect(result.patch).toContain("+intermediate");
        expect(result.patch).toContain("-intermediate");
      }
    } finally {
      await board.close();
    }
  }, 15_000);
});

describe("individual file access to current-board artifacts", () => {
  it("does not expose an older board named artifacts or any of its reserved member directories", async () => {
    const workspaceRoot = fixture();
    const attempt = (artifactBoardId: string) => {
      const [write] = createWorkspaceTools({ workspaceRoot, artifactBoardId, allowedTools: ["write_file"], redact });
      return write!.execute("call", { path: `.agent-team/artifacts/${artifactBoardId}/out.md`, content: "result" });
    };
    for (const id of ["transcripts", "external", "SPILL", "activity.json", "journal.jsonl"]) {
      expect((await attempt(id)).isError, id).toBe(true);
    }
    const legacy = join(workspaceRoot, ".agent-team", "artifacts");
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, "journal.jsonl"), "legacy");
    expect((await attempt("worker")).isError).toBe(true);
    expect(existsSync(join(legacy, "worker"))).toBe(false);
  });

  it("permits only this board’s files; extra protected paths, credentials and scopes still win", async () => {
    const root = fixture();
    const base = ".agent-team/artifacts/worker";
    const target = `${base}/out/report.md`;
    const tools = createWorkspaceTools({
      workspaceRoot: root, artifactBoardId: "worker", allowedTools: ["read_file", "write_file", "edit_file", "run_command"],
      protectedPaths: [".agent-team", ".agent-team/worker", `${base}/protected`],
      writeScopeGuard: (name) => !name.endsWith("forbidden.txt"), redact,
    });
    const call = (name: string, args: object) => tools.find((tool) => tool.name === name)!.execute("call", args);
    const write = (path: string) => call("write_file", { path, content: "draft" });
    expect((await write(target)).isError).toBeFalsy();
    expect((await call("edit_file", { path: target, old_text: "draft", new_text: "published" })).isError).toBeFalsy();
    expect((await call("read_file", { path: target })).content[0]).toMatchObject({ text: expect.stringContaining("published") });
    for (const denied of [
      ".agent-team/models.json", ".agent-team/artifacts/worker2/report.md", `${base}/../other/a.txt`,
      `${base}/.env`, `${base}/sub/.git/config`, `${base}/.agent-team/activity.json`, `${base}/protected/out.txt`,
      `${base}/private.pem`, `${base}/forbidden.txt`,
    ]) {
      expect((await write(denied)).isError, denied).toBe(true);
    }
    expect((await call("run_command", { program: "git", args: ["--version"], cwd: `${base}/out` })).details)
      .toMatchObject({ error: { code: "TEAM_UNAUTHORIZED" } });
    const hidden = createWorkspaceTools({ workspaceRoot: root, allowedTools: ["read_file"], redact })[0]!;
    expect((await hidden.execute("id", { path: target })).isError).toBe(true);
    const outside = fixture();
    symlinkSync(outside, join(root, base, "link"), process.platform === "win32" ? "junction" : "dir");
    expect((await write(`${base}/link/report.md`)).isError).toBe(true);
    expect(existsSync(join(outside, "report.md"))).toBe(false);
    const linkedFile = `${base}/hardlink.txt`;
    linkSync(join(root, target), join(root, linkedFile));
    expect((await write(linkedFile)).isError).toBe(true);
    expect((await call("read_file", { path: linkedFile })).isError).toBe(true);
    expect(readFileSync(join(root, target), "utf8")).toBe("published");
  });
});
