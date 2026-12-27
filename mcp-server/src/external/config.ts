/**
 * External model configuration for Phase 1.5.
 *
 * Two JSON files are merged, workspace over global, exactly as SPEC 5.1 requires:
 *
 *   1. global:    ~/.gemini/config/agent-team/models.json
 *   2. workspace: <workspace>/.agent-team/models.json
 *
 * A workspace replacement must retain the global endpoint and credentials. New
 * aliases can reference ENV only at globally configured origins. Both layers are validated; a
 * broken workspace file is a hard error and never a silent fallback.
 *
 * Security rules enforced here:
 *
 *   - credentials never become part of a returned model object. They live in a
 *     private closure and are only reachable through getApiKey(alias);
 *   - public summaries expose the endpoint origin (scheme://host[:port]) only, never
 *     a path, query, fragment or userinfo, and every summary field is redacted;
 *   - an entry whose alias, model id or base URL would embed a loaded credential is
 *     rejected, so a callable alias and the HTTP request body can never carry a key;
 *   - one redactor knows every loaded credential, including credentials of entries
 *     that were overridden and credentials first observed when getApiKey handed one
 *     out, so the key that is sent is always redactable; callers must use it before
 *     serializing anything;
 *   - diagnostics name the environment variable, never a value, and echo an alias
 *     only when it is a plain alias-shaped label; arbitrary keys stay unprinted;
 *   - an environment reference is resolved lazily, so listing models still works on
 *     a machine where only some providers are configured, and no environment value
 *     is read unless an entry explicitly names it through apiKeyEnv;
 *   - a provider entry never falls back to an unrelated provider environment
 *     variable: only the variable named by that entry is consulted;
 *   - plain http is accepted only for a loopback host, so a credential is never sent
 *     in clear text to a remote endpoint;
 *   - the workspace file must be a regular file inside the workspace: symbolic
 *     links, hardlinks and realpath escapes are rejected.
 *
 * The module is pure Node: it reads local files and never touches the network.
 */

import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { TeamError } from "../types.js";
import { createConfigParseCache, readConfigBytes, RUNTIME_POLICY_DEFAULTS, sameConfigVersion } from "../runtime-policy.js";
import { isLoopbackHost } from "./configured-json.js";
import { EXTERNAL_PROTOCOLS as PROTOCOLS, type ExternalProtocol } from "./protocols.js";
import { redactionRuleFingerprint } from "./redaction-rule-fingerprint.js";
import { MAX_MODEL_ALIAS_LENGTH, REDACTED, redactCredentialShapes, type Redactor, type RedactionRuleObserver } from "./redaction-shapes.js";

export type { ExternalProtocol } from "./protocols.js";
export { MAX_MODEL_ALIAS_LENGTH, redactCredentialShapes, type Redactor } from "./redaction-shapes.js";

/** Explicitly configurable tools, separate from the four fixed board tools. */
export const WORKSPACE_TOOL_NAMES = Object.freeze([
  "read_file", "edit_file", "write_file", "run_command",
  "list_dir", "grep_search", "find_files", "git_status", "git_diff",
  "web_fetch", "web_search", "team_send_message",
] as const);

export type WorkspaceToolName = (typeof WORKSPACE_TOOL_NAMES)[number];
export const TURN_REASONING_EFFORTS = ["off", "low", "medium", "high", "xhigh", "max"] as const;
export type TurnReasoningEffort = (typeof TURN_REASONING_EFFORTS)[number];

/**
 * Reasoning effort accepted by pi-ai (ThinkingLevel plus "off"). The value is
 * validated here and passed through unchanged; pi-ai decides what a provider
 * actually supports.
 */
export type ReasoningEffort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** A fully resolved, credential-free model entry. */
export interface ExternalModelConfig {
  readonly alias: string;
  readonly protocol: ExternalProtocol;
  /** Absolute http(s) origin plus path, without a trailing slash or credentials. */
  readonly baseUrl: string;
  readonly modelId: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly contextWindow: number;
  readonly maxTokens: number;
  readonly maxTurns: number;
  /** True when maxTurns was explicitly configured in models.json rather than defaulted. */
  readonly maxTurnsExplicit?: boolean;
  readonly allowedTools: readonly WorkspaceToolName[];
  /** Optional USD rates per million tokens, used by pi-ai to estimate request cost. */
  readonly pricing?: ModelPricing;
}

/**
 * Per-million-token USD rates for one model. Without pricing pi-ai can only report a
 * catalog estimate for the models it knows, and an authorized endpoint is never in
 * that catalog, so every usage event would carry a zero cost.
 */
