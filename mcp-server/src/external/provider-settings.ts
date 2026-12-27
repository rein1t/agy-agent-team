import { createHash } from "node:crypto";
import { z } from "zod";
import { isJsonObject, type ConfigScope, type JsonObject } from "../state-files.js";
import { isLoopbackHost, requestConfiguredJson, type ConfiguredJsonRequest } from "./configured-json.js";
import { ConfiguredJsonError } from "./provider-diagnostic.js";
import { DEFAULT_ALLOWED_TOOLS, DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS, workspaceModelGuard, MAX_CONFIG_BYTES } from "./config.js";
import {
  canonicalBase, configFiles, credentialValue, envNameMatches, envValue, fail, managedAlias, modelSettingsFields,
  nonControlText, parseBase, parseState, readState, settingsCredentials, usableKey,
  CONTROL_CHARACTER, ENV_NAME, FILE, HEADER_KEY, LEGACY_PROTOCOLS, MAX_CONTEXT_WINDOW, MAX_ENABLED_MODELS,
  MAX_KEY_LENGTH, MAX_OUTPUT_TOKENS, MAX_PROVIDERS, PROVIDER_ID, REASONING,
  type Credentials, type ProviderContext, type State, type StoredModel, type StoredProvider,
} from "./provider-credentials.js";
import { boundedInteger, getProviderPresets, MAX_CATALOG_MODELS, type ProviderCatalogModel, type ProviderPreset, type ProviderProtocol } from "./provider-presets.js";
import { assertCliModelId, assertCliTarget, getCliAdapter, isCliProtocol } from "./cli/registry.js";

export { createModelSettingsRedactor, resolveModelProviderCredential, type ProviderContext } from "./provider-credentials.js";

const { tuning, modelId, metadataFields } = modelSettingsFields();
const modelDraft = z.strictObject({
  id: modelId,
  alias: z.string().trim().refine(managedAlias).optional(),
  ...tuning,
});
const draftSchema = z.strictObject({
  id: z.string().regex(PROVIDER_ID),
  ...metadataFields,
  apiKey: z.string().max(MAX_KEY_LENGTH).refine((s) => !CONTROL_CHARACTER.test(s)).transform((s) => s.trim())
    .refine((s) => s === "" || HEADER_KEY.test(s)).optional(),
  apiKeyEnv: z.string().trim().max(128).refine((s) => s === "" || ENV_NAME.test(s)).optional(),
  clearKey: z.boolean().optional(),
  models: z.array(modelDraft).max(MAX_ENABLED_MODELS).optional(),
});
export type ProviderDraft = z.input<typeof draftSchema>;
export type ProviderModel = z.output<typeof modelDraft>;
export interface ProviderRow extends Omit<ProviderDraft, "apiKey" | "clearKey" | "models"> {
  models: (ProviderModel & { toolsInherited?: true })[];
  credential: { configured: boolean; keyPreview?: string; envVar?: string; envDetected: boolean };
}
export interface ProviderList { providers: ProviderRow[]; presets: ListedPreset[]; legacyCount: number }
type ListedPreset = ProviderPreset & { envDetected?: boolean };

function otherScope(scope: ConfigScope): ConfigScope {
  return scope === "global" ? "workspace" : "global";
}

function parseDraft(raw: unknown): z.output<typeof draftSchema> {
  const result = draftSchema.safeParse(raw);
  if (!result.success || (result.data.clearKey && result.data.apiKey)) fail("Invalid model provider settings.");
  if (isCliProtocol(result.data.protocol) && isJsonObject(raw) && Array.isArray(raw.models)) {
    for (const model of raw.models) assertCliModelId(result.data.protocol, isJsonObject(model) ? model.id : undefined);
  }
  return result.data;
}

function assertPublicDraft(draft: ProviderDraft, baseUrl: string, hasSecret: (value: string) => boolean): void {
  const publicText = [draft.id, draft.displayName, draft.baseUrl, baseUrl, draft.apiKeyEnv, draft.presetId,
    ...(draft.models ?? []).flatMap((model) => [model.id, model.alias])];
  if (publicText.some((value) => value !== undefined && hasSecret(value))) {
    fail("Do not include credentials in provider URLs, names, model IDs, aliases, or other public fields.");
  }
}

