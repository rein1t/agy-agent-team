import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { requestHttpViaConfiguredProxy, requestViaConfiguredProxy } from "../src/external/proxy-transport.js";
import { fetchPublicPage, validatePublicTarget, type PublicFetchDependencies } from "../src/external/public-fetch.js";
import { checkDangerousCommand, checkReadOnlyToolCall } from "../src/external/tool-guards.js";

vi.mock(import("../src/external/proxy-transport.js"), async (original) => ({
  ...await original(), requestViaConfiguredProxy: vi.fn(), requestHttpViaConfiguredProxy: vi.fn(),
}));

describe("read-only git option boundaries", () => {
  const check = (args: string[]) => checkReadOnlyToolCall("run_command", { program: "git", args });
  const commands = (cases: string[][]) => cases.map((args) => ({ args, command: `git ${args.join(" ")}` }));

  it.each(commands([
    ["status", "-u"],
    ["diff", "-u"],
    ["diff", "-M", "-C"],
    ["show", "-C", "HEAD"],
    ["log", "-m", "-5"],
    ["ls-files", "-m", "-d"],
    ["grep", "-c", "foo"],
    ["grep", "-n", "TODO", "--", "src/"],
    ["grep", "-n", "--", "-Osh"],
    ["grep", "-i", "-l", "-E", "TODO"],
    ["grep", "-F", "--", "--open-files-in-pager=sh"],
    ["--no-pager", "diff", "-C50%"],
    ["diff", "--", "--output"],
  ]))("allows $command", ({ args }) => {
    expect(check(args).blocked).toBe(false);
  });

  it.each(commands([
    ["-C", "/tmp", "status"],
    ["-C/tmp", "status"],
    ["-c", "core.pager=sh", "log"],
    ["-ccore.pager=sh", "log"],
    ["--config-env=core.pager=GIT_PAGER", "log"],
    ["--exec-path=/tmp", "status"],
    ["--git-dir", "/tmp/.git", "status"],
    ["--work-tree=/tmp", "status"],
    ["--namespace=fixture", "show"],
    ["--bare", "status"],
    ["--paginate", "log"],
    ["--pager", "log"],
  ]))("blocks the global option in $command", ({ args }) => {
    expect(check(args)).toMatchObject({ blocked: true, reason: expect.stringContaining(`refuses the git option "${args[0]}"`) });
  });

  it.each(["--output=/tmp/x", "--ext-diff", "--textconv", "--upload-pack=fixture"])(
    "blocks post-subcommand option %s", (option) => {
      expect(check(["diff", option])).toMatchObject({ blocked: true, reason: expect.stringContaining(`refuses the git option "${option}"`) });
    });

  it.each(commands([
    ["grep", "-Osh", "TODO"],
    ["grep", "-O", "sh", "TODO"],
    ["grep", "-nOsh", "TODO"],
    ["grep", "-iO", "TODO"],
    ["grep", "--open-files-in-pager=sh", "TODO"],
    ["grep", "--open-files-in-pager", "sh", "TODO"],
    ["grep", "--open-files-in-page", "TODO"],
  ]))("blocks the pager option in $command", ({ args }) => {
    expect(check(args)).toMatchObject({ blocked: true, reason: expect.stringContaining(`refuses the git option "${args[1]}"`) });
  });

  it.each(commands([
    ["branch", "-D", "main"],
    ["branch", "-u", "origin/main"],
    ["--no-pager", "branch", "-D", "main"],
  ]))("blocks branch mutation in $command", ({ args }) => {
    expect(check(args)).toMatchObject({ blocked: true, reason: expect.stringContaining("may only list branches") });
  });
});

it.each([
  { args: ["-C", "/tmp", "reset", "--hard"], reason: "git reset --hard" },
  { args: ["-ccolor.ui=never", "push", "--force"], reason: "git push --force" },
  { args: ["--git-dir", "/tmp/.git", "clean", "-fd"], reason: "git clean -f" },
])("keeps the danger guard for $reason after a global option", ({ args, reason }) => {
  expect(checkDangerousCommand("git", args)).toMatchObject({ blocked: true, reason: expect.stringContaining(reason) });
});

