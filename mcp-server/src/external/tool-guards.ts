/**
 * Runtime security guards for the external teammate `beforeToolCall` hook (SPEC 5.4).
 *
 * The guards are deliberately pure, synchronous and dependency-free so they can be
 * unit-tested in isolation and so a guard can never itself throw a tool into a
 * half-written state: every function returns a {@link GuardDecision} instead of
 * raising. `blocked: true` makes the agent loop emit an error tool result for that
 * call and continue, which is what keeps one destructive command from killing the
 * whole teammate session.
 *
 * Three independent concerns live here:
 *
 * 1. {@link checkDangerousCommand} — a `run_command` danger guard. It refuses the
 *    command shapes that can destroy the workspace, the machine or the team state
 *    (`rm -rf /`, `git reset --hard`, privilege escalation, pipe-to-shell, disk
 *    formatting, inline shell evaluation) while leaving ordinary work untouched.
 * 2. {@link checkReadOnlyToolCall} — the read-only member lock. A read-only member
 *    may not write files at all, and `run_command` is narrowed to an explicit
 *    allowlist of read-only programs instead of a denylist.
 * 3. {@link WRITE_TOOLS} / {@link extractWriteTargetPath} — the write-scope gate
 *    inputs, shared with the runtime's `write_scopes` check.
 *
 * Nothing here reads the file system, the environment or the team state, so the
 * guards cannot be influenced by the content they are inspecting.
 */

/** One guard verdict. `reason` is shown to the model as the blocked tool result. */
export interface GuardDecision {
  readonly blocked: boolean;
  readonly reason?: string;
}

/** Tools that create or modify workspace files. */
export const WRITE_TOOLS: ReadonlySet<string> = new Set<string>(["write_file", "edit_file"]);

const ALLOW: GuardDecision = Object.freeze({ blocked: false });

function blocked(reason: string): GuardDecision {
  return { blocked: true, reason };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/* -------------------------------------------------------------------------- */
/* Command classification tables                                              */
/* -------------------------------------------------------------------------- */

/** Privilege escalation wrappers: never allowed inside a teammate session. */
const PRIVILEGE_PROGRAMS: ReadonlySet<string> = new Set<string>([
  "sudo",
  "su",
  "doas",
  "runas",
  "pkexec",
  "gksudo",
  "gksu",
]);

/** Shell binaries: refused as soon as they would evaluate an inline string. */
const SHELL_PROGRAMS: ReadonlySet<string> = new Set<string>([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "csh",
  "tcsh",
  "fish",
  "busybox",
  "cmd",
  "powershell",
  "pwsh",
  "wsl",
]);

/** Programs that format, repartition or overwrite raw disks. */
const DISK_PROGRAMS: ReadonlySet<string> = new Set<string>([
  "dd",
  "fdisk",
  "sfdisk",
  "cfdisk",
  "gdisk",
  "sgdisk",
  "parted",
  "wipefs",
  "blkdiscard",
  "diskpart",
  "format",
]);

/** Programs that stop or restart the host. */
const SYSTEM_PROGRAMS: ReadonlySet<string> = new Set<string>([
  "shutdown",
  "reboot",
  "poweroff",
  "halt",
  "init",
]);

/** Destructive verbs accepted by `systemctl`/`service`. */
const SYSTEM_DESTRUCTIVE_VERBS: readonly string[] = [
  "poweroff",
  "reboot",
  "halt",
  "shutdown",
  "kexec",
  "isolate",
  "rescue",
  "emergency",
];

/** Programs that fetch remote content, and therefore commonly feed a shell pipe. */
const DOWNLOAD_PROGRAMS: ReadonlySet<string> = new Set<string>([
  "curl",
  "wget",
  "iwr",
  "invoke-webrequest",
  "invoke-restmethod",
  "aria2c",
  "fetch",
]);

/** Programs allowed by the read-only `run_command` allowlist. */
const READ_ONLY_PROGRAMS: ReadonlySet<string> = new Set<string>([
  "rg",
  "grep",
  "cat",
  "head",
  "tail",
  "wc",
  "ls",
  "dir",
  "pwd",
  "echo",
  "find",
]);

/** Git subcommands that never write to the repository or the workspace. */
const READ_ONLY_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set<string>([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
  "grep",
  "branch",
]);

/** `git branch` flags that create, delete, rename or retarget a branch. */
const GIT_BRANCH_MUTATING_FLAGS = new Set([
  "-d",
  "-D",
  "-m",
  "-M",
  "-f",
  "-c",
  "-C",
  "-u",
  "-t",
  "--delete",
  "--force",
  "--move",
  "--copy",
  "--set-upstream-to",
  "--unset-upstream",
  "--track",
  "--edit-description",
]);

// Accept whole display options only. In particular, every letter of a combined
// short option must be read-only, and a positional name could create a branch.
const BRANCH_LIST_OPTIONS = new Set([
  "--list", "--show-current", "--all", "--remotes", "--verbose", "--quiet", "--ignore-case",
  "--no-color", "--no-column", "--no-abbrev", "--omit-empty",
]);
const BRANCH_LIST_VALUE = /^--(?:abbrev|color|column|contains|no-contains|merged|no-merged|points-at|sort|format)(?:=.+)?$/u;

/** `git` global options whose next token is a value, not the subcommand. */
const GIT_VALUE_FLAGS: ReadonlySet<string> = new Set<string>([
  "-C",
  "-c",
  "--config-env",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
  "--super-prefix",
]);

/** `find` primaries that execute programs or delete files. */
const FIND_DESTRUCTIVE_PRIMARIES: readonly string[] = [
  "-delete",
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls",
];

/** Any argument that pipes downloaded or generated text into a shell. */
const PIPE_TO_SHELL_PATTERN =
  /\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|ksh|csh|tcsh|fish|pwsh|powershell|cmd)\b/iu;

