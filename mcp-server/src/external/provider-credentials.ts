import { redactionRuleFingerprint } from "./redaction-rule-fingerprint.js";
import type { RedactionRuleObserver } from "./redaction-shapes.js";
import { z } from "zod";
import { ConfigFiles, isJsonObject, type ConfigScope, type JsonObject } from "../state-files.js";
import { TeamError } from "../types.js";
import { assertCodexTarget, DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS, isModelAlias, WORKSPACE_TOOL_NAMES, workspaceModelGuard, type ExternalProtocol, type Redactor } from "./config.js";
import { isLoopbackHost, parseConfiguredEndpoint } from "./configured-json.js";

// On-disk validation limits; do not import the preset catalog to read credentials.
const PROVIDER_PROTOCOLS = ["openai-completions", "openai-responses", "anthropic", "google", "codex-cli"] as const;
type ProviderProtocol = (typeof PROVIDER_PROTOCOLS)[number];
export const MAX_ENABLED_MODELS = 64;
const MAX_MODEL_ID_LENGTH = 200;
export const MAX_CONTEXT_WINDOW = 10_000_000;
export const MAX_OUTPUT_TOKENS = 1_000_000;
export const CONTROL_CHARACTER = /[\u0000-\u001F\u007F]/u;

export interface ProviderContext {
  workspaceRoot: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

export const FILE = "models.json";
export const MAX_KEY_LENGTH = 4096;
const MAX_BASE_URL_LENGTH = 2048;
/** Sanity bound for a per-million-token USD rate, matching the config loader. */
const MAX_PRICE_RATE = 100000;
export const MAX_PROVIDERS = 256;
const DEEPSEEK_ORIGIN = "https://api.deepseek.com";
export const LEGACY_PROTOCOLS = {
  "openai-completions": "openai-completions",
  "openai-responses": "openai-responses",
  anthropic: "anthropic-messages",
  google: "google-generative-ai",
  "codex-cli": "codex-cli",
} as const satisfies Record<ProviderProtocol, ExternalProtocol>;

export const PROVIDER_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
export const HEADER_KEY = /^[\x20-\x7E\x80-\xFF]+$/u;
export const REASONING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const KEY_SHAPE = /\b(?:sk-[a-z0-9_-]{8,}|Bearer\s+[a-z0-9._~+/=-]{8,}|(?:x-api-key|api[-_]?key|access[-_]?token|client[-_]?secret)\s*[:=]\s*[a-z0-9._~+/=@-]{8,})\b/iu;

export function fail(message: string): never {
  throw new TeamError("TEAM_INVALID_ARGUMENT", message);
}

function malformed(): never {
  return fail("Model provider settings are malformed; no updates were made.");
}

export function nonControlText(max: number) {
  return z.string().max(max).refine((s) => !CONTROL_CHARACTER.test(s)).transform((s) => s.trim()).pipe(z.string().min(1));
}

export function managedAlias(value: string): boolean {
  return isModelAlias(value) && !["constructor", "prototype"].includes(value.toLowerCase());
}

function createModelFields() {
  const tuning = {
    contextWindow: z.number().int().min(1).max(MAX_CONTEXT_WINDOW).optional(),
    maxTokens: z.number().int().min(1).max(MAX_OUTPUT_TOKENS).optional(),
    reasoningEffort: z.enum(REASONING).optional(),
    maxTurns: z.number().int().min(1).max(1000).optional(),
    allowedTools: z.array(z.enum(WORKSPACE_TOOL_NAMES)).min(1).max(WORKSPACE_TOOL_NAMES.length).optional(),
    pricing: z
      .strictObject({
        input: z.number().min(0).max(MAX_PRICE_RATE).optional(),
        output: z.number().min(0).max(MAX_PRICE_RATE).optional(),
        cacheRead: z.number().min(0).max(MAX_PRICE_RATE).optional(),
        cacheWrite: z.number().min(0).max(MAX_PRICE_RATE).optional(),
      })
      .refine((rates) => Object.values(rates).some((rate) => rate !== undefined), {
        message: "pricing must define at least one per-million-token USD rate",
      })
      .refine((rates) => rates.input !== undefined && rates.output !== undefined, {
        message: "pricing must define both input and output per-million-token USD rates",
      })
      .optional(),
  };
  const modelId = nonControlText(MAX_MODEL_ID_LENGTH);
  const metadataFields = {
    displayName: nonControlText(120),
    protocol: z.enum(PROVIDER_PROTOCOLS),
    baseUrl: nonControlText(MAX_BASE_URL_LENGTH),
    presetId: z.string().regex(PROVIDER_ID).optional(),
  };
  return { tuning, modelId, metadataFields };
}

let modelFields: ReturnType<typeof createModelFields> | undefined;
export function modelSettingsFields() {
  return modelFields ??= createModelFields();
}

function createStoredSchemas() {
  const { tuning, modelId, metadataFields } = modelSettingsFields();
  const storedCredentials = {
    apiKey: nonControlText(MAX_KEY_LENGTH).optional(),
    apiKeyEnv: nonControlText(128).pipe(z.string().regex(ENV_NAME)).optional(),
  };
  const providerMetadata = z.strictObject({
    ...metadataFields,
    ...storedCredentials,
    aliases: z.array(z.string().refine(managedAlias)).max(MAX_ENABLED_MODELS),
  });
  const flatModel = z.strictObject({
    protocol: z.enum(["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai", "codex-cli"]),
    baseUrl: metadataFields.baseUrl,
    modelId,
    ...storedCredentials,
    ...tuning,
  });
  return { providerMetadata, flatModel };
}

let storedSchemas: ReturnType<typeof createStoredSchemas> | undefined;
function modelStorageSchemas() {
  return storedSchemas ??= createStoredSchemas();
}

export interface Credentials { apiKey?: string; apiKeyEnv?: string }
export interface StoredProvider extends z.output<ReturnType<typeof createStoredSchemas>["providerMetadata"]> {}
export interface StoredModel extends z.output<ReturnType<typeof createStoredSchemas>["flatModel"]> {}

export interface State {
  providers: Map<string, StoredProvider>;
  models: Map<string, StoredModel>;
  // Keep original flat entries byte-for-value equivalent when changing other providers.
  rawModels: Map<string, unknown>;
  owners: Map<string, string>;
}

export function configFiles(context: ProviderContext, scope: ConfigScope): ConfigFiles {
  if (scope !== "global" && scope !== "workspace") fail("Invalid model settings scope.");
  try {
    return new ConfigFiles(scope, context.workspaceRoot, context.home);
  } catch {
    return fail("Unable to open model provider settings safely.");
  }
}

export function canonicalBase(url: URL): string {
  return `${url.origin}${url.pathname.replace(/\/+$/u, "")}`;
}

export function parseBase(value: string): URL {
  try {
    const url = parseConfiguredEndpoint(value);
    if (canonicalBase(url).length <= MAX_BASE_URL_LENGTH) return url;
  } catch {
    // The shared parser does not expose the endpoint in its error.
  }
  return fail("Invalid model provider base URL; use HTTPS or an explicit loopback address without embedded credentials, query or fragment.");
}

function documentMap(value: unknown, limit: number): Record<string, unknown> {
  if (value === undefined) return {};
  if (!isJsonObject(value) || Object.keys(value).length > limit) return malformed();
  return value;
}

export function parseState(value: JsonObject): State {
  if (Object.keys(value).some((key) => key !== "models" && key !== "providers")) return malformed();
  const rawModels = new Map(Object.entries(documentMap(value.models, MAX_ENABLED_MODELS)));
  const models = new Map<string, StoredModel>();
  const folded = new Set<string>();
  for (const [alias, entry] of rawModels) {
    const parsed = modelStorageSchemas().flatModel.safeParse(entry);
    if (!isModelAlias(alias) || folded.has(alias.toLowerCase()) || !parsed.success) return malformed();
    const model = parsed.data;
    // Support the existing registry shape and its optional defaults.
    const url = parseBase(model.baseUrl);
    if (model.protocol === "codex-cli") assertCodexTarget(url.hostname, model);
    if ((!isLoopbackHost(url.hostname) && model.apiKey === undefined && model.apiKeyEnv === undefined)
      || (model.maxTokens ?? DEFAULT_MAX_TOKENS) > (model.contextWindow ?? DEFAULT_CONTEXT_WINDOW)) return malformed();
    models.set(alias, { ...model, baseUrl: canonicalBase(url) });
    folded.add(alias.toLowerCase());
  }
  const providers = new Map<string, StoredProvider>();
  const owners = new Map<string, string>();
  for (const [id, entry] of Object.entries(documentMap(value.providers, MAX_PROVIDERS))) {
    const parsed = modelStorageSchemas().providerMetadata.safeParse(entry);
    if (!PROVIDER_ID.test(id) || !parsed.success) return malformed();
    const provider = parsed.data;
    const url = parseBase(provider.baseUrl);
    if (provider.protocol === "codex-cli") assertCodexTarget(url.hostname, provider);
    const baseUrl = canonicalBase(url);
    if (!isLoopbackHost(url.hostname) && provider.apiKey === undefined && provider.apiKeyEnv === undefined) return malformed();
    for (const alias of provider.aliases) {
      const model = models.get(alias);
      if (owners.has(alias) || model === undefined || model.protocol !== LEGACY_PROTOCOLS[provider.protocol]
        || model.baseUrl !== baseUrl || model.apiKey !== provider.apiKey || model.apiKeyEnv !== provider.apiKeyEnv) return malformed();
      owners.set(alias, id);
    }
    providers.set(id, { ...provider, baseUrl });
  }
  return { providers, models, rawModels, owners };
}

export function readState(context: ProviderContext, scope: ConfigScope): State {
  return parseState(configFiles(context, scope).read(FILE) ?? {});
}

export function envNameMatches(left: string, right: string): boolean {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

export function envValue(context: ProviderContext, name: string | undefined): string | undefined {
  if (name === undefined) return undefined;
  const env = context.env ?? process.env;
  if (Object.hasOwn(env, name)) return env[name];
  if (process.platform !== "win32") return undefined;
  const match = Object.keys(env).find((key) => envNameMatches(key, name));
  return match === undefined ? undefined : env[match];
}

export function usableKey(raw: string | undefined): string | undefined {
  const key = raw?.trim();
  return key !== undefined && key.length <= MAX_KEY_LENGTH && HEADER_KEY.test(key) ? key : undefined;
}

export function credentialValue(context: ProviderContext, value: Credentials): string | undefined {
  return usableKey(envValue(context, value.apiKeyEnv)) ?? usableKey(value.apiKey);
}

/** Keep invalid project entries visible for repair without resolving their ENV names. */
export function settingsCredentials(context: ProviderContext, scope: ConfigScope, state: State, other: State, draft?: Credentials, observeRules?: RedactionRuleObserver) {
  const [global, workspace] = scope === "global" ? [state, other] : [other, state];
  const guard = workspaceModelGuard(global.models, global.providers.values());
  const blocked = new Set<Credentials>();
  for (const [alias, model] of workspace.models) {
    try { guard(model, alias); } catch (error) {
      if (!(error instanceof TeamError)) throw error;
      blocked.add(model);
    }
  }
  for (const provider of workspace.providers.values()) {
    try { guard(provider); } catch (error) {
      if (!(error instanceof TeamError)) throw error;
      blocked.add(provider);
    }
    if (provider.aliases.some((alias) => blocked.has(workspace.models.get(alias)!))) blocked.add(provider);
  }
  const keys = new Set<string>();
  const collect = (credential: Credentials): void => {
    const env = blocked.has(credential) ? undefined : envValue(context, credential.apiKeyEnv);
    for (const raw of [credential.apiKey, env]) {
      if (raw === undefined || raw.trim().length === 0) continue;
      keys.add(raw.trim());
    }
  };
  for (const layer of [global, workspace]) {
    for (const provider of layer.providers.values()) collect(provider);
    for (const model of layer.models.values()) collect(model);
  }
  if (draft !== undefined) collect(draft);
  observeRules?.(redactionRuleFingerprint(keys));
  const hasSecret = (value: string): boolean => {
    // Decode individually escaped bytes as well, including otherwise-invalid escape sequences.
    let decoded: string;
    try { decoded = decodeURIComponent(value); } catch {
      decoded = value.replace(/%([\da-f]{2})/giu, (_, byte: string) => String.fromCharCode(Number.parseInt(byte, 16)));
    }
    if (KEY_SHAPE.test(value) || KEY_SHAPE.test(decoded)) return true;
    for (const key of keys) if (value.includes(key) || (decoded !== value && decoded.includes(key))) return true;
    return false;
  };
  return { hasSecret, blocked };
}

/** Compose with web settings redaction without publishing the raw model credential set. */
export function createModelSettingsRedactor(
  context: ProviderContext, previous: Redactor, observeRules?: RedactionRuleObserver,
): Redactor {
  const { hasSecret } = settingsCredentials(context, "global", readState(context, "global"), readState(context, "workspace"), undefined, observeRules);
  return (value) => {
    // Preserve the surrounding text when the registry already removed a known key.
    // The second pass covers metadata-only keys and encoded copies it cannot match.
    const redacted = previous(value);
    return hasSecret(redacted) ? "[redacted]" : redacted;
  };
}

/** Only the trusted, official DeepSeek origin can supply credentials for search/fetch. */
export function resolveModelProviderCredential(context: ProviderContext, id: string): string | undefined {
  if (!PROVIDER_ID.test(id)) return undefined;
  try {
    const global = readState(context, "global");
    const workspace = readState(context, "workspace");
    const effective = new Map([...global.providers, ...workspace.providers]);
    let selected = effective.get(id);
    if (id === "deepseek" && selected === undefined) {
      const matching = [...effective.values()].filter((provider) => provider.presetId === "deepseek");
      if (matching.length !== 1) return undefined;
      [selected] = matching;
    }
    if (selected === undefined || (id !== "deepseek" && selected.presetId !== "deepseek")
      || (selected.protocol !== "openai-completions" && selected.protocol !== "openai-responses")
      || new URL(selected.baseUrl).origin !== DEEPSEEK_ORIGIN) return undefined;
    if ([...workspace.providers.values()].includes(selected)) {
      const guard = workspaceModelGuard(global.models, global.providers.values());
      guard(selected);
      for (const alias of selected.aliases) guard(selected, alias);
    }
    return credentialValue(context, selected);
  } catch {
    return undefined;
  }
}