function providerCredentials(draft: z.output<typeof draftSchema>, url: URL, previous?: StoredProvider): Credentials {
  assertCliTarget(draft.protocol, url.hostname, draft);
  if (isLoopbackHost(url.hostname)) return {};
  const sameOrigin = previous === undefined || new URL(previous.baseUrl).origin === url.origin;
  const apiKeyEnv = draft.apiKeyEnv || undefined;
  if (!sameOrigin && apiKeyEnv !== undefined && previous?.apiKeyEnv !== undefined
    && envNameMatches(previous.apiKeyEnv, apiKeyEnv)) {
    fail("Choose a different environment variable or enter a new key when changing the provider origin.");
  }
  const apiKey = draft.clearKey ? undefined : draft.apiKey || (sameOrigin ? previous?.apiKey : undefined);
  if (apiKey === undefined && apiKeyEnv === undefined) fail("A remote model provider requires an API key or environment variable.");
  return { ...(apiKey === undefined ? {} : { apiKey }), ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }) };
}

function defaultAlias(provider: string, model: string): string {
  const direct = `${provider}/${model}`;
  if (managedAlias(direct)) return direct;
  const slug = model.replace(/[^A-Za-z0-9._:-]+/gu, "-").replace(/^[^A-Za-z0-9]+/u, "").slice(0, 160) || "model";
  const hash = createHash("sha256").update(model).digest("hex").slice(0, 12);
  return `${provider}/${slug}-${hash}`;
}

function checkWorkspaceDraft(global: State, draft: ProviderDraft, baseUrl: string, credentials: Credentials, previous?: StoredProvider): void {
  const guard = workspaceModelGuard(global.models, global.providers.values());
  const target = { protocol: LEGACY_PROTOCOLS[draft.protocol], baseUrl, ...credentials };
  const aliases = draft.models?.map((model) => model.alias ?? defaultAlias(draft.id, model.id)) ?? previous?.aliases ?? [];
  // An alias collision is the narrower, actionable conflict; check it before the
  // generic origin/ENV binding so the editor reports the right repair.
  for (const alias of aliases) guard(target, alias);
  // Catalog discovery and saving a provider with no selected aliases also use its target.
  guard(target);
}

function rowModel(alias: string, model: StoredModel): ProviderModel {
  // Report only what is actually stored: filling defaults here would make the editor
  // send them back on the next save and silently turn "inherit" into "explicit".
  return {
    alias,
    id: model.modelId,
    ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
    ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
    ...(model.maxTurns === undefined ? {} : { maxTurns: model.maxTurns }),
    ...(model.reasoningEffort === undefined ? {} : { reasoningEffort: model.reasoningEffort }),
    ...(model.allowedTools === undefined ? {} : { allowedTools: [...model.allowedTools] }),
    ...(model.pricing === undefined ? {} : { pricing: storedPricing(model.pricing) }),
  };
}

/** Keeps only the rates the user actually entered, so omitted rates stay omitted. */
function storedPricing(pricing: NonNullable<ProviderModel["pricing"]>): NonNullable<ProviderModel["pricing"]> {
  return {
    ...(pricing.input === undefined ? {} : { input: pricing.input }),
    ...(pricing.output === undefined ? {} : { output: pricing.output }),
    ...(pricing.cacheRead === undefined ? {} : { cacheRead: pricing.cacheRead }),
    ...(pricing.cacheWrite === undefined ? {} : { cacheWrite: pricing.cacheWrite }),
  };
}