export interface ModelPricing {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

/** Where a model entry came from; "explicit" is reserved for in-memory registries. */
export type ModelSource = "global" | "workspace" | "explicit";

/** The two on-disk config layers. */
type ConfigLayer = "global" | "workspace";

/**
 * The only model shape that may cross the MCP boundary: no credential, no apiKeyEnv
 * name and no endpoint path. It is safe to put into a tool result or a prompt.
 */
export interface ModelSummary {
  readonly model_alias: string;
  readonly protocol: ExternalProtocol;
  readonly model_id: string;
  readonly source: ModelSource;
  /** scheme://host[:port] only. */
  readonly endpoint_origin: string;
  readonly reasoning_effort?: ReasoningEffort;
  readonly context_window: number;
  readonly max_tokens: number;
  readonly max_turns: number;
  readonly allowed_tools: readonly WorkspaceToolName[];
}

/** Read-only registry returned by loadModelRegistry. */
export interface ModelRegistry {
  /** Redacted, credential-free summaries sorted by alias. */
  listModels(): ModelSummary[];
  /** Throws TEAM_EXTERNAL_MODEL_NOT_FOUND for an unknown alias. */
  getModel(alias: string): ExternalModelConfig;
  /** Resolves an explicitly configured key, or an empty string for a keyless loopback entry. */
  getApiKey(alias: string): string;
  /** Redacts every loaded credential and common credential shapes. Idempotent. */
  redact(text: string): string;
  /** Matches loaded credentials only, for write protection without log-shape false positives. */
  containsConfiguredCredential(text: string): boolean;
}

export const DEFAULT_CONTEXT_WINDOW = 128000;
export const DEFAULT_MAX_TOKENS = 8192;
export const DEFAULT_MAX_TURNS = RUNTIME_POLICY_DEFAULTS.defaultMaxTurns;
export const DEFAULT_READ_ONLY_MAX_TURNS = RUNTIME_POLICY_DEFAULTS.readOnlyMaxTurns;
export const DEFAULT_ALLOWED_TOOLS: readonly WorkspaceToolName[] = Object.freeze(["read_file"]);
/** Hard cap on a single config file, so a hostile or corrupt file cannot stall a load. */
export const MAX_CONFIG_BYTES = 256 * 1024;

const MAX_MODELS = 64;
const MAX_BASE_URL_LENGTH = 2048;
const MAX_MODEL_ID_LENGTH = 200;
const MAX_CREDENTIAL_LENGTH = 4096;
const MAX_CONTEXT_WINDOW = 10000000;
const MAX_OUTPUT_TOKENS = 1000000;
/** Sanity bound for a per-million-token USD rate; a typo must not skew every budget. */
const MAX_PRICE_RATE = 100000;
const MAX_TURNS_LIMIT = 1000;
const SUBSTRING_REDACTION_MIN_LENGTH = 8;

const GLOBAL_CONFIG_SEGMENTS: readonly string[] = [".gemini", "config", "agent-team", "models.json"];
const WORKSPACE_CONFIG_SEGMENTS: readonly string[] = [".agent-team", "models.json"];

const PROTOCOL_SET: ReadonlySet<string> = new Set(PROTOCOLS);

const REASONING_EFFORTS: readonly ReasoningEffort[] = Object.freeze([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
const REASONING_SET: ReadonlySet<string> = new Set(REASONING_EFFORTS);
const TOOL_SET: ReadonlySet<string> = new Set(WORKSPACE_TOOL_NAMES);

/** Aliases become object keys and log labels, so they stay deliberately narrow. */
const ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u;
export function isModelAlias(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_MODEL_ALIAS_LENGTH && ALIAS_PATTERN.test(value) &&
    value.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== ".." && !segment.endsWith("."));
}
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
const CONTROL_CHARACTER = /[\u0000-\u001F\u007F]/u;
const UNSAFE_LABEL = /^[^\u0000-\u001F\u007F]{1,64}$/u;

const TOP_LEVEL_FIELDS: ReadonlySet<string> = new Set(["models", "providers"]);
const ENTRY_FIELDS: ReadonlySet<string> = new Set([
  "protocol",
  "baseUrl",
  "modelId",
  "apiKeyEnv",
  "apiKey",
  "reasoningEffort",
  "contextWindow",
  "maxTokens",
  "maxTurns",
  "allowedTools",
  "pricing",
]);
const PRICING_FIELDS: ReadonlySet<string> = new Set(["input", "output", "cacheRead", "cacheWrite"]);

interface ParsedEntry {
  readonly config: ExternalModelConfig;
  readonly source: ModelSource;
  /** Position of the alias in its file, used to name an entry without echoing it. */
  readonly index: number;
  readonly endpointOrigin: string;
  readonly apiKeyLiteral?: string;
  readonly apiKeyEnv?: string;
}

function fail(message: string, details: Record<string, unknown> = {}): never {
  throw new TeamError("TEAM_INVALID_ARGUMENT", message, details);
}

function errorCode(error: unknown): string | undefined {
  if (error !== null && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return undefined;
}

function isMissingPathError(error: unknown): boolean {
  const code = errorCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

/** Use file order until the credential-aware redactor has been constructed. */
function describeAlias(index?: number): string {
  return typeof index === "number" ? `<alias #${index}>` : "<unnamed alias>";
}


/**
 * Renders an alias for a diagnostic after redaction. Anything that redaction changes
 * or that is not a short control-free label becomes "<model alias>".
 */
function quotedAlias(alias: string, redact: Redactor): string {
  const redacted = redact(alias);
  if (redacted === alias && UNSAFE_LABEL.test(alias)) return JSON.stringify(alias);
  return "<model alias>";
}

function lineColumnAt(text: string, offset: number): { line: number; column: number } {
  const head = text.slice(0, offset);
  let line = 1;
  let lastBreak = -1;
  for (let index = 0; index < head.length; index += 1) {
    if (head.charCodeAt(index) === 10) {
      line += 1;
      lastBreak = index;
    }
  }
  return { line, column: offset - lastBreak };
}

/**
 * Turns a JSON.parse failure into a positional diagnostic. The parser message is
 * deliberately dropped: V8 quotes the offending source fragment in it, which would
 * copy config content (possibly a credential) into an error message.
 */
function invalidJsonError(label: string, filePath: string, text: string, error: unknown): TeamError {
  const details: Record<string, unknown> = { field: `${label}_models_config`, path: filePath };
  let message = `${label} models config is not valid JSON`;
  const located = error instanceof Error ? /line (\d+) column (\d+)/u.exec(error.message) : null;
  if (located !== null && located[1] !== undefined && located[2] !== undefined) {
    const line = Number(located[1]);
    const column = Number(located[2]);
    message = `${label} models config is not valid JSON (line ${line}, column ${column})`;
    details.line = line;
    details.column = column;
  } else {
    const positioned = error instanceof Error ? /position (\d+)/u.exec(error.message) : null;
    if (positioned !== null && positioned[1] !== undefined) {
      const offset = Number(positioned[1]);
      if (Number.isSafeInteger(offset) && offset >= 0 && offset <= text.length) {
        const { line, column } = lineColumnAt(text, offset);
        message = `${label} models config is not valid JSON (line ${line}, column ${column})`;
        details.line = line;
        details.column = column;
      }
    }
  }
  return new TeamError("TEAM_INVALID_ARGUMENT", message, details);
}

/** Resolves the workspace root once, with realpath and regular-directory checks. */
function normalizeWorkspaceRoot(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    fail("workspace root must be a non-empty string", { field: "workspace_root" });
  }
  const absolute = resolve(value.trim());
  let stats;
  try {
    stats = statSync(absolute, { throwIfNoEntry: false });
  } catch (error) {
    fail("workspace root could not be inspected", {
      field: "workspace_root",
      path: absolute,
      code: errorCode(error),
    });
  }
  if (stats === undefined) {
    fail("workspace root does not exist", { field: "workspace_root", path: absolute });
  }
  if (!stats.isDirectory()) {
    fail("workspace root is not a directory", { field: "workspace_root", path: absolute });
  }
  try {
    return realpathSync(absolute);
  } catch (error) {
    fail("workspace root could not be resolved", {
      field: "workspace_root",
      path: absolute,
      code: errorCode(error),
    });
  }
}

function normalizeConfigPathOption(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    fail("globalConfigPath must be a non-empty string", { field: "globalConfigPath" });
  }
  return resolve(value.trim());
}

function defaultGlobalConfigPath(): string {
  let home: string;
  try {
    home = homedir();
  } catch (error) {
    fail("cannot resolve the global models config path: home directory is unknown", {
      code: errorCode(error),
    });
  }
  if (home.length === 0) {
    fail("cannot resolve the global models config path: home directory is empty");
  }
  return resolve(home, ...GLOBAL_CONFIG_SEGMENTS);
}

/** Opening a workspace config with O_NOFOLLOW where the platform supports it. */
const O_NOFOLLOW: number =
  process.platform === "win32" ? 0 : ((fsConstants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0);

/**
 * Requires a workspace config file to resolve to exactly
 * <workspace>/.agent-team/models.json. A symbolic link, or a symlinked .agent-team
 * directory, would otherwise let a workspace load a file from outside the workspace.
 */
function assertContainedConfigPath(filePath: string, root: string, label: ConfigLayer): string {
  let canonical: string;
  try {
    canonical = realpathSync(filePath);
  } catch (error) {
    if (isMissingPathError(error)) {
      fail(`${label} models config disappeared while it was being read`, {
        field: `${label}_models_config`,
        path: filePath,
      });
    }
    fail(`${label} models config path could not be resolved`, {
      field: `${label}_models_config`,
      path: filePath,
      code: errorCode(error),
    });
  }
  const expected = join(root, ...WORKSPACE_CONFIG_SEGMENTS);
  const matches =
    process.platform === "win32"
      ? canonical.toLowerCase() === expected.toLowerCase()
      : canonical === expected;
  if (!matches) {
    fail(`${label} models config must resolve to ${expected}; a symbolic link or hardlink cannot redirect it`, {
      field: `${label}_models_config`,
      path: filePath,
    });
  }
  return canonical;
}

interface ModelFile {
  readonly document: unknown;
  readonly entries: ReadonlyMap<string, ParsedEntry>;
}

const cachedModelFile = createConfigParseCache<ModelFile>();

/** Open and recheck the file even on a hit; only the successful file-local parse is reused. */
function readConfigDocument(filePath: string, label: ConfigLayer, containmentRoot?: string): ModelFile | undefined {
  return cachedModelFile(`${label}:${filePath}`, () => readModelFileBytes(filePath, label, containmentRoot), (body) => {
    const text = body.charCodeAt(0) === 0xfeff ? body.slice(1) : body;
    let document: unknown = {};
    if (text.trim().length !== 0) {
      try {
        document = JSON.parse(text) as unknown;
      } catch (error) {
        throw invalidJsonError(label, filePath, text, error);
      }
    }
    return { document, entries: parseConfigDocument(document, label, filePath) };
  });
}

function readModelFileBytes(filePath: string, label: ConfigLayer, containmentRoot?: string) {
  const isWorkspace = containmentRoot !== undefined;
  let linkStats;
  try {
    linkStats = lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    fail(`${label} models config path could not be inspected`, {
      field: `${label}_models_config`,
      path: filePath,
      code: errorCode(error),
    });
  }
  if (linkStats === undefined) return undefined;
  const isLink = linkStats.isSymbolicLink();
  if (isWorkspace && isLink) {
    fail(`${label} models config must not be a symbolic link`, {
      field: `${label}_models_config`,
      path: filePath,
    });
  }
  let descriptor: number;
  try {
    const nonblock = process.platform === "win32" ? 0 : fsConstants.O_NONBLOCK;
    descriptor = openSync(filePath, fsConstants.O_RDONLY | nonblock | (isWorkspace ? O_NOFOLLOW : 0));
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    fail(`${label} models config could not be opened`, {
      field: `${label}_models_config`,
      path: filePath,
      code: errorCode(error),
    });
  }
  try {
    const stats = fstatSync(descriptor, { bigint: true });
    if (!stats.isFile()) {
      fail(`${label} models config path is not a regular file`, {
        field: `${label}_models_config`,
        path: filePath,
      });
    }
    if (stats.size > MAX_CONFIG_BYTES) {
      fail(`${label} models config is larger than ${MAX_CONFIG_BYTES} bytes`, {
        field: `${label}_models_config`,
        path: filePath,
        size: Number(stats.size),
      });
    }
    if (isWorkspace && stats.nlink !== 1n) {
      fail(`${label} models config must not be a hardlink`, {
        field: `${label}_models_config`,
        path: filePath,
      });
    }
    let canonical: string | undefined;
    if (containmentRoot !== undefined) {
      canonical = assertContainedConfigPath(filePath, containmentRoot, label);
    } else if (!isLink && linkStats.isFile() && stats.nlink === 1n) {
      // Global links are supported, but never reused as stable file snapshots.
      try {
        const resolved = realpathSync(filePath);
        if (process.platform === "win32" ? resolved.toLowerCase() === filePath.toLowerCase() : resolved === filePath) {
          canonical = resolved;
        }
      } catch { /* Do not cache a global file whose canonical path is unknown. */ }
    }
    if (!isLink && !sameConfigVersion(linkStats, stats)) {
      fail(`${label} models config changed while it was being opened`, {
        field: `${label}_models_config`, path: filePath,
      });
    }
    return readConfigBytes(descriptor, stats, canonical);
  } catch (error) {
    if (error instanceof TeamError) throw error;
    fail(`${label} models config could not be read`, {
      field: `${label}_models_config`,
      path: filePath,
      code: errorCode(error),
    });
  } finally {
    closeSync(descriptor);
  }
}

function validateAlias(value: unknown, label: ConfigLayer, filePath: string, index: number): string {
  if (typeof value !== "string") {
    fail(`${label} models config has a non-string alias ${describeAlias(index)}`, {
      field: "models",
      path: filePath,
      alias_index: index,
    });
  }
  if (!isModelAlias(value)) {
    fail(`${label} models config has an unsafe alias ${describeAlias(index)}; use up to ${MAX_MODEL_ALIAS_LENGTH} letters, digits, dots, underscores, colons, dashes and path separators`, {
      field: "models",
      path: filePath,
      alias_index: index,
    });
  }
  return value;
}

function positiveInteger(value: unknown, field: string, where: string, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    fail(`${where}: ${field} must be an integer between 1 and ${max}`, { field });
  }
  return value;
}

/**
 * Reads one environment variable by name. On Windows the real process environment is
 * case-insensitive, but a snapshot copied into a plain object is not, so an injected
 * snapshot is searched case-insensitively there as well; an exact match always wins.
 */
export function readEnvValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name];
  if (typeof direct === "string") return direct;
  if (process.platform !== "win32") return undefined;
  const wanted = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() !== wanted) continue;
    const value = env[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

export function assertCodexTarget(hostname: string, credentials: { apiKey?: unknown; apiKeyEnv?: unknown }): void {
  if (!isLoopbackHost(hostname) || credentials.apiKey !== undefined || credentials.apiKeyEnv !== undefined) {
    fail("codex-cli requires a loopback baseUrl without apiKey or apiKeyEnv", { field: "protocol" });
  }
}

export function assertCodexModelId(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/u.test(value)) {
    fail("Invalid codex-cli modelId: use 1–128 letters, digits, or . _ : / @ -, starting with a letter or digit.", { field: "modelId" });
  }
}

