/**
 * External model factory for Phase 1.5 (SPEC 5.2, A.1).
 *
 * One configured model entry becomes exactly two values:
 *
 *   - `model`: a credential-free pi-ai `Model` descriptor (endpoint, model id,
 *     context window, output cap, reasoning capability). It never contains the API
 *     key, so it may live in memory and be rendered for diagnostics, but SPEC A.1
 *     still forbids persisting it: a `Model` may carry runtime options under Symbol
 *     keys that JSON or structuredClone would silently drop. Only `model_alias` is
 *     persisted; the descriptor is rebuilt from the registry on every start.
 *   - `streamFn`: the pi-agent-core stream function the runtime hands to `Agent`
 *     (required in 1.8). It closes over the credential and always calls the real
 *     pi-ai adapter for the configured protocol.
 *
 * Why the credential lives in the closure: pi-ai resolves request auth from
 * `StreamOptions.apiKey` only, so a `Model` has no place to hide one. The factory
 * binds the key once, at construction, and re-attaches it to every request. A
 * caller-supplied `apiKey`, `model` or credential header is ignored: a member can
 * never be redirected to another endpoint or another key.
 *
 * Requests are also pinned to the configured origin. Node follows redirects for
 * `fetch` but only strips `authorization` on a cross-origin hop, so an endpoint that
 * answered with a redirect could pull `x-api-key` / `x-goog-api-key` (Anthropic,
 * Google) to a host the config never named. The stream function therefore installs
 * a fetch wrapper that follows same-origin hops only and fails closed on a
 * cross-origin one, without disturbing a caller-supplied fetch (proxies, mocks).
 *
 * The factory is pure and synchronous. It performs no network access, no provider
 * discovery and no credential lookup: the registry resolves the key before the
 * call. Only an explicitly configured loopback model can omit a key.
 *
 * Host environment: this module passes the endpoint and credential explicitly.
 * The MCP bootstrap isolates vendor SDK environment defaults (implicit headers,
 * verbose logging and Gemini/Vertex routing) before loading the external runtime.
 * The original environment remains available only to the configuration registry
 * for explicit apiKeyEnv references.
 *
 * This module never logs and never re-wraps provider errors: adapters encode
 * request failures as `error` events on the stream, and the runtime is responsible
 * for redacting anything it surfaces to a model or a tool result.
 *
 * Protocol to adapter mapping is SPEC 5.2 verbatim:
 *
 *   openai-completions    -> @earendil-works/pi-ai/api/openai-completions
 *   openai-responses      -> @earendil-works/pi-ai/api/openai-responses
 *   anthropic-messages    -> @earendil-works/pi-ai/api/anthropic-messages
 *   google-generative-ai  -> @earendil-works/pi-ai/api/google-generative-ai
 *
 * The concrete adapter modules are loaded on the first request for their protocol
 * (never via the pi-ai `.lazy.js` wrappers). Literal dynamic imports keep them
 * deferred in the single-file esbuild CJS bundle, with no external chunks.
 */

import type {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  FetchFunction,
  Model,
  ProviderHeaders,
  SimpleStreamOptions,
  ThinkingLevel,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  isModelAlias,
  type ExternalModelConfig,
  type ExternalProtocol,
  type ModelPricing,
  type ReasoningEffort,
} from "./config.js";
import { isLoopbackHost } from "./configured-json.js";
import { getCliAdapter } from "./cli/registry.js";
import { isCliProtocol, type CliProtocol } from "./cli/protocol-metadata.js";
import { EXTERNAL_PROTOCOLS as PROTOCOLS } from "./protocols.js";
import { TeamError } from "../types.js";

/**
 * pi-ai provider id for every external model. It is deliberately not one of the
 * ids in pi-ai's own catalog: adapters special-case catalog providers (developer
 * role, ChatGPT sign-in, Anthropic federation, OpenRouter routing), and an
 * authorized workspace endpoint is none of those. A distinct id also guarantees
 * that no catalog credential lookup can ever resolve a key for these models.
 */
export const EXTERNAL_MODEL_PROVIDER_ID = "external-model";

/**
 * Google's SDK appends no API version when the adapter passes a custom `baseUrl`
 * (`apiVersion: ""`), so the version segment has to be part of the base URL.
 * pi-ai's own catalog uses `https://generativelanguage.googleapis.com/v1beta`.
 */