function providerRows(context: ProviderContext, state: State, { hasSecret, blocked }: ReturnType<typeof settingsCredentials>): ProviderRow[] {
  const rows: ProviderRow[] = [];
  for (const [id, provider] of state.providers) {
    if ([id, provider.displayName, provider.baseUrl].some(hasSecret)) continue;
    const loopback = isLoopbackHost(new URL(provider.baseUrl).hostname);
    const apiKeyEnv = !loopback && provider.apiKeyEnv !== undefined && !hasSecret(provider.apiKeyEnv) ? provider.apiKeyEnv : undefined;
    rows.push({
      id, displayName: provider.displayName, protocol: provider.protocol, baseUrl: provider.baseUrl, apiKeyEnv,
      presetId: provider.presetId !== undefined && !hasSecret(provider.presetId) ? provider.presetId : undefined,
      models: provider.aliases.flatMap((alias) => {
        const model = state.models.get(alias);
        if (!model || hasSecret(alias) || hasSecret(model.modelId)) return [];
        // A stored model with no explicit tools inherits read-only access. It is not
        // a brand-new UI draft (which intentionally starts with all tools checked).
        const row = rowModel(alias, model);
        return row.allowedTools ? [row] : [{ ...row, allowedTools: [...DEFAULT_ALLOWED_TOOLS], toolsInherited: true as const }];
      }),
      credential: {
        configured: !blocked.has(provider) && (loopback || credentialValue(context, provider) !== undefined),
        keyPreview: !loopback && provider.apiKey !== undefined ? "••••••••" : undefined,
        envVar: apiKeyEnv,
        envDetected: !blocked.has(provider) && !loopback && usableKey(envValue(context, provider.apiKeyEnv)) !== undefined,
      },
    });
  }
  return rows.sort((a, b) => a.id.localeCompare(b.id));
}

export function listModelProviders(context: ProviderContext, scope: ConfigScope): ProviderList {
  const state = readState(context, scope);
  const checks = settingsCredentials(context, scope, state, readState(context, otherScope(scope)));
  const { hasSecret } = checks;
  const presets = getProviderPresets().flatMap((preset): ListedPreset[] => {
    if ([preset.id, preset.displayName, preset.baseUrl].some(hasSecret)) return [];
    const apiKeyEnv = preset.apiKeyEnv !== undefined && !hasSecret(preset.apiKeyEnv) ? preset.apiKeyEnv : undefined;
    return [{
      ...preset, apiKeyEnv,
      // Expose only presence of a usable credential for the public preset variable.
      ...(apiKeyEnv === undefined ? {} : { envDetected: usableKey(envValue(context, apiKeyEnv)) !== undefined }),
      models: preset.models.filter((model) => !hasSecret(model.id)).map((model) => ({
        ...model, label: model.label !== undefined && !hasSecret(model.label) ? model.label : undefined,
      })),
    }];
  });
  return { providers: providerRows(context, state, checks), presets, legacyCount: state.models.size - state.owners.size };
}

function documentFrom(state: State): JsonObject {
  const document = { providers: Object.fromEntries(state.providers), models: Object.fromEntries(state.rawModels) };
  // The runtime registry applies a smaller file cap than the shared state store.
  if (Buffer.byteLength(`${JSON.stringify(document, null, 2)}\n`) > MAX_CONFIG_BYTES) fail("Model provider settings are too large.");
  return document;
}

export async function saveModelProvider(context: ProviderContext, scope: ConfigScope, input: unknown): Promise<ProviderList> {
  const draft = parseDraft(input);
  const url = parseBase(draft.baseUrl);
  const baseUrl = canonicalBase(url);
  const file = configFiles(context, scope);
  const other = readState(context, otherScope(scope));
  await file.update(FILE, (current) => {
    const state = parseState(current);
    const previous = state.providers.get(draft.id);
    const credentials = providerCredentials(draft, url, previous);
    if (scope === "workspace") checkWorkspaceDraft(other, draft, baseUrl, credentials, previous);
    const { hasSecret } = settingsCredentials(context, scope, state, other, { ...credentials, apiKey: draft.apiKey });
    assertPublicDraft(draft, baseUrl, hasSecret);
    const selected = draft.models ?? previous?.aliases.map((alias) => rowModel(alias, state.models.get(alias)!)) ?? [];
    for (const alias of previous?.aliases ?? []) state.rawModels.delete(alias);
    const occupied = new Set([...state.rawModels.keys()].map((alias) => alias.toLowerCase()));
    const aliases: string[] = [];
    const modelIds = new Set<string>();
    for (const model of selected) {
      assertCliModelId(draft.protocol, model.id);
      const alias = model.alias ?? defaultAlias(draft.id, model.id);
      if (hasSecret(alias) || hasSecret(model.id)) fail("Credentials are not allowed in model identifiers.");
      if (occupied.has(alias.toLowerCase()) || modelIds.has(model.id)) fail("Model ID or alias collides with another configured model.");
      const contextWindow = model.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
      const maxTokens = model.maxTokens ?? Math.min(DEFAULT_MAX_TOKENS, contextWindow);
      if (maxTokens > contextWindow) fail("Model maxTokens cannot exceed contextWindow.");
      occupied.add(alias.toLowerCase());
      modelIds.add(model.id);
      aliases.push(alias);
      state.rawModels.set(alias, {
        protocol: LEGACY_PROTOCOLS[draft.protocol], baseUrl, modelId: model.id, ...credentials,
        // Persist only explicitly provided tuning. Omitted maxTurns must stay omitted
        // (config.ts marks it maxTurnsExplicit otherwise and the model stops inheriting
        // runtimePolicy.defaultMaxTurns). maxTokens is only materialized when the
        // context window is smaller than the runtime default, because config.ts
        // rejects a default maxTokens larger than the window.
        ...(model.contextWindow === undefined ? {} : { contextWindow }),
        ...(model.maxTokens !== undefined ? { maxTokens } : contextWindow < DEFAULT_MAX_TOKENS ? { maxTokens } : {}),
        ...(model.maxTurns === undefined ? {} : { maxTurns: model.maxTurns }),
        ...(model.reasoningEffort === undefined ? {} : { reasoningEffort: model.reasoningEffort }),
        ...(model.allowedTools === undefined ? {} : { allowedTools: [...new Set(model.allowedTools)] }),
        ...(model.pricing === undefined ? {} : { pricing: storedPricing(model.pricing) }),
      });
    }
    if (state.rawModels.size > MAX_ENABLED_MODELS) fail("Only 64 enabled models are allowed in each settings scope.");
    if (previous === undefined && state.providers.size >= MAX_PROVIDERS) fail("Too many providers are configured in this settings scope.");
    state.providers.set(draft.id, {
      displayName: draft.displayName, protocol: draft.protocol, baseUrl, presetId: draft.presetId, ...credentials, aliases,
    });
    return documentFrom(state);
  });
  return listModelProviders(context, scope);
}

