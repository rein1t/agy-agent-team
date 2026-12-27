import { execFile, spawn, type ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import * as path from "node:path";
import { redactCredentialShapes, type Redactor } from "../redaction-shapes.js";
import { sliceSurrogateSafe } from "../utf16-slice.js";
import { assertCliArguments, readEnvValue, system32Executable, windowsCmdArguments, type CliArgumentPolicy } from "./binary.js";
import { readBoundedLines } from "./jsonl-stream.js";

const WINDOWS = process.platform === "win32";
const CHILD_ENV = new Set([
  "PATH", "PATHEXT", "SYSTEMROOT", "COMSPEC", "WINDIR", "TEMP", "TMP", "TMPDIR", "USERPROFILE", "HOME",
  "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)",
  "COMMONPROGRAMFILES", "OS", "COMPUTERNAME", "USERNAME", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE",
  "PSMODULEPATH", "LANG", "TERM", "TZ", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
]);

export function buildCliChildEnv(env: NodeJS.ProcessEnv, extraAllowedKeys: readonly string[] = [],
  extraAllowedPrefixes: readonly string[] = []): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = Object.create(null);
  const extra = new Set(extraAllowedKeys.map(key => key.toUpperCase()));
  const prefixes = extraAllowedPrefixes.filter(Boolean).map(prefix => prefix.toUpperCase());
  for (const key of Object.keys(env)) {
    const name = key.toUpperCase();
    if (CHILD_ENV.has(name) || name.startsWith("LC_") || extra.has(name) || prefixes.some(prefix => name.startsWith(prefix))) {
      child[key] = env[key];
    }
  }
  const home = (() => { try { return homedir(); } catch { return ""; } })();
  if (WINDOWS) {
    const profile = readEnvValue(child, "USERPROFILE") || home;
    if (profile && !readEnvValue(child, "USERPROFILE")) child.USERPROFILE = profile;
    if (profile && !readEnvValue(child, "LOCALAPPDATA")) child.LOCALAPPDATA = path.join(profile, "AppData", "Local");
  } else if (home && !readEnvValue(child, "HOME")) child.HOME = home;
  return child;
}

interface CliProcessOptions {
  file: string;
  cwd: string;
  args: readonly string[];
  /** Already filtered by the caller with buildCliChildEnv. */
  env: NodeJS.ProcessEnv;
  argumentPolicy: CliArgumentPolicy;
}

export function startCliProcess({ file, cwd, env, args, argumentPolicy }: CliProcessOptions) {
  // Never call spawn with implicit PATH lookup or shell interpretation.
  if (!path.isAbsolute(file)) throw new Error(`Invalid ${argumentPolicy.commandName} executable path.`);
  const options = { cwd, env, windowsHide: true, detached: !WINDOWS };
  if (/\.[cm]?js$/iu.test(file)) {
    assertCliArguments(args, argumentPolicy, { allowRawNative: true });
    return spawn(process.execPath, [file, ...args], options);
  }
  if (WINDOWS && /\.(cmd|bat)$/iu.test(file)) {
    const argv = windowsCmdArguments(file, args, argumentPolicy);
    const interpreter = system32Executable("cmd.exe");
    if (!interpreter) throw new Error("Unable to locate Windows System32 cmd.exe.");
    return spawn(interpreter, argv, { ...options, windowsVerbatimArguments: true });
  }
  const executableName = path.basename(file).replace(/[ .]+$/u, "");
  const allowRawNative = !/\.(?:cmd|bat)$/iu.test(executableName) && !/^cmd(?:\.exe)?$/iu.test(executableName);
  assertCliArguments(args, argumentPolicy, { allowRawNative });
  return spawn(file, args, options);
}

export async function stopProcessTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (!pid) return;
  if (WINDOWS) {
    const taskkill = system32Executable("taskkill.exe");
    if (!taskkill) {
      child.kill();
      return;
    }
    await new Promise<void>(resolve => {
      execFile(taskkill, ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 2000 }, error => {
        if (error) child.kill();
        resolve();
      });
    });
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
    await new Promise(resolve => setTimeout(resolve, 250));
    process.kill(-pid, "SIGKILL");
  } catch {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

export interface CliProcessResult {
  code: number | null;
  stderr: string;
  oversizedLine: boolean;
}

export async function runCliProcess(options: CliProcessOptions & {
  signal?: AbortSignal;
  prompt: string;
  onLine: (line: string) => void;
  onOversizedLine?: () => void;
  redact?: Redactor;
  diagnosticName: string;
}): Promise<CliProcessResult> {
  const { signal, prompt, onLine, redact = redactCredentialShapes } = options;
  signal?.throwIfAborted();
  const child = startCliProcess(options);
  let stderr = "";
  let oversizedLine = false;
  let stopping: Promise<void> | undefined;
  let rejectRun: (error: unknown) => void;
  const promise = new Promise<number | null>((resolve, reject) => {
    rejectRun = reject;
    child.once("close", resolve);
  });
  function fail(error: unknown): void {
    if (stopping) return;
    stopping = stopProcessTree(child);
    rejectRun(error);
  }
  const abort = () => fail(signal?.reason);
  const guarded = <T extends unknown[]>(consume: (...args: T) => void) => (...args: T) => {
    if (stopping) return;
    try { consume(...args); } catch (error) { fail(error); }
  };
  child.on("error", fail);
  child.stdin.on("error", (error: NodeJS.ErrnoException) => {
    // Early exit can close stdin before stderr and the actual exit code arrive.
    if (error.code === "EPIPE" || error.code === "ERR_STREAM_DESTROYED" || (WINDOWS && error.code === "EOF")) return;
    fail(error);
  });
  child.stdout.on("error", fail);
  child.stderr.on("error", fail);
  const appendError = guarded((text: string) => { stderr = sliceSurrogateSafe(stderr + "\n" + redact(text), -4096); });
  readBoundedLines(child.stderr, appendError, () => appendError(`Oversized ${options.diagnosticName} diagnostic omitted.`));
  readBoundedLines(child.stdout, guarded(onLine), guarded(() => {
    oversizedLine = true;
    options.onOversizedLine?.();
  }));
  signal?.addEventListener("abort", abort, { once: true });
  try {
    if (signal?.aborted) abort();
    else {
      try { child.stdin.end(prompt, "utf8"); } catch (error) { fail(error); }
    }
    const code = await promise;
    signal?.throwIfAborted();
    return { code, stderr, oversizedLine };
  } finally {
    signal?.removeEventListener("abort", abort);
    if (stopping) {
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      await stopping;
    }
  }
}