const GOOGLE_API_VERSION = "v1beta";

/** Same-origin redirect hops the stream function is willing to follow. */
const MAX_REDIRECT_HOPS = 3;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/**
 * Headers that carry a credential. None of them is ever forwarded from a caller:
 * the only credential on the wire is the one bound at construction.
 */
const CREDENTIAL_HEADER_NAMES: readonly string[] = Object.freeze([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "x-goog-api-key",
  "api-key",
  "cookie",
]);

/** Headers describing a request body; they cannot survive a rewrite to GET. */
const ENTITY_HEADER_NAMES: readonly string[] = Object.freeze([
  "content-type",
  "content-length",
  "content-encoding",
]);

const MAX_BASE_URL_LENGTH = 2048;
const MAX_MODEL_ID_LENGTH = 200;
const MAX_CREDENTIAL_LENGTH = 4096;
// Some SDK clients require a nonempty constructor key. Never send this local marker.
const KEYLESS_SDK_MARKER = "agent-team-local-no-auth";
const MAX_CONTEXT_WINDOW = 10000000;
const MAX_OUTPUT_TOKENS = 1000000;
const MAX_PRICE_RATE = 100000;
const PRICING_FIELDS: ReadonlySet<string> = new Set(["input", "output", "cacheRead", "cacheWrite"]);
const CONTROL_CHARACTER = /[\u0000-\u001F\u007F]/u;
const UNSAFE_LABEL = /^[^\u0000-\u001F\u007F]{1,64}$/u;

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

/**
 * The uniform `streamSimple` contract of a pi-ai API module. Declared in method
 * form on purpose: TypeScript compares method parameters bivariantly, which lets
 * each concrete `StreamFunction<protocol, SimpleStreamOptions>` be stored here
 * without a cast while the call site still sees a `Model<Api>`.
 */
interface ExternalAdapter {
  streamSimple(
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream;
}

type HttpProtocol = Exclude<ExternalProtocol, CliProtocol>;
const loadAdapters: Readonly<Record<HttpProtocol, () => Promise<ExternalAdapter>>> = {
  "openai-completions": () => import("@earendil-works/pi-ai/api/openai-completions"),
  "openai-responses": () => import("@earendil-works/pi-ai/api/openai-responses"),
  "anthropic-messages": () => import("@earendil-works/pi-ai/api/anthropic-messages"),
  "google-generative-ai": () => import("@earendil-works/pi-ai/api/google-generative-ai"),
};
const adapterLoads: Partial<Record<HttpProtocol, ExternalAdapter | Promise<ExternalAdapter>>> = {};

function loadAdapter(protocol: HttpProtocol): ExternalAdapter | Promise<ExternalAdapter> {
  // Memoize before awaiting so even different models share the first load. An
  // individual request's cancellation never cancels another request's load.
  return adapterLoads[protocol] ??= loadAdapters[protocol]().then(adapter => (adapterLoads[protocol] = adapter));
}

function failedStream(model: Model<Api>, signal: AbortSignal | undefined, message: string): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const reason = signal?.aborted ? "aborted" : "error";
  const error: AssistantMessage = {
    role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: reason, errorMessage: reason === "aborted" ? "Request was aborted" : message, timestamp: Date.now(),
  };
  stream.push({ type: "error", reason, error });
  stream.end(error);
  return stream;
}

/** What the runtime needs to build one pi-agent-core `Agent` (SPEC 5.3). */
export interface ExternalModelRuntime {
  /** Credential-free pi-ai model descriptor; in memory only (SPEC A.1). */
  readonly model: Model<Api>;
  /** Stream function with the configured credential bound in its closure. */
  readonly streamFn: StreamFn;
}

/** The values the factory needs from a config entry, after validation. */
interface ResolvedConfig {
  readonly alias: string;
  readonly protocol: ExternalProtocol;
  readonly baseUrl: string;
  readonly modelId: string;
  /** The configured default reasoning level; undefined when reasoning is off. */
  readonly reasoning: ThinkingLevel | undefined;
  readonly contextWindow: number;
  readonly maxTokens: number;
  /** Configured USD rates per million tokens; undefined when the model is unpriced. */
  readonly pricing?: ModelPricing;
}