export async function deleteModelProvider(context: ProviderContext, scope: ConfigScope, id: unknown): Promise<ProviderList> {
  if (typeof id !== "string" || !PROVIDER_ID.test(id)) fail("Invalid model provider ID.");
  const file = configFiles(context, scope);
  readState(context, otherScope(scope));
  await file.update(FILE, (current) => {
    const state = parseState(current);
    for (const alias of state.providers.get(id)?.aliases ?? []) state.rawModels.delete(alias);
    state.providers.delete(id);
    return documentFrom(state);
  });
  return listModelProviders(context, scope);
}

function catalogUrl(baseUrl: URL, protocol: ProviderProtocol): URL {
  const endpoint = new URL(baseUrl);
  const path = baseUrl.pathname.replace(/\/+$/u, "");
  const version = protocol === "anthropic" ? "v1" : protocol === "google" ? "v1beta" : undefined;
  const prefix = version !== undefined && !path.endsWith(`/${version}`) ? `${path}/${version}` : path;
  endpoint.pathname = `${prefix}/models`;
  return endpoint;
}

function requestHeaders(protocol: ProviderProtocol, key: string | undefined): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (protocol === "anthropic") {
    headers["anthropic-version"] = "2023-06-01";
    if (key !== undefined) headers["x-api-key"] = key;
  } else if (protocol === "google") {
    if (key !== undefined) headers["x-goog-api-key"] = key;
  } else if (key !== undefined) {
    headers.authorization = `Bearer ${key}`;
  }
  return headers;
}