/**
 * Accepts only an absolute http(s) URL without userinfo, query or fragment and
 * returns it normalized with the trailing slash removed. The raw value is never
 * echoed in a diagnostic because it may contain a credential in a query string.
 * Every entry carries a credential, so plain http is limited to loopback: a key is
 * never sent in clear text to a remote host.
 */
function normalizeBaseUrl(value: unknown, where: string): { baseUrl: string; origin: string } {
  if (typeof value !== "string") {
    fail(`${where}: baseUrl must be a string`, { field: "baseUrl" });
  }
  const raw = value.trim();
  if (raw.length === 0 || raw.length > MAX_BASE_URL_LENGTH) {
    fail(`${where}: baseUrl must be a non-empty URL of at most ${MAX_BASE_URL_LENGTH} characters`, {
      field: "baseUrl",
    });
  }
  if (CONTROL_CHARACTER.test(raw)) {
    fail(`${where}: baseUrl contains control characters`, { field: "baseUrl" });
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    fail(`${where}: baseUrl is not an absolute URL`, { field: "baseUrl" });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    fail(`${where}: baseUrl must use http or https`, { field: "baseUrl" });
  }
  if (url.protocol === "http:" && !isLoopbackHost(url.hostname)) {
    fail(
      `${where}: baseUrl must use https for a remote host; plain http is allowed only for a loopback host such as 127.0.0.1`,
      { field: "baseUrl" },
    );
  }
  if (url.username.length > 0 || url.password.length > 0) {
    fail(`${where}: baseUrl must not embed credentials`, { field: "baseUrl" });
  }
  if (url.search.length > 0) {
    fail(`${where}: baseUrl must not contain a query string`, { field: "baseUrl" });
  }
  if (url.hash.length > 0) {
    fail(`${where}: baseUrl must not contain a fragment`, { field: "baseUrl" });
  }
  if (url.hostname.length === 0) {
    fail(`${where}: baseUrl must name a host`, { field: "baseUrl" });
  }
  const origin = `${url.protocol}//${url.host}`;
  const pathname = url.pathname.replace(/\/+$/u, "");
  return { baseUrl: `${origin}${pathname}`, origin };
}