describe("read-only git branch", () => {
  const blocked = (...args: string[]) => checkReadOnlyToolCall("run_command", { program: "git", args: ["branch", ...args] }).blocked;

  it.each(["--set-upstream-to=origin/main", "-uorigin/main", "-vuorigin/main", "--track=inherit", "--unset-upstream",
    "--edit-description", "--create-reflog", "-vd", "-vD", "-vm", "-vM", "-vc", "-vC", "-vf", "branch"])(
    "blocks write or non-list argument %s", (arg) => { expect(blocked(arg)).toBe(true); });

  it("keeps listing, display and combined read-only flags", () => {
    for (const args of [[], ["--list"], ["-avv"], ["-r", "--sort=-committerdate"], ["--show-current"], ["--merged"], ["--format=%(refname)"]]) {
      expect(blocked(...args), args.join(" ")).toBe(false);
    }
  });
});

const target = "https://page.fixture.test/doc";
const env = { HTTPS_PROXY: "http://proxy.fixture.test", HTTP_PROXY: "http://proxy.fixture.test" };
const policy = { allowProxyFakeIp: true, env };
const identity = (text: string) => text;
const fake = { address: "198.18.0.1", family: 4 };
const publicIp = { address: "93.184.216.34", family: 4 };
const blockedDestination = { code: "web_fetch_blocked_destination" };
const network = () => ({ lookup: vi.fn<PublicFetchDependencies["lookup"]>(), request: vi.fn<PublicFetchDependencies["request"]>() });
function reply(location?: string): IncomingMessage {
  return Object.assign(Readable.from([Buffer.from("ok")]), {
    statusCode: location ? 302 : 200, headers: location ? { location } : { "content-type": "text/plain" },
  }) as unknown as IncomingMessage;
}

describe("web_fetch proxy target checks", () => {
  afterEach(() => { vi.resetAllMocks(); });

  it.each(["127.0.0.1", "169.254.169.254", "::1", "fe80::1", "10.0.0.1", "192.168.1.1", "172.16.0.1", "fc00::1", "0.0.0.0"])(
    "rejects %s in DNS and literals before reader or proxy requests", async (address) => {
      const deps = network();
      const v6 = address.includes(":");
      deps.lookup.mockResolvedValue([publicIp, fake, { address, family: v6 ? 6 : 4 }]);
      for (const url of [target, `https://${v6 ? `[${address}]` : address}/`]) {
        await expect(validatePublicTarget(url, identity, undefined, deps, policy)).rejects.toMatchObject(blockedDestination);
        await expect(fetchPublicPage(url, identity, undefined, deps, policy)).rejects.toMatchObject(blockedDestination);
      }
      expect(deps.lookup.mock.calls).toEqual([["page.fixture.test."], ["page.fixture.test."]]);
      expect(deps.request).not.toHaveBeenCalled();
      expect(requestViaConfiguredProxy).not.toHaveBeenCalled();
    });

  it("rejects local names and literal Fake-IP without DNS", async () => {
    const deps = network();
    for (const host of ["localhost", "test.local", fake.address]) {
      await expect(fetchPublicPage(`http://${host}/`, identity, undefined, deps, policy)).rejects.toMatchObject(blockedDestination);
    }
    expect(deps.lookup).not.toHaveBeenCalled();
    expect(requestHttpViaConfiguredProxy).not.toHaveBeenCalled();
  });

  it("allows public and Fake-IP DNS and rechecks every proxy redirect", async () => {
    const deps = network();
    deps.lookup.mockResolvedValueOnce([fake]).mockResolvedValueOnce([fake]).mockResolvedValueOnce([publicIp])
      .mockResolvedValueOnce([{ address: "169.254.169.254", family: 4 }]);
    vi.mocked(requestViaConfiguredProxy).mockResolvedValueOnce(reply("http://next.fixture.test/"));
    vi.mocked(requestHttpViaConfiguredProxy).mockResolvedValueOnce(reply("/other"));
    await expect(validatePublicTarget(target, identity, undefined, deps, policy)).resolves.toBe(target);
    await expect(fetchPublicPage(target, identity, undefined, deps, policy)).rejects.toMatchObject(blockedDestination);
    expect(deps.lookup.mock.calls).toEqual([["page.fixture.test."], ["page.fixture.test."], ["next.fixture.test."], ["next.fixture.test."]]);
    expect(requestViaConfiguredProxy).toHaveBeenCalledTimes(1);
    expect(requestHttpViaConfiguredProxy).toHaveBeenCalledTimes(1);
    expect(deps.request).not.toHaveBeenCalled();
  });

  it.each(["ENOTFOUND", "EAI_AGAIN"])("delegates %s only to a selected proxy", async (code) => {
    const deps = network();
    deps.lookup.mockRejectedValue(Object.assign(new Error("no DNS"), { code }));
    vi.mocked(requestViaConfiguredProxy).mockResolvedValueOnce(reply());
    await expect(validatePublicTarget(target, identity, undefined, deps, policy)).resolves.toBe(target);
    await expect(fetchPublicPage(target, identity, undefined, deps, policy)).resolves.toMatchObject({ text: "ok" });
    for (const direct of [{ allowProxyFakeIp: false, env }, { ...policy, env: { ...env, NO_PROXY: "page.fixture.test" } }]) {
      await expect(fetchPublicPage(target, identity, undefined, deps, direct)).rejects.toMatchObject({ code: "web_fetch_network_error" });
    }
    expect(deps.lookup).toHaveBeenCalledTimes(4);
    expect(requestViaConfiguredProxy).toHaveBeenCalledTimes(1);
    expect(deps.request).not.toHaveBeenCalled();
  });

  it("fails closed for empty answers, family mismatch and other DNS failures", async () => {
    const deps = network();
    deps.lookup.mockResolvedValueOnce([]).mockResolvedValueOnce([{ ...fake, family: 6 }])
      .mockRejectedValueOnce(Object.assign(new Error("resolver"), { code: "EACCES" }));
    await expect(validatePublicTarget(target, identity, undefined, deps, policy)).rejects.toMatchObject(blockedDestination);
    await expect(fetchPublicPage(target, identity, undefined, deps, policy)).rejects.toMatchObject(blockedDestination);
    await expect(fetchPublicPage(target, identity, undefined, deps, policy)).rejects.toMatchObject({ code: "web_fetch_network_error" });
    expect(requestViaConfiguredProxy).not.toHaveBeenCalled();
  });
});