function catalogRows(payload: unknown, style: "openai" | "google" | "ollama", hasSecret: (value: string) => boolean): ProviderCatalogModel[] {
  if (!isJsonObject(payload)) fail("Model provider returned an invalid catalog.");
  const items = style === "openai" ? payload.data : payload.models;
  if (!Array.isArray(items)) fail("Model provider returned an invalid catalog.");
  const rows: ProviderCatalogModel[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    if (rows.length >= MAX_CATALOG_MODELS) break;
    if (!isJsonObject(raw)) continue;
    const rawId = style === "google" ? raw.name : style === "ollama" ? raw.model ?? raw.name : raw.id;
    const id = modelId.safeParse(typeof rawId === "string" && style === "google" ? rawId.replace(/^models\//u, "") : rawId);
    if (!id.success || seen.has(id.data) || hasSecret(id.data)) continue;
    if (style === "google" && Array.isArray(raw.supportedGenerationMethods) && !raw.supportedGenerationMethods.includes("generateContent")) continue;
    const rawLabel = raw.display_name ?? raw.displayName ?? raw.label ?? (style === "openai" ? raw.name : undefined);
    const parsedLabel = nonControlText(200).safeParse(rawLabel);
    const contextWindow = boundedInteger(raw.contextWindow ?? raw.context_window ?? raw.context_length ?? raw.inputTokenLimit, MAX_CONTEXT_WINDOW);
    const maxTokens = boundedInteger(raw.maxTokens ?? raw.max_tokens ?? raw.outputTokenLimit, Math.min(MAX_OUTPUT_TOKENS, contextWindow ?? MAX_OUTPUT_TOKENS));
    const reasoning = z.enum(REASONING).safeParse(raw.reasoningEffort);
    rows.push({
      id: id.data,
      ...(parsedLabel.success && !hasSecret(parsedLabel.data) ? { label: parsedLabel.data } : {}),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
      ...(reasoning.success && !hasSecret(reasoning.data) ? { reasoningEffort: reasoning.data } : {}),
    });
    seen.add(id.data);
  }
  return rows;
}

export async function discoverModelProvider(
  context: ProviderContext, scope: ConfigScope, input: unknown, signal?: AbortSignal, request: ConfiguredJsonRequest = requestConfiguredJson,
): Promise<{ models: ProviderCatalogModel[] }> {
  const draft = parseDraft(input);
  const url = parseBase(draft.baseUrl);
  const state = readState(context, scope);
  const other = readState(context, otherScope(scope));
  const previous = state.providers.get(draft.id);
  const credentials = providerCredentials(draft, url, previous);
  if (scope === "workspace") checkWorkspaceDraft(other, draft, canonicalBase(url), credentials, previous);
  const { hasSecret } = settingsCredentials(context, scope, state, other, { ...credentials, apiKey: draft.apiKey });
  assertPublicDraft(draft, canonicalBase(url), hasSecret);
  const key = credentialValue(context, credentials);
  if (key === undefined && !isLoopbackHost(url.hostname)) fail("No usable credential was found for the model provider.");
  const options = { method: "GET" as const, headers: requestHeaders(draft.protocol, key), signal };
  const isOllama = draft.protocol === "openai-completions" && (draft.presetId === "ollama" || draft.id === "ollama"
    || (isLoopbackHost(url.hostname) && url.port === "11434"));
  const cancelled = (): void => {
    if (signal?.aborted) fail("Model provider request was cancelled.");
  };
  cancelled();
  const adapter = getCliAdapter(draft.protocol);
  if (adapter) {
    const env = context.env ?? process.env;
    const discover = adapter.supportsDynamicDiscovery ? adapter.discoverModels : undefined;
    if (!discover) await adapter.probe(env, signal);
    const models = discover ? await discover(env, signal) : adapter.fallbackModels();
    cancelled();
    return { models: catalogRows({ data: models }, "openai", hasSecret) };
  }
  try {
    const payload = await request(catalogUrl(url, draft.protocol), options);
    cancelled();
    return { models: catalogRows(payload, draft.protocol === "google" ? "google" : "openai", hasSecret) };
  } catch (error) {
    // Only our transport's fixed categories may cross the settings boundary.
    if (error instanceof ConfiguredJsonError) {
      // Older Ollama servers may not provide the compatibility catalog. Do
      // not try another request after address, certificate, auth or transport failure.
      const mayUseLegacyCatalog = error.category === "json" || error.category === "http";
      if (!isOllama || !mayUseLegacyCatalog) throw error;
    } else if (!isOllama) {
      cancelled();
      return fail("Unable to query the model provider catalog.");
    }
    cancelled();
  }
  try {
    const payload = await request(new URL("/api/tags", url.origin), options);
    cancelled();
    return { models: catalogRows(payload, "ollama", hasSecret) };
  } catch (error) {
    if (error instanceof ConfiguredJsonError) throw error;
    cancelled();
    return fail("Unable to query the model provider catalog.");
  }
}

export async function testModelProvider(
  context: ProviderContext, scope: ConfigScope, input: unknown, signal?: AbortSignal, request?: ConfiguredJsonRequest,
): Promise<{ ok: true; modelCount: number }> {
  const { models } = await discoverModelProvider(context, scope, input, signal, request);
  return { ok: true, modelCount: models.length };
}