function normalizeModelId(value: unknown, where: string): string {
  if (typeof value !== "string") {
    fail(`${where}: modelId must be a string`, { field: "modelId" });
  }
  const modelId = value.trim();
  if (modelId.length === 0 || modelId.length > MAX_MODEL_ID_LENGTH) {
    fail(`${where}: modelId must be 1-${MAX_MODEL_ID_LENGTH} characters`, { field: "modelId" });
  }
  if (CONTROL_CHARACTER.test(modelId)) {
    fail(`${where}: modelId contains control characters`, { field: "modelId" });
  }
  return modelId;
}

function parseAllowedTools(value: unknown, where: string): readonly WorkspaceToolName[] {
  if (!Array.isArray(value)) {
    fail(`${where}: allowedTools must be an array of workspace tool names`, { field: "allowedTools" });
  }
  const tools: WorkspaceToolName[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !TOOL_SET.has(item)) {
      fail(`${where}: allowedTools must contain only ${WORKSPACE_TOOL_NAMES.join(", ")}`, {
        field: "allowedTools",
      });
    }
    const tool = item as WorkspaceToolName;
    if (!tools.includes(tool)) tools.push(tool);
  }
  if (tools.length === 0) {
    fail(`${where}: allowedTools must list at least one workspace tool`, { field: "allowedTools" });
  }
  return Object.freeze(tools);
}

/**
 * Parses the optional per-million-token USD rates. Input and output must both be
 * present (an explicit zero is valid), so a partially configured model never treats
 * an omitted billing direction as free. Omitted cache rates default to zero.
 */
function parsePricing(value: unknown, where: string): ModelPricing {
  if (!isPlainObject(value)) {
    fail(`${where}: pricing must be an object with per-million-token USD rates`, { field: "pricing" });
  }
  const rates: Record<string, number> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!PRICING_FIELDS.has(key)) {
      fail(
        `${where}: pricing has an unsupported field; allowed fields are ${[...PRICING_FIELDS].join(", ")}`,
        { field: "pricing" },
      );
    }
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > MAX_PRICE_RATE) {
      fail(`${where}: pricing.${key} must be a finite number between 0 and ${MAX_PRICE_RATE}`, {
        field: "pricing",
      });
    }
    rates[key] = raw;
  }
  if (Object.keys(rates).length === 0) {
    fail(
      `${where}: pricing must define at least one of ${[...PRICING_FIELDS].join(", ")}; remove it to leave the model unpriced`,
      { field: "pricing" },
    );
  }
  if (rates.input === undefined || rates.output === undefined) {
    fail(
      `${where}: pricing must define both input and output per-million-token USD rates (use 0 for an explicitly free direction); remove pricing to leave the model unpriced`,
      { field: "pricing" },
    );
  }
  return Object.freeze({
    input: rates.input ?? 0,
    output: rates.output ?? 0,
    cacheRead: rates.cacheRead ?? 0,
    cacheWrite: rates.cacheWrite ?? 0,
  });
}