function configError(alias: string, field: string, reason: string): TeamError {
  return new TeamError(
    "TEAM_INVALID_ARGUMENT",
    `Invalid external model config for ${alias}: ${reason}`,
    { field, alias },
  );
}

/** Never echo an arbitrary alias verbatim into a diagnostic. */
function aliasLabel(value: unknown): string {
  return typeof value === "string" && UNSAFE_LABEL.test(value)
    ? JSON.stringify(value)
    : "<unnamed alias>";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function readPositiveInteger(
  value: unknown,
  field: string,
  alias: string,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw configError(alias, field, `${field} must be an integer between 1 and ${max}`);
  }
  return value;
}

function readAlias(value: unknown): string {
  const label = aliasLabel(value);
  if (!isModelAlias(value)) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", "external model alias must be a valid alias", {
      field: "alias",
      alias: label,
    });
  }
  return value;
}

function readProtocol(value: unknown, alias: string): ExternalProtocol {
  if (typeof value !== "string" || !PROTOCOL_SET.has(value)) {
    throw configError(alias, "protocol", `protocol must be one of ${PROTOCOLS.join(", ")}`);
  }
  return value as ExternalProtocol;
}

function readModelId(value: unknown, alias: string): string {
  if (typeof value !== "string") {
    throw configError(alias, "modelId", "modelId must be a string");
  }
  const modelId = value.trim();
  if (modelId.length === 0 || modelId.length > MAX_MODEL_ID_LENGTH) {
    throw configError(alias, "modelId", `modelId must be 1-${MAX_MODEL_ID_LENGTH} characters`);
  }
  if (CONTROL_CHARACTER.test(modelId)) {
    throw configError(alias, "modelId", "modelId contains control characters");
  }
  return modelId;
}

/**
 * Validates the endpoint the same way the config loader does, so a hand-built
 * config cannot smuggle credentials, a query string or a fragment into a request
 * URL. Google's base URL gains its API version when the entry has no path.
 */
function readBaseUrl(protocol: ExternalProtocol, value: unknown, alias: string): string {
  if (typeof value !== "string") {
    throw configError(alias, "baseUrl", "baseUrl must be a string");
  }
  const raw = value.trim();
  if (raw.length === 0 || raw.length > MAX_BASE_URL_LENGTH) {
    throw configError(
      alias,
      "baseUrl",
      `baseUrl must be a non-empty URL of at most ${MAX_BASE_URL_LENGTH} characters`,
    );
  }
  if (CONTROL_CHARACTER.test(raw)) {
    throw configError(alias, "baseUrl", "baseUrl contains control characters");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw configError(alias, "baseUrl", "baseUrl is not an absolute URL");
  }
  if (url.protocol !== "https:" && (url.protocol !== "http:" || !isLoopbackHost(url.hostname))) {
    throw configError(alias, "baseUrl", "baseUrl must use HTTPS, except for explicit HTTP loopback endpoints");
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw configError(alias, "baseUrl", "baseUrl must not embed credentials");
  }
  if (url.search.length > 0) {
    throw configError(alias, "baseUrl", "baseUrl must not contain a query string");
  }
  if (url.hash.length > 0) {
    throw configError(alias, "baseUrl", "baseUrl must not contain a fragment");
  }
  if (url.hostname.length === 0) {
    throw configError(alias, "baseUrl", "baseUrl must name a host");
  }
  const origin = `${url.protocol}//${url.host}`;
  let pathname = url.pathname.replace(/\/+$/u, "");
  if (protocol === "google-generative-ai" && pathname.length === 0) {
    pathname = `/${GOOGLE_API_VERSION}`;
  }
  return `${origin}${pathname}`;
}

/**
 * Maps the configured effort to a pi-ai thinking level. `reasoningEffort` declares
 * both the model's reasoning capability and its default level: absent or "off"
 * means the model is treated as non-reasoning, and pi-ai then ignores per-turn
 * thinking requests instead of sending an unsupported parameter upstream.
 */
function readReasoning(value: unknown, alias: string): ThinkingLevel | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !REASONING_SET.has(value)) {
    throw configError(alias, "reasoningEffort", `reasoningEffort must be one of ${REASONING_EFFORTS.join(", ")}`);
  }
  const effort = value as ReasoningEffort;
  return effort === "off" ? undefined : effort;
}

