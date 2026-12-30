import { statSync } from "node:fs";
import * as path from "node:path";

const WINDOWS = process.platform === "win32";

/** Windows environment snapshots are case-insensitive; an exact match wins. */
export function readEnvValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name];
  if (typeof direct === "string") return direct;
  if (!WINDOWS) return undefined;
  const wanted = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === wanted && typeof env[key] === "string") return env[key];
  }
  return undefined;
}

export function candidateStat(file: string) {
  try { return statSync(file, { throwIfNoEntry: false }); } catch { return undefined; }
}

export function system32Executable(name: "cmd.exe" | "taskkill.exe"): string | undefined {
  if (!WINDOWS || (name !== "cmd.exe" && name !== "taskkill.exe")) return undefined;
  // Only the host Windows directory is trusted, not PATH, COMSPEC or cwd.
  for (const variable of ["SYSTEMROOT", "WINDIR"]) {
    const root = readEnvValue(process.env, variable);
    if (!root || !/^[a-z]:[\\/]/iu.test(root)) continue;
    const file = path.join(root, "System32", name);
    if (candidateStat(file)?.isFile()) return file;
  }
  return undefined;
}

export interface CliBinarySpec {
  readonly binaryEnvVars: readonly string[];
  readonly defaultBinNames: readonly string[];
  /** A populated override for one of these keys is authoritative even when stale. */
  readonly strictBinaryEnvVars?: readonly string[];
  readonly platformCandidates?: (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => Iterable<string>;
  readonly preferPathBeforePlatformCandidates?: boolean;
  /** Ordered, trusted suffixes, not executable types supplied by the environment. */
  readonly pathExtensions?: readonly string[];
}

const isAbsolute = (file: string): boolean => path.isAbsolute(file) && (!WINDOWS || /^(?:[a-z]:[\\/]|[\\/]{2})/iu.test(file));

function executable(file: string): boolean {
  const stat = candidateStat(file);
  return !!stat?.isFile() && (WINDOWS || (stat.mode & 0o111) !== 0 || /\.[cm]?js$/iu.test(file));
}

function resolvePlatformCandidate(env: NodeJS.ProcessEnv, spec: CliBinarySpec): string | undefined {
  for (const file of spec.platformCandidates?.(env, process.platform) ?? []) {
    if (isAbsolute(file) && executable(file)) return file;
  }
  return undefined;
}

function resolvePathCandidate(env: NodeJS.ProcessEnv, spec: CliBinarySpec): string | undefined {
  const extensions = spec.pathExtensions ?? (WINDOWS ? [".exe", ".com", ".cmd", ".bat", ""] : [""]);
  for (const entry of readEnvValue(env, "PATH")?.split(path.delimiter) ?? []) {
    const dir = entry.replace(/^"|"$/gu, "");
    if (!isAbsolute(dir)) continue;
    for (const name of spec.defaultBinNames) {
      const suffixes = path.extname(name) ? [""] : extensions;
      for (const ext of suffixes) {
        const file = path.join(dir, name + ext);
        if (executable(file)) return file;
      }
    }
  }
  return undefined;
}

export function resolveCliBinary(env: NodeJS.ProcessEnv, spec: CliBinarySpec): string | undefined {
  for (const key of spec.binaryEnvVars) {
    const value = readEnvValue(env, key)?.trim();
    if (!value) continue;
    if (executable(value)) return path.resolve(value);
    if (spec.strictBinaryEnvVars?.includes(key)) return undefined;
  }
  return spec.preferPathBeforePlatformCandidates === true
    ? resolvePathCandidate(env, spec) ?? resolvePlatformCandidate(env, spec)
    : resolvePlatformCandidate(env, spec) ?? resolvePathCandidate(env, spec);
}

export interface CliArgumentPolicy {
  readonly commandName: string;
  /** Adapter-specific semantics, evaluated before even probing the executable. */
  readonly validate?: (arg: string, previous: string | undefined) => void;
  /** Opt in to generated config assignments; the common shell-safe grammar still applies. */
  readonly allowsAssignment?: (arg: string, previous: string | undefined) => boolean;
  /** Allow otherwise-invalid arguments only for a direct native launch. */
  readonly allowsRawNativeArg?: (arg: string, previous: string | undefined) => boolean;
  /** Allow additional shell-safe arguments; control characters and cmd metacharacters remain forbidden. */
  readonly allowsSafeArg?: (arg: string, previous: string | undefined) => boolean;
}

export function assertCliArguments(args: readonly string[], policy: CliArgumentPolicy, { allowRawNative = false }: {
  allowRawNative?: boolean;
} = {}): void {
  for (const [index, arg] of args.entries()) {
    if (arg.includes("\0")) throw new Error(`Invalid ${policy.commandName} command argument.`);
    const previous = args[index - 1];
    policy.validate?.(arg, previous);
    const assignment = policy.allowsAssignment?.(arg, previous);
    if ((assignment ? /^(?:[a-z_]+="[a-z-]+"|[a-z_]+=\{\})$/u : /^[A-Za-z0-9._:/@-]+$/u).test(arg)) continue;
    if (!assignment && (
      (!/[\x00-\x1f\x7f"%!^&|<>()]/u.test(arg) && policy.allowsSafeArg?.(arg, previous) === true)
      || (allowRawNative === true && policy.allowsRawNativeArg?.(arg, previous) === true)
    )) continue;
    throw new Error(`Invalid ${policy.commandName} command argument.`);
  }
}

export function windowsCmdArguments(file: string, args: readonly string[], policy: CliArgumentPolicy): string[] {
  assertCliArguments(args, policy);
  if (!/^(?:[a-z]:[\\/]|[\\/]{2})/iu.test(file) || /[\x00"%!\r\n]/u.test(file)) {
    throw new Error(`Invalid ${policy.commandName} executable path.`);
  }
  // cmd /s strips just the outer pair, retaining the quotes around the script path.
  const command = ['"' + file + '"', ...args.map(arg => '"' + arg.replaceAll('"', '\\"') + '"')].join(" ");
  return ["/d", "/v:off", "/s", "/c", '"' + command + '"'];
}