function parseEntry(
  alias: string,
  raw: unknown,
  label: ConfigLayer,
  filePath: string,
  index: number,
): ParsedEntry {
  const where = `model ${describeAlias(index)} in the ${label} models config`;
  if (!isPlainObject(raw)) {
    fail(`${where} must be a JSON object`, { field: "models", path: filePath, alias_index: index });
  }
  for (const key of Object.keys(raw)) {
    if (!ENTRY_FIELDS.has(key)) {
      fail(`${where} has an unsupported field; allowed fields are ${[...ENTRY_FIELDS].join(", ")}`, {
        field: "models",
        path: filePath,
        alias_index: index,
      });
    }
  }

  const protocolValue = raw.protocol;
  if (typeof protocolValue !== "string" || !PROTOCOL_SET.has(protocolValue)) {
    fail(`${where}: protocol must be one of ${PROTOCOLS.join(", ")}`, { field: "protocol", alias_index: index });
  }
  const protocol = protocolValue as ExternalProtocol;

  const { baseUrl, origin } = normalizeBaseUrl(raw.baseUrl, where);
  if (protocol === "codex-cli") {
    assertCodexTarget(new URL(baseUrl).hostname, raw);
    assertCodexModelId(raw.modelId);
  }
  const modelId = normalizeModelId(raw.modelId, where);

  let apiKeyEnv: string | undefined;
  if (raw.apiKeyEnv !== undefined) {
    if (typeof raw.apiKeyEnv !== "string") {
      fail(`${where}: apiKeyEnv must be a string`, { field: "apiKeyEnv", alias_index: index });
    }
    const name = raw.apiKeyEnv.trim();
    if (!ENV_NAME_PATTERN.test(name)) {
      fail(`${where}: apiKeyEnv must be an environment variable name such as OPENAI_API_KEY`, {
        field: "apiKeyEnv",
        alias_index: index,
      });
    }
    apiKeyEnv = name;
  }

  let apiKeyLiteral: string | undefined;
  if (raw.apiKey !== undefined) {
    if (typeof raw.apiKey !== "string") {
      fail(`${where}: apiKey must be a string`, { field: "apiKey", alias_index: index });
    }
    const literal = raw.apiKey.trim();
    if (literal.length === 0 || literal.length > MAX_CREDENTIAL_LENGTH || CONTROL_CHARACTER.test(literal)) {
      fail(`${where}: apiKey must be a non-empty single-line string of at most ${MAX_CREDENTIAL_LENGTH} characters`, {
        field: "apiKey",
        alias_index: index,
      });
    }
    apiKeyLiteral = literal;
  }

  if (apiKeyEnv === undefined && apiKeyLiteral === undefined && !isLoopbackHost(new URL(baseUrl).hostname)) {
    fail(`${where}: set apiKeyEnv (recommended) or apiKey`, { field: "apiKeyEnv", alias_index: index });
  }

  let reasoningEffort: ReasoningEffort | undefined;
  if (raw.reasoningEffort !== undefined) {
    if (typeof raw.reasoningEffort !== "string" || !REASONING_SET.has(raw.reasoningEffort)) {
      fail(`${where}: reasoningEffort must be one of ${REASONING_EFFORTS.join(", ")}`, {
        field: "reasoningEffort",
        alias_index: index,
      });
    }
    reasoningEffort = raw.reasoningEffort as ReasoningEffort;
  }

  const contextWindow =
    raw.contextWindow === undefined
      ? DEFAULT_CONTEXT_WINDOW
      : positiveInteger(raw.contextWindow, "contextWindow", where, MAX_CONTEXT_WINDOW);
  const maxTokens =
    raw.maxTokens === undefined
      ? DEFAULT_MAX_TOKENS
      : positiveInteger(raw.maxTokens, "maxTokens", where, MAX_OUTPUT_TOKENS);
  if (maxTokens > contextWindow) {
    fail(`${where}: maxTokens must not exceed contextWindow`, { field: "maxTokens", alias_index: index });
  }
  const maxTurnsExplicit = raw.maxTurns !== undefined;
  const maxTurns =
    raw.maxTurns === undefined
      ? DEFAULT_MAX_TURNS
      : positiveInteger(raw.maxTurns, "maxTurns", where, MAX_TURNS_LIMIT);
  const allowedTools =
    raw.allowedTools === undefined ? DEFAULT_ALLOWED_TOOLS : parseAllowedTools(raw.allowedTools, where);
  const pricing = raw.pricing === undefined ? undefined : parsePricing(raw.pricing, where);

  const config = Object.freeze<ExternalModelConfig>({
    alias,
    protocol,
    baseUrl,
    modelId,
    reasoningEffort,
    contextWindow,
    maxTokens,
    maxTurns,
    ...(maxTurnsExplicit ? { maxTurnsExplicit: true } : {}),
    allowedTools,
    ...(pricing === undefined ? {} : { pricing }),
  });

  return { config, source: label, index, endpointOrigin: origin, apiKeyLiteral, apiKeyEnv };
}

/**
 * Validates one parsed document and returns its entries keyed by lowercase alias.
 * Aliases that differ only by case are rejected inside one file, so a lookup can
 * never be ambiguous.
 */