function readPricing(value: unknown, alias: string): ModelPricing | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    throw configError(alias, "pricing", "pricing must be an object with per-million-token USD rates");
  }
  const rates: Record<string, number> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!PRICING_FIELDS.has(key)) {
      throw configError(
        alias,
        "pricing",
        `pricing has an unsupported field; allowed fields are ${[...PRICING_FIELDS].join(", ")}`,
      );
    }
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > MAX_PRICE_RATE) {
      throw configError(alias, "pricing", `pricing.${key} must be a finite number between 0 and ${MAX_PRICE_RATE}`);
    }
    rates[key] = raw;
  }
  if (Object.keys(rates).length === 0) {
    throw configError(alias, "pricing", "pricing must define at least one rate");
  }
  if (rates.input === undefined || rates.output === undefined) {
    throw configError(
      alias,
      "pricing",
      "pricing must define both input and output per-million-token USD rates (use 0 for an explicitly free direction); remove pricing to leave the model unpriced",
    );
  }
  return {
    input: rates.input ?? 0,
    output: rates.output ?? 0,
    cacheRead: rates.cacheRead ?? 0,
    cacheWrite: rates.cacheWrite ?? 0,
  };
}

function readConfig(input: unknown): ResolvedConfig {
  if (!isPlainObject(input)) {
    throw new TeamError("TEAM_INVALID_ARGUMENT", "external model config must be an object", {
      field: "config",
    });
  }
  const alias = readAlias(input.alias);
  const protocol = readProtocol(input.protocol, alias);
  const baseUrl = readBaseUrl(protocol, input.baseUrl, alias);
  const modelId = readModelId(input.modelId, alias);
  const reasoning = readReasoning(input.reasoningEffort, alias);
  const contextWindow = readPositiveInteger(input.contextWindow, "contextWindow", alias, MAX_CONTEXT_WINDOW);
  const maxTokens = readPositiveInteger(input.maxTokens, "maxTokens", alias, MAX_OUTPUT_TOKENS);
  if (maxTokens > contextWindow) {
    throw configError(alias, "maxTokens", "maxTokens must not exceed contextWindow");
  }
  const pricing = readPricing(input.pricing, alias);
  return {
    alias,
    protocol,
    baseUrl,
    modelId,
    reasoning,
    contextWindow,
    maxTokens,
    ...(pricing === undefined ? {} : { pricing }),
  };
}

/**
 * Validates the resolved credential. The value is never echoed: diagnostics name
 * the alias and the config fields only, so a bad key cannot reach a log or a tool
 * result through this module.
 */
function readApiKey(value: unknown, alias: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TeamError(
      "TEAM_INVALID_ARGUMENT",
      `No API key configured for model ${alias}: set apiKey or apiKeyEnv`,
      { field: "apiKey", alias },
    );
  }
  const apiKey = value.trim();
  if (apiKey.length > MAX_CREDENTIAL_LENGTH || CONTROL_CHARACTER.test(apiKey)) {
    throw configError(alias, "apiKey", "apiKey must be a single-line string of at most 4096 characters");
  }
  return apiKey;
}

/**
 * Builds the credential-free pi-ai model descriptor. An arbitrary endpoint is never
 * in pi-ai's catalog, so cost rates come only from the explicit pricing block in
 * models.json; without it every rate is zero and pi-ai reports no usable cost, which
 * is exactly what the runtime's unmeasurable-cost guard exists for.
 */
function buildModel(config: ResolvedConfig): Model<Api> {
  return {
    id: config.modelId,
    name: config.alias,
    api: config.protocol,
    provider: EXTERNAL_MODEL_PROVIDER_ID,
    baseUrl: config.baseUrl,
    input: ["text"],
    cost:
      isCliProtocol(config.protocol) || config.pricing === undefined
        ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
        : {
            input: config.pricing.input,
            output: config.pricing.output,
            cacheRead: config.pricing.cacheRead,
            cacheWrite: config.pricing.cacheWrite,
          },
    reasoning: config.reasoning !== undefined && (getCliAdapter(config.protocol)?.supportsEffort ?? true),
    contextWindow: config.contextWindow,
    maxTokens: config.maxTokens,
  };
}