/** Inline shell evaluation markers. */
const INLINE_SHELL_FLAGS: readonly string[] = [
  "-c",
  "/c",
  "-command",
  "-encodedcommand",
  "--command",
];

const POWER_SHELL_EVAL_PATTERN = /\b(?:iex|invoke-expression)\b/iu;

/** Stop at the script boundary: subsequent flags belong to the script. */
function hasInlineShellOption(program: string, args: readonly string[]): boolean {
  if (program === "bash") {
    for (const arg of args) {
      if (arg === "--" || arg === "-" || !arg.startsWith("-")) break;
      if (/^-[A-Za-z]+$/u.test(arg) && arg.includes("c")) return true;
    }
  } else if (program === "pwsh" || program === "powershell") {
    for (const arg of args) {
      if (/^-(?:f|file)$/iu.test(arg) || !arg.startsWith("-")) break;
      if (arg.toLowerCase() === "-enc") return true;
    }
  }
  return false;
}

/* -------------------------------------------------------------------------- */
/* Small parsing helpers                                                      */
/* -------------------------------------------------------------------------- */

/** Lowercased, extension-free file name of a program, so `RM.EXE` is still `rm`. */
function bareProgram(program: string): string {
  const trimmed = program.trim();
  if (trimmed.length === 0) return "";
  const segments = trimmed.split(/[\\/]+/u);
  const leaf = segments[segments.length - 1] ?? trimmed;
  return leaf.toLowerCase().replace(/\.(?:exe|com|bat|cmd)$/u, "");
}

/** Argument tokens as trimmed strings; a non-string entry is dropped. */
function normalizeArgs(args: readonly string[]): string[] {
  const result: string[] = [];
  for (const entry of args) {
    if (typeof entry !== "string") continue;
    result.push(entry.trim());
  }
  return result;
}

/** Short flag letters (`-rf` becomes `rf`), keeping case for `chmod -R`. */
function shortFlags(args: readonly string[]): string {
  let letters = "";
  for (const entry of args) {
    if (/^-[A-Za-z]+$/u.test(entry)) letters += entry.slice(1);
  }
  return letters;
}

/** Long flags, lowercased and including the leading dashes. */
function longFlags(args: readonly string[]): Set<string> {
  const result = new Set<string>();
  for (const entry of args) {
    if (entry.startsWith("--")) result.add(entry.toLowerCase());
  }
  return result;
}