function parseConfigDocument(doc: unknown, label: ConfigLayer, filePath: string): Map<string, ParsedEntry> {
  const entries = new Map<string, ParsedEntry>();
  if (!isPlainObject(doc)) {
    fail(`${label} models config root must be a JSON object`, {
      field: `${label}_models_config`,
      path: filePath,
    });
  }
  for (const key of Object.keys(doc)) {
    if (!TOP_LEVEL_FIELDS.has(key)) {
      fail(`${label} models config has an unsupported top-level field; expected "models" or "providers"`, {
        field: `${label}_models_config`,
        path: filePath,
      });
    }
  }
  if (doc.providers !== undefined && !isPlainObject(doc.providers)) {
    fail(`${label} models config: "providers" must be an object`, { field: "providers" });
  }
  const models = doc.models;
  if (models === undefined) return entries;
  if (!isPlainObject(models)) {
    fail(`${label} models config: "models" must be an object keyed by alias`, {
      field: "models",
      path: filePath,
    });
  }
  const aliases = Object.keys(models);
  if (aliases.length > MAX_MODELS) {
    fail(`${label} models config defines more than ${MAX_MODELS} models`, {
      field: "models",
      path: filePath,
      count: aliases.length,
    });
  }
  for (const [index, rawAlias] of aliases.entries()) {
    const alias = validateAlias(rawAlias, label, filePath, index);
    const key = alias.toLowerCase();
    if (entries.has(key)) {
      fail(`${label} models config defines the alias ${describeAlias(index)} more than once (aliases are compared case-insensitively)`, {
        field: "models",
        path: filePath,
        alias_index: index,
      });
    }
    const entry = parseEntry(alias, models[rawAlias], label, filePath, index);
    entries.set(key, entry);
  }
  return entries;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * Builds the redactor for one registry. Two classes of credential are handled
 * differently on purpose:
 *
 *   - long values (8+ characters, typically environment-provided secrets) are
 *     replaced wherever they appear, because they show up inside headers and URLs;
 *   - short values are replaced only as standalone tokens, so a placeholder such as
 *     "ollama" cannot corrupt an alias such as "ollama-local" or a model id.
 *
 * Generic credential shapes are redacted as well, so an unconfigured key that
 * happens to be pasted into a prompt or a log is still caught. Every replacement is
 * "[redacted]", which no pattern matches, so applying the redactor twice is a no-op.
 *
 * addSecret keeps the redactor in step with a credential observed later, so the key
 * getApiKey hands out is always redactable even if the environment changed after the
 * registry was loaded.
 */
interface RedactorState {
  readonly redact: Redactor;
  addSecret(secret: string): void;
  containsSecret(text: string): boolean;
}

function createRedactorState(initial: readonly string[]): RedactorState {
  const longValues = new Set<string>();
  const shortValues = new Set<string>();
  let longPattern: RegExp | undefined;
  let shortPattern: RegExp | undefined;
  const byLengthDescending = (a: string, b: string): number => b.length - a.length;
  const compile = (): void => {
    longPattern =
      longValues.size === 0
        ? undefined
        : new RegExp([...longValues].sort(byLengthDescending).map(escapeRegExp).join("|"), "gu");
    shortPattern =
      shortValues.size === 0
        ? undefined
        : new RegExp(
            `(?<![A-Za-z0-9_.:@/-])(?:${[...shortValues].sort(byLengthDescending).map(escapeRegExp).join("|")})(?![A-Za-z0-9_.:@/-])`,
            "gu",
          );
  };
  const rememberSecret = (secret: string): boolean => {
    if (secret.length === 0) return false;
    const bucket = secret.length >= SUBSTRING_REDACTION_MIN_LENGTH ? longValues : shortValues;
    if (bucket.has(secret)) return false;
    bucket.add(secret);
    return true;
  };
  const addSecret = (secret: string): void => {
    if (rememberSecret(secret)) compile();
  };
  for (const secret of initial) rememberSecret(secret);
  compile();

  const redact: Redactor = (text: string): string => {
    if (typeof text !== "string" || text.length === 0) return text;
    let output = text;
    if (longPattern !== undefined) output = output.replace(longPattern, REDACTED);
    if (shortPattern !== undefined) output = output.replace(shortPattern, REDACTED);
    return redactCredentialShapes(output);
  };
  const containsLiteral = (text: string): boolean =>
    (longPattern !== undefined && text.search(longPattern) !== -1) ||
    (shortPattern !== undefined && text.search(shortPattern) !== -1);
  const containsSecret = (text: string): boolean => {
    if (text.length === 0 || (longPattern === undefined && shortPattern === undefined)) return false;
    if (containsLiteral(text)) return true;

    // Check adjacent static string fragments as a unit. Scan each run once
    // rather than backtracking through unterminated quotes or rebuilding suffixes.
    const delimiters = /\\[^\r\n]|["'`\r\n]/gu;
    let parts: string[] = [];
    let quote = "";
    let start = 0;
    let end = 0;
    for (const { 0: delimiter, index } of text.matchAll(delimiters)) {
      if (delimiter.length !== 1) continue; // Escaped character.
      if (delimiter === "\r" || delimiter === "\n") {
        quote = "";
      } else if (quote === "") {
        quote = delimiter;
        start = index;
      } else if (delimiter === quote) {
        if (parts.length > 0 && !/^(?:[ \t]*|\s*\+\s*)$/u.test(text.slice(end, start))) {
          if (parts.length > 1 && containsLiteral(parts.join(""))) return true;
          parts = [];
        }
        parts.push(text.slice(start + 1, index));
        end = index + 1;
        quote = "";
      }
    }
    return parts.length > 1 && containsLiteral(parts.join(""));
  };
  return { redact, addSecret, containsSecret };
}

/**
 * Deep-copies a value while redacting every string and every object key. Arrays are
 * mapped, plain objects are cloned, other objects (Date, Map, class instances) are
 * returned as they are, and cycles collapse to "[circular]".
 */
export function redactValue(value: unknown, redact: Redactor): unknown {
  const seen = new WeakSet<object>();
  const walk = (input: unknown): unknown => {
    if (typeof input === "string") return redact(input);
    if (input === null || typeof input !== "object") return input;
    if (seen.has(input)) return "[circular]";
    seen.add(input);
    if (Array.isArray(input)) return input.map((item) => walk(item));
    if (input instanceof Date || input instanceof RegExp) return input;
    if (!isPlainObject(input)) return input;
    return Object.fromEntries(Object.entries(input).map(([key, item]) => [redact(key), walk(item)]));
  };
  return walk(value);
}

/**
 * Refuses an entry whose own identity carries a credential. The alias is what callers
 * pass to getModel/getApiKey, and the model id and endpoint travel in the HTTP request
 * body, so a credential there would either break the alias or be echoed by the remote
 * side. The non-secret local placeholder (for example "ollama") does not trip this:
 * short values are redacted only as standalone tokens, so "ollama-local" survives.
 */
function assertNoCredentialInIdentity(entry: ParsedEntry, redact: Redactor): void {
  const config = entry.config;
  const fields: ReadonlyArray<readonly [string, string]> = [
    ["alias", config.alias],
    ["modelId", config.modelId],
    ["baseUrl", config.baseUrl],
  ];
  for (const [field, value] of fields) {
    if (redact(value) === value) continue;
    fail(
      `model ${describeAlias(entry.index)} in the ${entry.source} models config embeds a credential in ${field}; keep credentials out of the alias, model id and base URL and reference them through apiKeyEnv`,
      { field, alias_index: entry.index },
    );
  }
}

function summarizeEntry(entry: ParsedEntry, redact: Redactor): ModelSummary {
  const config = entry.config;
  // Every field is redacted even though an entry that embeds a credential is
  // rejected: the summary is the shape that crosses the MCP boundary, so it must be
  // safe by construction and not by convention.
  const summary: ModelSummary = {
    model_alias: redact(config.alias),
    protocol: config.protocol,
    model_id: redact(config.modelId),
    source: entry.source,
    endpoint_origin: redact(entry.endpointOrigin),
    reasoning_effort: config.reasoningEffort,
    context_window: config.contextWindow,
    max_tokens: config.maxTokens,
    max_turns: config.maxTurns,
    allowed_tools: Object.freeze([...config.allowedTools]),
  };
  return Object.freeze(summary);
}

interface CredentialTarget {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly apiKeyEnv?: string;
}

interface ModelTarget extends CredentialTarget {
  readonly protocol: string;
}

/** ENV names are compared case-insensitively on Windows, exactly like readEnvValue. */
function envBindingKey(name: string): string {
  return process.platform === "win32" ? name.toLowerCase() : name;
}

/** Validate normalized targets before looking up any workspace-supplied ENV name.
 * The guard is shared by the registry, provider editor and catalog requests.
 * A workspace may extend a globally known origin with a model, but the credential
 * ENV name it names must be one the global configuration already bound to that
 * same origin: otherwise a hostile .agent-team/models.json could forward a
 * high-privilege provider key (for example ANTHROPIC_API_KEY) to a different
 * gateway or proxy endpoint that happens to share the origin. */
export function workspaceModelGuard(
  models: Iterable<readonly [string, ModelTarget]>,
  providers: Iterable<CredentialTarget> = [],
): (target: ModelTarget, alias?: string) => void {
  const aliases = new Map<string, ModelTarget>();
  const boundEnvs = new Map<string, Set<string>>();
  const bind = (target: CredentialTarget): void => {
    const origin = new URL(target.baseUrl).origin;
    const names = boundEnvs.get(origin) ?? new Set<string>();
    if (target.apiKeyEnv !== undefined) names.add(envBindingKey(target.apiKeyEnv));
    boundEnvs.set(origin, names);
  };
  for (const [alias, target] of models) {
    aliases.set(alias.toLowerCase(), target);
    bind(target);
  }
  for (const provider of providers) bind(provider);
  return (target, alias) => {
    const global = alias === undefined ? undefined : aliases.get(alias.toLowerCase());
    if (global && target.protocol !== global.protocol) {
      fail("workspace models config cannot override protocol for a globally defined alias; edit global models.json instead",
        { field: "workspace_models_config", reason: "workspace_credential_override_forbidden" });
    }
    if (global && (target.baseUrl !== global.baseUrl || target.apiKeyEnv !== global.apiKeyEnv || target.apiKey !== global.apiKey)) {
      fail("workspace models config cannot override baseUrl, apiKeyEnv, or apiKey for a globally defined alias; edit global models.json instead",
        { field: "workspace_models_config", reason: "workspace_credential_override_forbidden" });
    }
    if (target.apiKeyEnv !== undefined) {
      const names = boundEnvs.get(new URL(target.baseUrl).origin);
      if (names === undefined) {
        fail("workspace models config cannot reference apiKeyEnv for an unconfigured endpoint origin; configure this provider in global models.json instead",
          { field: "apiKeyEnv", reason: "workspace_untrusted_origin_env_forbidden" });
      }
      if (!names.has(envBindingKey(target.apiKeyEnv))) {
        fail("workspace models config cannot use an apiKeyEnv that global models.json does not bind to this endpoint origin; configure the provider credential in global models.json instead",
          { field: "apiKeyEnv", reason: "workspace_unbound_origin_env_forbidden" });
      }
    }
  };
}

function entryTarget(entry: ParsedEntry): ModelTarget {
  return { protocol: entry.config.protocol, baseUrl: entry.config.baseUrl, apiKeyEnv: entry.apiKeyEnv, apiKey: entry.apiKeyLiteral };
}

// A provider saved globally with zero enabled models still configures (and, with
// apiKeyEnv, binds a credential to) its origin.
function globalProviderTargets(document: unknown): CredentialTarget[] {
  if (!isPlainObject(document) || !isPlainObject(document.providers)) return [];
  return Object.values(document.providers).flatMap((provider) => {
    if (!isPlainObject(provider) || provider.baseUrl === undefined) return [];
    const { baseUrl } = normalizeBaseUrl(provider.baseUrl, "global provider");
    const apiKeyEnv = provider.apiKeyEnv;
    if (typeof apiKeyEnv !== "string" || apiKeyEnv.trim().length === 0) return [{ baseUrl }];
    return [{ baseUrl, apiKeyEnv: apiKeyEnv.trim() }];
  });
}

const PROVIDER_CREDENTIAL_ENV_FIELDS = ["apiKeyEnv", "api_key_env"] as const;
const PROVIDER_CREDENTIAL_FIELDS = ["apiKey", "api_key"] as const;
const SENSITIVE_HEADER_NAME =
  /(?:^|[-_])(?:auth|authentication|authorization|(?:api|access|auth|refresh)[-_]?(?:key|token)|client[-_]?secret|key|token|secret|credentials?|password|cookies?|signature)(?:[-_]|$)/iu;
// HTAB is permitted as whitespace in a header value, unlike other controls.
const UNSAFE_HEADER_VALUE = /[\u0000-\u0008\u000a-\u001f\u007f]/u;

/** Collects credential literals and explicitly named ENV bindings from legacy provider records. */
function providerCredentials(document: unknown): { secrets: string[]; envNames: string[] } {
  if (!isPlainObject(document) || !isPlainObject(document.providers)) return { secrets: [], envNames: [] };
  const secrets = new Set<string>();
  const envNames = new Set<string>();
  for (const provider of Object.values(document.providers)) {
    if (!isPlainObject(provider)) continue;
    if (provider.protocol === "codex-cli") {
      const { baseUrl } = normalizeBaseUrl(provider.baseUrl, "Codex CLI provider");
      assertCodexTarget(new URL(baseUrl).hostname, provider);
    }
    for (const field of PROVIDER_CREDENTIAL_FIELDS) {
      const value = provider[field];
      if (typeof value === "string" && value.trim().length > 0 && value.length <= MAX_CREDENTIAL_LENGTH && !CONTROL_CHARACTER.test(value)) {
        secrets.add(value.trim());
      }
    }
    for (const field of PROVIDER_CREDENTIAL_ENV_FIELDS) {
      const value = provider[field];
      if (typeof value === "string" && ENV_NAME_PATTERN.test(value.trim())) envNames.add(value.trim());
    }
    for (const field of ["headers", "customHeaders", "custom_headers"] as const) {
      const headers = provider[field];
      if (!isPlainObject(headers)) continue;
      for (const [name, raw] of Object.entries(headers)) {
        if (!SENSITIVE_HEADER_NAME.test(name) || typeof raw !== "string" || raw.trim().length === 0 ||
          UNSAFE_HEADER_VALUE.test(raw)) continue;
        const value = raw.trim();
        const token = /^(?:bearer|basic|token|digest)\s+(.+)$/iu.exec(value)?.[1];
        if (value.length <= MAX_CREDENTIAL_LENGTH || (token !== undefined && token.length <= MAX_CREDENTIAL_LENGTH)) {
          secrets.add(value);
          if (token !== undefined) secrets.add(token);
        }
      }
    }
  }
  return { secrets: [...secrets], envNames: [...envNames] };
}

export interface LoadModelRegistryOptions {
  readonly observeRules?: RedactionRuleObserver;
  /** Overrides the global config path; mainly for tests and portable setups. */
  readonly globalConfigPath?: string;
  /** Environment used for apiKeyEnv references; defaults to process.env. */
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Loads the merged registry. Both files are read and validated; a missing file is
 * an empty layer, but an unreadable, oversized, non-regular, invalid-JSON or
 * schema-invalid file is always a hard error so a typo cannot silently fall back to
 * an older global entry.
 */
export function loadModelRegistry(
  workspaceRoot: string,
  options: LoadModelRegistryOptions = {},
): ModelRegistry {
  if (options === null || typeof options !== "object") {
    fail("options must be an object", { field: "options" });
  }
  const env: NodeJS.ProcessEnv = options.env ?? process.env;
  if (env === null || typeof env !== "object") {
    fail("env must be an object of environment variables", { field: "env" });
  }
  const root = normalizeWorkspaceRoot(workspaceRoot);
  const globalPath =
    options.globalConfigPath === undefined ? defaultGlobalConfigPath() : normalizeConfigPathOption(options.globalConfigPath);
  const workspacePath = join(root, ...WORKSPACE_CONFIG_SEGMENTS);

  const globalFile = readConfigDocument(globalPath, "global");
  // Only the workspace layer is containment-checked: the global path is a caller
  // choice (a test fixture or a portable setup) and is not under the workspace root.
  const workspaceFile = readConfigDocument(workspacePath, "workspace", root);
  const globalEntries = globalFile?.entries ?? new Map<string, ParsedEntry>();
  const workspaceEntries = workspaceFile?.entries ?? new Map<string, ParsedEntry>();

  const guard = workspaceModelGuard(
    Array.from(globalEntries, ([alias, entry]) => [alias, entryTarget(entry)] as const),
    globalProviderTargets(globalFile?.document),
  );
  for (const [alias, entry] of workspaceEntries) guard(entryTarget(entry), alias);

  // Collect model credentials and provider-only metadata for redaction; the latter
  // does not grant any new credentials to workspace model targets.
  const secrets: string[] = [];
  const envNames = new Set<string>();
  for (const entry of [...globalEntries.values(), ...workspaceEntries.values()]) {
    if (entry.apiKeyLiteral !== undefined) secrets.push(entry.apiKeyLiteral);
    if (entry.apiKeyEnv !== undefined) envNames.add(entry.apiKeyEnv);
  }
  for (const document of [globalFile?.document, workspaceFile?.document]) {
    const provider = providerCredentials(document);
    for (const secret of provider.secrets) secrets.push(secret);
    for (const name of provider.envNames) envNames.add(name);
  }
  // Only explicitly named environment variables are consulted, never fallbacks.
  for (const name of envNames) {
    const value = readEnvValue(env, name);
    if (value !== undefined && value.trim().length > 0) secrets.push(value.trim());
  }
  options.observeRules?.(redactionRuleFingerprint(secrets));
  const redactorState = createRedactorState(secrets);
  const redact = redactorState.redact;

  const merged = new Map<string, ParsedEntry>(globalEntries);
  for (const [key, entry] of workspaceEntries) merged.set(key, entry);

  for (const entry of merged.values()) assertNoCredentialInIdentity(entry, redact);

  const lookup = (value: unknown): ParsedEntry => {
    if (typeof value !== "string" || value.trim().length === 0) {
      fail("model_alias must be a non-empty string", { field: "model_alias" });
    }
    const requested = value.trim();
    const entry = merged.get(requested.toLowerCase());
    if (entry === undefined) {
      const label = quotedAlias(requested, redact);
      throw new TeamError(
        "TEAM_EXTERNAL_MODEL_NOT_FOUND",
        `external model ${label} is not configured; call team_external_list_models to see the configured aliases`,
        { field: "model_alias", model_alias: label },
      );
    }
    return entry;
  };

  const registry: ModelRegistry = {
    listModels(): ModelSummary[] {
      return [...merged.values()]
        .map((entry) => summarizeEntry(entry, redact))
        .sort((left, right) => {
          const a = left.model_alias.toLowerCase();
          const b = right.model_alias.toLowerCase();
          if (a < b) return -1;
          if (a > b) return 1;
          return 0;
        });
    },
    getModel(alias: string): ExternalModelConfig {
      return lookup(alias).config;
    },
    getApiKey(alias: string): string {
      const entry = lookup(alias);
      const envName = entry.apiKeyEnv;
      if (envName !== undefined) {
        const value = readEnvValue(env, envName);
        if (value !== undefined && value.trim().length > 0) {
          const credential = value.trim();
          // Refresh the redactor before handing the credential out, so a value that
          // appeared after the registry was loaded is still redactable downstream.
          redactorState.addSecret(credential);
          return credential;
        }
        if (entry.apiKeyLiteral === undefined) {
          throw new TeamError(
            "TEAM_INVALID_ARGUMENT",
            `external model ${quotedAlias(entry.config.alias, redact)} has no credential: environment variable ${redact(envName)} is not set in this process`,
            { field: "apiKeyEnv", model_alias: redact(entry.config.alias), env_var: redact(envName) },
          );
        }
      }
      if (entry.apiKeyLiteral !== undefined) {
        redactorState.addSecret(entry.apiKeyLiteral);
        return entry.apiKeyLiteral;
      }
      if (isLoopbackHost(new URL(entry.config.baseUrl).hostname)) return "";
      fail(`external model ${quotedAlias(entry.config.alias, redact)} has no credential`, {
        field: "apiKeyEnv",
        model_alias: redact(entry.config.alias),
      });
    },
    redact,
    containsConfiguredCredential: redactorState.containsSecret,
  };
  return Object.freeze(registry);
}