it("follows a global models symlink but rejects the same workspace link", async () => {
  const root = mkdtempSync(join(tmpdir(), "e2-links-"));
  const globalConfigPath = join(root, "models.json");
  const workspace = join(root, "project");
  const source = join(root, "synthetic.json");
  try {
    mkdirSync(join(workspace, ".agent-team"), { recursive: true });
    writeFileSync(source, JSON.stringify({ models: { fixture: {
      protocol: "openai-completions", baseUrl: "https://api.fixture.test/v1", modelId: "fixture-model", apiKey: "fixture-value",
    } } }));
    const windows = process.platform === "win32";
    const workspacePath = join(workspace, ".agent-team", "models.json");
    const links = new Set([globalConfigPath]);
    // Windows file symlinks require privileges. Emulate lstat and POSIX O_NOFOLLOW
    // for the two fixture paths only, keeping real descriptor reads and parsing.
    if (windows) {
      const fs = await import("node:fs");
      const noFollow = 0x20000;
      vi.doMock("node:fs", () => ({ ...fs, constants: { ...fs.constants, O_NOFOLLOW: noFollow },
        lstatSync(path: string) {
          return links.has(path) ? { isSymbolicLink: () => true } : fs.lstatSync(path, { throwIfNoEntry: false });
        },
        openSync(path: string, flags: number) {
          if (links.has(path) && (flags & noFollow)) throw Object.assign(new Error("symlink"), { code: "ELOOP" });
          return fs.openSync(links.has(path) ? source : path, flags & ~noFollow);
        },
      }));
      vi.stubGlobal("process", Object.create(process, { platform: { value: "linux" } }));
    } else symlinkSync(source, globalConfigPath, "file");
    const { loadModelRegistry } = await import("../src/external/config.js");
    const load = () => loadModelRegistry(workspace, { globalConfigPath, env: {} });
    expect(load().getModel("fixture").modelId).toBe("fixture-model");
    if (windows) links.add(workspacePath);
    else symlinkSync(source, workspacePath, "file");
    expect(load).toThrow("workspace models config must not be a symbolic link");
  } finally {
    vi.unstubAllGlobals();
    vi.doUnmock("node:fs");
    rmSync(root, { recursive: true, force: true });
  }
});