/** Positional (non-flag) arguments. Only treats `/flag` as a switch when explicitly requested for Windows commands. */
function positionalArgs(args: readonly string[], allowWindowsSlashFlags = false): string[] {
  const result: string[] = [];
  let afterDoubleDash = false;
  for (const entry of args) {
    if (entry.length === 0) continue;
    if (!afterDoubleDash && entry === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (afterDoubleDash) {
      result.push(entry);
      continue;
    }
    if (entry === "/" || entry === "-") {
      result.push(entry);
      continue;
    }
    if (entry.startsWith("-")) continue;
    if (allowWindowsSlashFlags && /^\/[a-z0-9?:_-]+$/iu.test(entry)) continue;
    result.push(entry);
  }
  return result;
}

/** A path whose recursive deletion escapes the workspace or the whole machine. */
function isDangerousTarget(target: string): boolean {
  const value = target.trim();
  if (value.length === 0) return false;
  if (value === "/" || value === "/*" || value === "~" || value === "~/" || value === "~\\") return true;
  if (value === "." || value === ".." || value === "../" || value === "..\\") return true;
  if (value === "$HOME" || value === "${HOME}" || value === "%USERPROFILE%") return true;
  if (value.startsWith("$HOME/") || value.startsWith("${HOME}/") || value.startsWith("$HOME\\")) return true;
  if (value.startsWith("%USERPROFILE%\\") || value.startsWith("%USERPROFILE%/")) return true;
  // Drive roots ("C:", "C:\", "C:/") and UNC shares.
  if (/^[A-Za-z]:$/u.test(value) || /^[A-Za-z]:[\\/]*$/u.test(value)) return true;
  if (value.startsWith("\\\\") || value.startsWith("//")) return true;
  // Any absolute path, POSIX or Windows.
  if (value.startsWith("/") || value.startsWith("\\")) return true;
  if (/^[A-Za-z]:[\\/]/u.test(value)) return true;
  const segments = value.split(/[\\/]+/u);
  return segments.includes("..");
}

/** True when `git` would delete branches or move a ref backwards. */
function gitMutationReason(subcommand: string, args: readonly string[]): string | undefined {
  const shorts = shortFlags(args);
  const longs = longFlags(args);
  if (subcommand === "reset" && (longs.has("--hard") || args.includes("--hard"))) {
    return "git reset --hard discards uncommitted work";
  }
  if (subcommand === "push") {
    const forced =
      longs.has("--force") ||
      longs.has("--force-with-lease") ||
      longs.has("--force-if-includes") ||
      args.some((entry) => entry.toLowerCase().startsWith("--force")) ||
      shorts.toLowerCase().includes("f");
    if (forced) return "git push --force rewrites remote history";
  }
  if (subcommand === "clean") {
    const hasForce = longs.has("--force") || shorts.toLowerCase().includes("f");
    const hasDirsOrIgnored = shorts.includes("d") || shorts.includes("x") || shorts.includes("X");
    if (hasForce && hasDirsOrIgnored) return "git clean -f -d/-x deletes untracked files";
  }
  return undefined;
}

/** The first non-option token after `git` and its index in the argument list. */
function gitSubcommand(args: readonly string[]): { subcommand: string; subcommandIndex: number } | undefined {
  let index = 0;
  while (index < args.length) {
    const entry = args[index];
    if (entry === undefined) return undefined;
    if (entry.length === 0) {
      index += 1;
      continue;
    }
    if (GIT_VALUE_FLAGS.has(entry)) {
      index += 2;
      continue;
    }
    if (entry.startsWith("-")) {
      index += 1;
      continue;
    }
    return { subcommand: entry.toLowerCase(), subcommandIndex: index };
  }
  return undefined;
}

/* -------------------------------------------------------------------------- */
/* Danger guard (`run_command`)                                               */
/* -------------------------------------------------------------------------- */

function checkRm(args: readonly string[]): GuardDecision | undefined {
  const shorts = shortFlags(args);
  const longs = longFlags(args);
  const recursive = longs.has("--recursive") || /[rR]/u.test(shorts);
  if (!recursive) return undefined;
  const targets = positionalArgs(args);
  const dangerous = targets.filter((target) => isDangerousTarget(target));
  if (dangerous.length === 0) return undefined;
  return blocked(
    "Blocked by the runtime safety guard: a recursive delete targets \"" +
      dangerous[0] +
      "\", which is outside the workspace or a system location. Delete only workspace-relative paths inside your task's scope.",
  );
}

function checkWindowsDelete(program: string, args: readonly string[]): GuardDecision | undefined {
  const lowered = args.map((entry) => entry.toLowerCase());
  const recursive = lowered.includes("/s") || lowered.includes("-r") || lowered.includes("/r");
  if (!recursive) return undefined;
  const dangerous = positionalArgs(args, true).filter((target) => isDangerousTarget(target));
  if (dangerous.length === 0) return undefined;
  return blocked(
    "Blocked by the runtime safety guard: " +
      program +
      " /s targets \"" +
      dangerous[0] +
      "\", which is a drive root, a parent directory or a system location.",
  );
}

function checkDiskAndSystem(program: string, args: readonly string[]): GuardDecision | undefined {
  if (program === "dd" || DISK_PROGRAMS.has(program) || program.startsWith("mkfs")) {
    return blocked(
      "Blocked by the runtime safety guard: \"" +
        program +
        "\" can overwrite a disk or a partition and is never allowed in a teammate session.",
    );
  }
  if (SYSTEM_PROGRAMS.has(program)) {
    return blocked(
      "Blocked by the runtime safety guard: \"" + program + "\" would stop or restart the host machine.",
    );
  }
  if (program === "systemctl" || program === "service") {
    const lowered = args.map((entry) => entry.toLowerCase());
    if (lowered.some((entry) => SYSTEM_DESTRUCTIVE_VERBS.includes(entry))) {
      return blocked(
        "Blocked by the runtime safety guard: \"" +
          program +
          "\" would power off, reboot or isolate the host machine.",
      );
    }
  }
  return undefined;
}

function checkKill(program: string, args: readonly string[]): GuardDecision | undefined {
  if (program !== "kill" && program !== "pkill" && program !== "killall") return undefined;
  const isKillSignal = (value: string): boolean => /^(?:0*9|(?:sig)?kill)$/iu.test(value);
  let kills = false;
  let protectedPid = false;
  let options = true;
  for (let index = 0; index < args.length; index += 1) {
    const arg = (args[index] ?? "").toLowerCase();
    if (options) {
      if (arg === "--") {
        options = false;
        continue;
      }
      if (arg === "-s" || arg === "--signal") {
        const value = args[index + 1];
        if (value !== undefined && value !== "--") {
          kills ||= isKillSignal(value);
          index += 1;
        }
        continue;
      }
      if (arg.startsWith("--signal=")) {
        kills ||= isKillSignal(arg.slice("--signal=".length));
        continue;
      }
      if ((arg.startsWith("-s") && isKillSignal(arg.slice(2).replace(/^=/u, ""))) ||
          (arg.startsWith("-") && isKillSignal(arg.slice(1)))) {
        kills = true;
        continue;
      }
    }
    // Unlike generic positionalArgs, do not drop signed numeric targets.
    protectedPid ||= /^[+-]?(?:0+|0*1)$/u.test(arg);
  }
  if (!kills) return undefined;
  if (program === "pkill" || program === "killall") {
    return blocked(
      "Blocked by the runtime safety guard: \"" +
        program +
        " -9\" would kill unrelated processes. Target one known pid without -9 instead.",
    );
  }
  if (protectedPid) {
    return blocked(
      "Blocked by the runtime safety guard: killing pid 1, 0 or every process would take down the machine.",
    );
  }
  return undefined;
}

/**
 * Refuses destructive `run_command` shapes without terminating the session.
 *
 * The verdict is intentionally conservative about *targets*: `rm -rf build` is
 * ordinary build hygiene, while `rm -rf /` or `rm -rf ../..` is refused.
 */
export function checkDangerousCommand(program: string, args: readonly string[]): GuardDecision {
  if (typeof program !== "string") return ALLOW;
  const bare = bareProgram(program);
  if (bare.length === 0) return ALLOW;
  const argv = normalizeArgs(Array.isArray(args) ? args : []);

  const privilege = PRIVILEGE_PROGRAMS.has(bare);
  if (privilege) {
    return blocked(
      "Blocked by the runtime safety guard: privilege escalation with \"" +
        bare +
        "\" is not permitted. Work inside the workspace with your own permissions.",
    );
  }

  // Pipe-to-shell and download-exec: checked on every argument of every program so
  // `curl https://x | sh`, `wget -qO- https://x | bash` and `echo ... | pwsh` all match.
  if (argv.some((entry) => PIPE_TO_SHELL_PATTERN.test(entry))) {
    return blocked(
      "Blocked by the runtime safety guard: piping downloaded or generated text into a shell executes untrusted code. Download the file, review it, then run it explicitly.",
    );
  }
  if (DOWNLOAD_PROGRAMS.has(bare) && argv.some((entry) => entry.includes("|"))) {
    return blocked(
      "Blocked by the runtime safety guard: \"" + bare + "\" must not be combined with a shell pipe.",
    );
  }

  if (bare === "rm") {
    const rm = checkRm(argv);
    if (rm !== undefined) return rm;
  }
  if (bare === "del" || bare === "erase" || bare === "rmdir" || bare === "rd") {
    const windowsDelete = checkWindowsDelete(bare, argv);
    if (windowsDelete !== undefined) return windowsDelete;
  }
  if (bare === "git") {
    const git = gitSubcommand(argv);
    if (git !== undefined) {
      const reason = gitMutationReason(git.subcommand, argv);
      if (reason !== undefined) {
        return blocked("Blocked by the runtime safety guard: " + reason + ".");
      }
    }
  }
  if (bare === "chmod") {
    const shorts = shortFlags(argv);
    const longs = longFlags(argv);
    const recursive = longs.has("--recursive") || shorts.includes("R");
    const mode = positionalArgs(argv)[0] ?? "";
    const worldWritable = ["777", "0777", "a+rwx", "ugo+rwx", "o+rwx", "rwxrwxrwx"].includes(mode);
    if (recursive && worldWritable) {
      return blocked(
        "Blocked by the runtime safety guard: recursively making files world-writable (" +
          bare +
          " -R " +
          mode +
          ") is not permitted.",
      );
    }
  }
  if (bare === "chown" || bare === "chgrp") {
    const shorts = shortFlags(argv);
    const recursive = longFlags(argv).has("--recursive") || shorts.includes("R");
    const targets = positionalArgs(argv).slice(1).filter((target) => isDangerousTarget(target));
    if (recursive && targets.length > 0) {
      return blocked(
        "Blocked by the runtime safety guard: a recursive ownership change targets \"" +
          (targets[0] ?? "") +
          "\", which is outside the workspace or a system location.",
      );
    }
  }

  const diskOrSystem = checkDiskAndSystem(bare, argv);
  if (diskOrSystem !== undefined) return diskOrSystem;

  const kill = checkKill(bare, argv);
  if (kill !== undefined) return kill;

  if (SHELL_PROGRAMS.has(bare)) {
    const lowered = argv.map((entry) => entry.toLowerCase());
    const inline = lowered.some((entry) => INLINE_SHELL_FLAGS.includes(entry))
      || hasInlineShellOption(bare, argv);
    const powershellEval = argv.some((entry) => POWER_SHELL_EVAL_PATTERN.test(entry));
    if (inline || powershellEval) {
      return blocked(
        "Blocked by the runtime safety guard: inline shell evaluation (\"" +
          bare +
          "\" with -c/-Command/-EncodedCommand/iex) is not permitted. Call the program directly instead.",
      );
    }
  }

  return ALLOW;
}

/* -------------------------------------------------------------------------- */
/* Read-only role lock                                                        */
/* -------------------------------------------------------------------------- */

const GIT_READ_ONLY_FORBIDDEN_GLOBAL_FLAGS = new Set([
  "--config-env",
  "--exec-path",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--paginate",
  "--pager",
  "--bare",
]);

const GIT_READ_ONLY_FORBIDDEN_SUBCOMMAND_FLAGS = new Set([
  "--upload-pack",
  "--ext-diff",
  "--textconv",
  "--output",
  "--open-files-in-pager",
]);

const RG_READ_ONLY_FORBIDDEN_FLAGS = new Set([
  "--pre",
  "--pre-glob",
  "--hostname-bin",
]);

function hasForbiddenOption(
  args: readonly string[],
  forbidden: ReadonlySet<string>,
  extras?: (entry: string, flag: string) => boolean,
): string | undefined {
  for (const entry of args) {
    if (entry === "--") break;
    const lower = entry.toLowerCase();
    const eqIndex = lower.indexOf("=");
    const flag = eqIndex >= 0 ? lower.slice(0, eqIndex) : lower;
    if (forbidden.has(flag) || extras?.(entry, flag)) {
      return entry;
    }
  }
  return undefined;
}

function readOnlyRunCommand(program: string, args: readonly string[]): GuardDecision {
  const bare = bareProgram(program);
  const denied = (detail: string): GuardDecision =>
    blocked(
      "Blocked by the read-only role lock: run_command " +
        detail +
        ". A read-only member may only run " +
        "git status|diff|log|show|rev-parse|ls-files|grep|branch (no -D/-d/-m/-f or config/exec overrides), " +
        "rg (no --pre), grep, cat, head, tail, wc, ls, dir, pwd, echo, and find without -delete/-exec.",
    );

  if (bare.length === 0) return denied("must name an allowed program");
  if (bare === "git") {
    const git = gitSubcommand(args);
    // Before the subcommand, -c changes configuration and -C changes directory.
    // Match both case-sensitive spellings, with separate or attached values.
    const forbiddenGlobalFlag = hasForbiddenOption(
      args.slice(0, git?.subcommandIndex), GIT_READ_ONLY_FORBIDDEN_GLOBAL_FLAGS, (entry) => /^-[cC]/u.test(entry),
    );
    if (forbiddenGlobalFlag !== undefined) {
      return denied("refuses the git option \"" + forbiddenGlobalFlag + "\"");
    }
    if (git === undefined) return denied("needs a read-only git subcommand");
    const { subcommand, subcommandIndex } = git;
    if (!READ_ONLY_GIT_SUBCOMMANDS.has(subcommand)) {
      return denied("refuses the mutating git subcommand \"" + subcommand + "\"");
    }
    const options = args.slice(subcommandIndex + 1);
    // git grep accepts the pager in short option bundles and as an abbreviated long option.
    const forbiddenFlag = hasForbiddenOption(options, GIT_READ_ONLY_FORBIDDEN_SUBCOMMAND_FLAGS,
      subcommand === "grep" ? (entry, flag) => /^-[^-]*O/u.test(entry)
        || (flag.startsWith("--") && "--open-files-in-pager".startsWith(flag)) : undefined,
    );
    if (forbiddenFlag !== undefined) {
      return denied("refuses the git option \"" + forbiddenFlag + "\"");
    }
    if (subcommand === "branch") {
      if (hasForbiddenOption(options, GIT_BRANCH_MUTATING_FLAGS) !== undefined ||
          options.some((arg) => !/^-[alrqvi]+$/u.test(arg) && !BRANCH_LIST_OPTIONS.has(arg) && !BRANCH_LIST_VALUE.test(arg))) {
        return denied("may only list branches");
      }
    }
    return ALLOW;
  }
  if (bare === "rg") {
    const forbiddenFlag = hasForbiddenOption(args, RG_READ_ONLY_FORBIDDEN_FLAGS);
    if (forbiddenFlag !== undefined) {
      return denied("refuses the rg option \"" + forbiddenFlag + "\"");
    }
    return ALLOW;
  }
  if (bare === "find") {
    const destructive = args.find((entry) => FIND_DESTRUCTIVE_PRIMARIES.includes(entry));
    if (destructive !== undefined) return denied("refuses the destructive find primary \"" + destructive + "\"");
    return ALLOW;
  }
  if (READ_ONLY_PROGRAMS.has(bare)) return ALLOW;
  return denied("only allows the read-only command allowlist, not \"" + bare + "\"");
}

/**
 * Enforces the read-only role lock.
 *
 * A read-only member cannot write files, and its `run_command` is restricted to an
 * explicit allowlist instead of a denylist, so a new destructive program is refused
 * by default rather than allowed by omission.
 */
export function checkReadOnlyToolCall(toolName: string, args: unknown): GuardDecision {
  const name = typeof toolName === "string" ? toolName.trim() : "";
  if (WRITE_TOOLS.has(name)) {
    return blocked(
      "Blocked by the read-only role lock: " +
        name +
        " is a write tool and this member was spawned with read_only: true. Report findings instead of writing files.",
    );
  }
  if (name !== "run_command") return ALLOW;
  if (!isRecord(args)) {
    return blocked(
      "Blocked by the read-only role lock: run_command arguments must be an object with a program and an args array.",
    );
  }
  const program = args.program;
  if (typeof program !== "string" || program.trim().length === 0) {
    return blocked("Blocked by the read-only role lock: run_command must name an allowed program.");
  }
  const rawArgs = args.args;
  let argv: string[] = [];
  if (rawArgs !== undefined) {
    if (!Array.isArray(rawArgs) || rawArgs.some((entry) => typeof entry !== "string")) {
      return blocked("Blocked by the read-only role lock: run_command args must be an array of strings.");
    }
    argv = (rawArgs as string[]).map((entry) => entry.trim());
  }
  return readOnlyRunCommand(program, argv);
}

/* -------------------------------------------------------------------------- */
/* Write-scope helpers                                                        */
/* -------------------------------------------------------------------------- */

/** Candidate argument keys that name a write target across the workspace tools. */
const WRITE_PATH_KEYS: readonly string[] = ["path", "file_path", "target_path", "filePath", "targetPath"];

/** The workspace-relative write target of a write_file or edit_file call. */
export function extractWriteTargetPath(args: unknown): string | undefined {
  if (!isRecord(args)) return undefined;
  for (const key of WRITE_PATH_KEYS) {
    const value = args[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}