/** Drops caller-supplied credential headers, keeping pi-ai's `null` deletions. */
function stripCredentialHeaders(headers: ProviderHeaders | undefined): ProviderHeaders | undefined {
  if (headers === undefined) return undefined;
  const kept: ProviderHeaders = {};
  let changed = false;
  for (const [name, value] of Object.entries(headers)) {
    if (CREDENTIAL_HEADER_NAMES.includes(name.toLowerCase())) {
      changed = true;
      continue;
    }
    kept[name] = value;
  }
  return changed ? kept : headers;
}

/** Request init fields as the platform fetch declares them (no DOM lib here). */
type FetchRequestInit = NonNullable<Parameters<FetchFunction>[1]>;
type FetchHeadersInit = FetchRequestInit["headers"];
type FetchBodyInit = FetchRequestInit["body"];

/** Drops body-describing headers before a redirect rewrites the request to GET. */
function stripEntityHeaders(headers: FetchHeadersInit): FetchHeadersInit {
  if (headers === undefined) return undefined;
  const normalized = new Headers(headers);
  let changed = false;
  for (const name of ENTITY_HEADER_NAMES) {
    if (!normalized.has(name)) continue;
    normalized.delete(name);
    changed = true;
  }
  return changed ? normalized : headers;
}

/** Whether a request body can be sent a second time after a redirect. */
function canReplayBody(body: FetchBodyInit): boolean {
  if (body === null || body === undefined) return true;
  if (typeof body === "string") return true;
  if (body instanceof URLSearchParams) return true;
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return true;
  return typeof Blob !== "undefined" && body instanceof Blob;
}

/**
 * Wraps a fetch so the bound credential cannot follow a cross-origin redirect.
 *
 * Node's `fetch` follows redirects on its own and only strips `authorization` when
 * the hop changes origin; `x-api-key` and `x-goog-api-key` travel along. Because the
 * configured endpoint is a third-party URL, a redirect is the one way an endpoint
 * could hand this workspace's credential — and its conversation — to another host.
 * The wrapper therefore asks for redirects unfollowed and replays same-origin hops
 * itself. A cross-origin hop, an unparseable `location`, an exhausted hop budget or
 * a body that cannot be replayed all return the redirect response unchanged, which
 * the adapter reports as a request failure with nothing sent to the new origin.
 *
 * The base fetch is whatever the caller passed (a proxy-aware or mocked fetch); it
 * is used unchanged, so proxying and offline tests keep working.
 */
function createCredentialSafeFetch(baseFetch: FetchFunction, origin: string, keyless: boolean): FetchFunction {
  function stripLocalMarker(url: URL): void {
    if (!keyless) return;
    for (const [name, value] of [...url.searchParams]) {
      if (value.includes(KEYLESS_SDK_MARKER)) url.searchParams.delete(name, value);
    }
  }
  return async (input, init) => {
    const initial = new URL(typeof input === "string" ? input : input instanceof Request ? input.url : input.href);
    if (initial.origin !== origin || initial.username || initial.password) {
      throw new Error("External model request does not match the configured endpoint origin.");
    }
    const requestedHeaders = init?.headers ?? (input instanceof Request ? input.headers : undefined);
    let currentHeaders = requestedHeaders;
    if (keyless) {
      const clean = new Headers(requestedHeaders);
      const remove: string[] = [...CREDENTIAL_HEADER_NAMES];
      clean.forEach((value, name) => { if (value.includes(KEYLESS_SDK_MARKER)) remove.push(name); });
      for (const name of remove) clean.delete(name);
      currentHeaders = clean;
    }
    const originalUrl = initial.href;
    stripLocalMarker(initial);
    if (input instanceof Request) {
      // A Request can carry a one-shot stream. Do not follow its redirects.
      const request = originalUrl === initial.href ? input : new Request(initial, input);
      return baseFetch(request, { ...init, headers: currentHeaders, redirect: "manual" });
    }
    let currentUrl = initial.href;
    let currentMethod = (init?.method ?? "GET").toUpperCase();
    let currentBody = init?.body;

    for (let hop = 0; ; hop += 1) {
      const response = await baseFetch(currentUrl, {
        ...init,
        method: currentMethod,
        headers: currentHeaders,
        body: currentBody,
        redirect: "manual",
      });
      if (!REDIRECT_STATUSES.has(response.status)) return response;
      const location = response.headers.get("location");
      if (location === null || location.length === 0) return response;
      if (hop >= MAX_REDIRECT_HOPS) return response;

      let next: URL;
      try {
        next = new URL(location, currentUrl);
      } catch {
        return response;
      }
      if (next.origin !== origin || next.username || next.password) return response;
      if (!canReplayBody(currentBody)) return response;
      stripLocalMarker(next);

      if (response.body !== null) {
        try {
          await response.body.cancel();
        } catch {
          // The redirect body is already unusable; nothing to release.
        }
      }
      if (
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) &&
          currentMethod !== "GET" &&
          currentMethod !== "HEAD")
      ) {
        currentMethod = "GET";
        currentBody = null;
        currentHeaders = stripEntityHeaders(currentHeaders);
      }
      currentUrl = next.href;
    }
  };
}

/**
 * Creates the model descriptor and stream function for one configured external
 * model (SPEC 5.2). Throws `TEAM_INVALID_ARGUMENT` for a config the runtime should
 * never have accepted, or for a missing remote credential; it never contacts the provider.
 */
export function createExternalModel(config: ExternalModelConfig, apiKey: string): ExternalModelRuntime {
  const resolved = readConfig(config);
  const endpoint = new URL(resolved.baseUrl);
  const keyless = apiKey === "" && isLoopbackHost(endpoint.hostname);
  const cli = getCliAdapter(resolved.protocol);
  if (cli?.credentialMode === "loopback_no_key" && !keyless) {
    throw configError(resolved.alias, "protocol", `${cli.protocol} requires a keyless loopback endpoint`);
  }
  const boundApiKey = keyless ? KEYLESS_SDK_MARKER : readApiKey(apiKey, resolved.alias);
  const model = buildModel(resolved);
  const protocol = resolved.protocol;
  if (isCliProtocol(protocol)) {
    return { model, streamFn: getCliAdapter(protocol).createStreamFn(model, {
      cwd: process.cwd(), env: process.env, name: config.alias, reasoningEffort: resolved.reasoning,
    }) };
  }
  const origin = endpoint.origin;

  const streamFn: StreamFn = (_requestedModel, context, options) => {
    const signal = options?.signal;
    if (signal?.aborted) return failedStream(model, signal, "");
    // The configured endpoint and credential always win. The agent loop passes the
    // model from its own state and an `apiKey` it resolved from the provider id;
    // neither may redirect this member to a different host or a different key.
    // Pi carries `reasoning: undefined` on requests with an explicit off
    // thinking level. Only an absent option means to use the factory default.
    const reasoning = options && Object.hasOwn(options, "reasoning") ? options.reasoning : resolved.reasoning;
    const requestModel = reasoning !== undefined && !model.reasoning ? { ...model, reasoning: true } : model;
    const forwarded: SimpleStreamOptions = {
      ...options,
      headers: stripCredentialHeaders(options?.headers),
      fetch: createCredentialSafeFetch(options?.fetch ?? globalThis.fetch, origin, keyless),
      apiKey: boundApiKey,
    };
    // pi-ai reserves `env` for provider configuration that takes precedence over the
    // host process. A member never supplies one: credentials and endpoints come from
    // the workspace config alone, so nothing can smuggle either in through it.
    delete forwarded.env;
    if (reasoning === undefined) {
      delete forwarded.reasoning;
    } else {
      forwarded.reasoning = reasoning;
    }
    const start = (adapter: ExternalAdapter): AssistantMessageEventStream => {
      if (signal?.aborted) return failedStream(requestModel, signal, "");
      // Return the adapter's own stream: events, usage and in-flight aborts
      // retain their native semantics. Only a setup throw needs a fallback.
      try {
        return adapter.streamSimple(requestModel, context, forwarded);
      } catch {
        return failedStream(requestModel, signal, "Could not start the external model request.");
      }
    };
    const adapter = loadAdapter(protocol);
    // StreamFn accepts both shapes; after the first load retain the synchronous path.
    return adapter instanceof Promise
      ? adapter.then(start, () => failedStream(requestModel, signal, "Could not load the external model adapter."))
      : start(adapter);
  };

  return { model, streamFn };
}
