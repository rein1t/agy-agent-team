import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ALLOWED_TOOLS, loadModelRegistry } from "../src/external/config.js";
import { ConfiguredJsonError, type ConfiguredJsonRequest } from "../src/external/configured-json.js";
import {
  createModelSettingsRedactor, deleteModelProvider, discoverModelProvider, listModelProviders, resolveModelProviderCredential,
  saveModelProvider, testModelProvider as testConnection, type ProviderContext, type ProviderDraft,
} from "../src/external/provider-settings.js";
import { inspectRuntimePolicyFile, loadRuntimePolicySettings, resolveRuntimePolicy, RUNTIME_POLICY_DEFAULTS } from "../src/runtime-policy.js";

const FAKE_LITERAL = "synthetic-Literal!949";
const FAKE_ENV_KEY = "synthetic-Environment!719";
const ENV = "AGY_PROVIDER_TEST_KEY";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function fixture(env: NodeJS.ProcessEnv = {}): ProviderContext {
  const root = mkdtempSync(join(tmpdir(), "agent-team-providers-"));
  roots.push(root);
  const workspaceRoot = join(root, "workspace");
  const home = join(root, "home");
  mkdirSync(workspaceRoot);
  mkdirSync(home);
  return { workspaceRoot, home, env };
}

function workspaceFile(context: ProviderContext): string {
  return join(context.workspaceRoot, ".agent-team", "models.json");
}

function globalFile(context: ProviderContext): string {
  return join(context.home!, ".gemini", "config", "agent-team", "models.json");
}

function writeFixture(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value), "utf8");
}

function draft(overrides: Partial<ProviderDraft> = {}): ProviderDraft {
  return {
    id: "team-models", displayName: "Test Provider", protocol: "openai-completions",
    baseUrl: "https://models.example.test/v1", apiKey: FAKE_LITERAL, ...overrides,
  };
}

describe("workspace model trust boundary", () => {
  const model = { protocol: "openai-responses", modelId: "fixture", baseUrl: "https://models.example.test/v1", apiKeyEnv: ENV };
  const registry = (context: ProviderContext) => loadModelRegistry(context.workspaceRoot, { globalConfigPath: globalFile(context), env: context.env });

  it("reuses a file-local parse while refreshing ENV, guard decisions and workspace selection", () => {
    const env = { [ENV]: FAKE_ENV_KEY };
    const context = fixture(env);
    const other = { ...fixture(), home: context.home, env };
    writeFixture(globalFile(context), { models: { Default: model } });
    const file = workspaceFile(context);
    const local = (modelId: string) => ({ models: { DEFAULT: { ...model, modelId } } });
    writeFixture(file, local("alpha"));
    writeFixture(workspaceFile(other), local("bravo"));
    const first = registry(context);
    expect(first.getModel("default").modelId).toBe("alpha");
    expect(first.redact(FAKE_ENV_KEY)).toBe("[redacted]");
    env[ENV] = "alternate-fixture-value!";
    const refreshed = registry(context);
    expect(refreshed.getModel("default")).toBe(first.getModel("default"));
    expect(refreshed.getApiKey("default")).toBe(env[ENV]);
    expect(refreshed.redact(env[ENV]!)).toBe("[redacted]");
    expect(refreshed.redact(FAKE_ENV_KEY)).toBe(FAKE_ENV_KEY);
    expect(registry(other).getModel("default").modelId).toBe("bravo");

    const stamp = new Date("2024-03-01T12:00:00Z");
    utimesSync(file, stamp, stamp);
    expect(registry(context).getModel("default").modelId).toBe("alpha");
    const before = statSync(file, { bigint: true });
    writeFixture(file, local("delta"));
    utimesSync(file, stamp, stamp);
    const after = statSync(file, { bigint: true });
    expect([after.dev, after.ino, after.size, after.mtimeNs]).toEqual([before.dev, before.ino, before.size, before.mtimeNs]);
    expect(registry(context).getModel("default").modelId).toBe("delta");

    writeFixture(globalFile(context), { models: { Default: { ...model, baseUrl: "https://revoked.example.test/v1" } } });
    expect(() => registry(context)).toThrow(/cannot override baseUrl/u);
    writeFixture(globalFile(context), { models: { Default: model } });
    writeFileSync(file, "{ broken JSON");
    expect(() => registry(context)).toThrow(/workspace models config is not valid JSON/u);
    rmSync(file);
    expect(registry(context).getModel("default").modelId).toBe("fixture");
    expect(registry(other).getModel("default").modelId).toBe("bravo");
  });

  it("rejects a previously cached workspace file that gains a hardlink", () => {
    const context = fixture();
    const file = workspaceFile(context);
    writeFixture(file, { models: { Local: { ...model, baseUrl: "http://localhost:4000", apiKeyEnv: undefined } } });
    expect(registry(context).getModel("local").modelId).toBe("fixture");
    linkSync(file, join(dirname(file), "hardlink.json"));
    expect(() => registry(context)).toThrow(/must not be a hardlink/u);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("does not reuse a workspace config after read permission is revoked", () => {
    const context = fixture();
    const file = workspaceFile(context);
    writeFixture(file, { models: { Local: { ...model, baseUrl: "http://localhost:4000", apiKeyEnv: undefined } } });
    expect(registry(context).getModel("local").modelId).toBe("fixture");
    chmodSync(file, 0o000);
    try {
      expect(() => registry(context)).toThrow(/could not be opened/u);
    } finally {
      chmodSync(file, 0o600);
    }
  });

  it.each([
    { baseUrl: "https://other.example.test/v1" },
    { baseUrl: "https://models.example.test/another-path" },
    { apiKeyEnv: "ANOTHER_KEY" },
    { apiKey: FAKE_LITERAL },
  ])("rejects a case-insensitive global alias retarget before ENV lookup (%#)", (change) => {
    const lookup = vi.fn(() => FAKE_ENV_KEY);
    const context = fixture(Object.defineProperty({}, ENV, { get: lookup }));
    writeFixture(globalFile(context), { models: { Default: model } });
    writeFixture(workspaceFile(context), { models: { DEFAULT: { ...model, ...change } } });
    expect(() => registry(context)).toThrow(/cannot override baseUrl, apiKeyEnv, or apiKey/u);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("checks the exact origin for new ENV aliases and permits normalized trusted targets and model tuning", () => {
    const context = fixture({ [ENV]: FAKE_ENV_KEY });
    writeFixture(globalFile(context), { models: { Default: model } });
    const overrides = { ...model, baseUrl: "https://MODELS.example.test:443/v1/", modelId: "variant" };
    for (const baseUrl of ["https://models.example.test:9443", "https://models.example.test.other.test", "http://localhost:8000"]) {
      writeFixture(workspaceFile(context), { models: { Extra: { ...model, baseUrl } } });
      expect(() => registry(context)).toThrow(/apiKeyEnv.*unconfigured endpoint origin/u);
    }
    writeFixture(workspaceFile(context), { models: { default: overrides, Extra: { ...model, baseUrl: "https://models.example.test/v2" } } });
    expect(registry(context).getModel("DEFAULT").modelId).toBe("variant");
    expect(registry(context).getApiKey("extra")).toBe(FAKE_ENV_KEY);
    expect(JSON.stringify(registry(context).listModels())).not.toContain(FAKE_ENV_KEY);
  });

  it("lists invalid workspace settings for repair without consulting their ENV names", () => {
    const lookup = vi.fn(() => FAKE_ENV_KEY);
    const context = fixture(Object.defineProperty({}, ENV, { get: lookup }));
    const baseUrl = "https://api.deepseek.com/v1";
    const provider = { displayName: "Fixture", baseUrl, protocol: "openai-responses", apiKeyEnv: ENV, aliases: ["Default"] };
    writeFixture(workspaceFile(context), {
      providers: { deepseek: provider },
      models: { Default: { ...model, baseUrl } },
    });
    // First an unknown origin, then an existing alias with a forbidden credential change.
    for (const global of [{}, { models: { default: { ...model, baseUrl, apiKeyEnv: "GLOBAL_TEST_KEY" } } }]) {
      writeFixture(globalFile(context), global);
      expect(listModelProviders(context, "workspace").providers[0]).toMatchObject({
        id: "deepseek", credential: { configured: false, envDetected: false },
      });
      expect(listModelProviders(context, "global").providers).toEqual([]);
      createModelSettingsRedactor(context, (value) => value);
      expect(resolveModelProviderCredential(context, "deepseek")).toBeUndefined();
      expect(lookup).not.toHaveBeenCalled();
    }
  });

  it("rejects unauthorized provider drafts before saving or contacting the catalog", async () => {
    const context = fixture({ [ENV]: FAKE_ENV_KEY });
    const request = vi.fn<ConfiguredJsonRequest>();
    const bad = draft({ apiKeyEnv: ENV });
    await expect(saveModelProvider(context, "workspace", bad)).rejects.toThrow(/global models.json/u);
    await expect(testConnection(context, "workspace", bad, undefined, request)).rejects.toThrow(/global models.json/u);
    expect(request).not.toHaveBeenCalled();
    expect(listModelProviders(context, "workspace").providers).toEqual([]);
    await saveModelProvider(context, "global", draft({ models: [{ id: "fixture", alias: "EXISTING" }] }));
    await expect(saveModelProvider(context, "workspace", { ...bad, models: [{ id: "second", alias: "existing" }] }))
      .rejects.toThrow(/cannot override/u);
    expect(listModelProviders(context, "workspace").providers).toEqual([]);
  });

  it("binds a workspace apiKeyEnv to the exact global endpoint origin that configured it", () => {
    const proxyKey = vi.fn(() => "synthetic-Proxy!611");
    const otherKey = vi.fn(() => "synthetic-Unbound!612");
    const context = fixture(Object.defineProperties({} as NodeJS.ProcessEnv, {
      PROXY_KEY: { get: proxyKey, enumerable: true },
      OPENAI_API_KEY: { get: otherKey, enumerable: true },
    }));
    const globalModel = {
      protocol: "openai-completions", modelId: "proxy-model", baseUrl: "https://proxy.example.test/v1", apiKeyEnv: "PROXY_KEY",
    };
    writeFixture(globalFile(context), { models: { Proxy: globalModel } });
    const trusted = { ...globalModel, modelId: "other-model", baseUrl: "https://proxy.example.test/other" };
    writeFixture(workspaceFile(context), { models: { Other: trusted } });
    expect(registry(context).getApiKey("other")).toBe("synthetic-Proxy!611");
    expect(proxyKey).toHaveBeenCalled();
    const unbound = { ...trusted, apiKeyEnv: "OPENAI_API_KEY" };
    writeFixture(workspaceFile(context), { models: { Other: trusted, Sneaky: unbound } });
    expect(() => registry(context)).toThrow(/does not bind/u);
    expect(otherKey).not.toHaveBeenCalled();
  });

  it("keeps workspace provider drafts inside a globally bound credential origin", async () => {
    const otherKey = vi.fn(() => "synthetic-Unbound!612");
    const context = fixture(Object.defineProperties({} as NodeJS.ProcessEnv, {
      PROXY_KEY: { get: () => "synthetic-Proxy!611", enumerable: true },
      OPENAI_API_KEY: { get: otherKey, enumerable: true },
    }));
    await saveModelProvider(context, "global", draft({
      id: "proxy", baseUrl: "https://proxy.example.test/v1", apiKey: undefined, apiKeyEnv: "PROXY_KEY",
    }));
    const targeted = draft({
      id: "workspace-proxy", baseUrl: "https://proxy.example.test/v2", apiKey: undefined, apiKeyEnv: "PROXY_KEY",
      models: [{ id: "model-a" }],
    });
    const saved = await saveModelProvider(context, "workspace", targeted);
    expect(saved.providers.find((provider) => provider.id === "workspace-proxy")?.credential)
      .toMatchObject({ configured: true, envDetected: true });
    const request = vi.fn<ConfiguredJsonRequest>();
    const envReads = otherKey.mock.calls.length;
    const unbound = { ...targeted, id: "sneaky", apiKeyEnv: "OPENAI_API_KEY" };
    await expect(saveModelProvider(context, "workspace", unbound)).rejects.toThrow(/does not bind/u);
    await expect(testConnection(context, "workspace", unbound, undefined, request)).rejects.toThrow(/does not bind/u);
    // Preset detection may inspect OPENAI_API_KEY for its boolean status; the rejected draft adds no read.
    expect(otherKey).toHaveBeenCalledTimes(envReads);
    expect(request).not.toHaveBeenCalled();
    expect(readFileSync(workspaceFile(context), "utf8")).not.toContain("sneaky");
  });

  it("binds a global provider entry that has no enabled models to its credential origin", () => {
    const context = fixture({ [ENV]: FAKE_ENV_KEY });
    const proxy = { id: "proxy", baseUrl: "https://proxy.example.test/v1", apiKeyEnv: ENV };
    writeFixture(globalFile(context), { providers: { proxy } });
    writeFixture(workspaceFile(context), { models: { Through: { ...model, baseUrl: "https://proxy.example.test/v1" } } });
    expect(registry(context).getApiKey("through")).toBe(FAKE_ENV_KEY);
    // A literal-only global provider configures the origin but binds no ENV name.
    writeFixture(globalFile(context), { providers: { proxy: { ...proxy, apiKeyEnv: undefined, apiKey: FAKE_LITERAL } } });
    expect(() => registry(context)).toThrow(/does not bind/u);
  });
});

describe("runtime policy file reuse", () => {
  it("recomputes provider, alias and overrides and isolates returned and workspace state", () => {
    const context = fixture();
    const other = { ...fixture(), home: context.home };
    const global = join(dirname(globalFile(context)), "runtime-policy.json");
    const local = join(dirname(workspaceFile(context)), "runtime-policy.json");
    const otherFile = join(dirname(workspaceFile(other)), "runtime-policy.json");
    writeFixture(global, { defaultMaxTurns: 70, modelPolicies: { "openai-responses": { defaultMaxTurns: 71 } } });
    writeFixture(local, { modelPolicies: { "alias-a": { defaultMaxTurns: 81 }, "alias-b": { defaultMaxTurns: 82 } } });
    writeFixture(otherFile, { defaultMaxTurns: 91 });

    const resolve = (provider?: string, modelAlias?: string, defaultMaxTurns?: number) => resolveRuntimePolicy({
      ...context, provider, modelAlias, overrides: defaultMaxTurns === undefined ? undefined : { defaultMaxTurns },
    }).defaultMaxTurns;
    expect(resolve("openai-responses", "alias-a")).toBe(81);
    expect(resolve("openai-responses", "alias-b")).toBe(82);
    expect(resolve("openai-responses", undefined, 101)).toBe(101);
    expect(resolve("openai-responses")).toBe(71);
    expect(resolve("anthropic")).toBe(70);
    expect(resolveRuntimePolicy(other).defaultMaxTurns).toBe(91);

    const view = loadRuntimePolicySettings("workspace", context.workspaceRoot, context.home);
    view.workspacePatch.modelPolicies!["alias-a"]!.defaultMaxTurns = 400;
    const inspect = () => inspectRuntimePolicyFile("workspace", context.workspaceRoot, context.home);
    inspect().data!.modelPolicies!["alias-a"]!.defaultMaxTurns = 500;
    expect(resolve(undefined, "alias-a")).toBe(81);

    writeFixture(local, { defaultMaxTurns: 98 });
    expect(resolve()).toBe(98);
    writeFileSync(local, "{ broken JSON");
    expect(inspect()).toEqual({ exists: true, valid: false, error: "Unable to read runtime-policy.json safely." });
    expect(resolve()).toBe(70);
    writeFixture(local, { defaultMaxTurns: 0 });
    expect(inspect()).toMatchObject({ exists: true, valid: false });
    rmSync(local);
    expect(inspect()).toEqual({ exists: false, valid: true });
    expect(resolve()).toBe(70);
    rmSync(global);
    expect(resolve()).toBe(RUNTIME_POLICY_DEFAULTS.defaultMaxTurns);
    expect(resolveRuntimePolicy(other).defaultMaxTurns).toBe(91);
  });
});

describe("provider preset settings", () => {
  it("ships the spec presets with bundled Pi metadata and no enabled models", () => {
    const settings = listModelProviders(fixture(), "global");
    expect(settings.providers).toEqual([]);
    expect(settings.legacyCount).toBe(0);
    expect(settings.presets).toHaveLength(38);
    expect(new Set(settings.presets.map((preset) => preset.id)).size).toBe(38);
    expect(settings.presets.find((preset) => preset.id === "deepseek")).toMatchObject({
      baseUrl: "https://api.deepseek.com/v1", apiKeyEnv: "DEEPSEEK_API_KEY",
      models: expect.arrayContaining([expect.objectContaining({ id: expect.any(String), contextWindow: expect.any(Number) })]),
    });
    expect(settings.presets.every((preset) => preset.models.length <= 64)).toBe(true);
  });

  it("reports usable preset ENV as booleans without a saved provider or key value", () => {
    const { providers, presets } = listModelProviders(fixture({
      DEEPSEEK_API_KEY: FAKE_ENV_KEY, ANTHROPIC_API_KEY: "  ", OPENAI_API_KEY: "invalid\nkey",
    }), "workspace");
    const preset = (id: string) => presets.find((entry) => entry.id === id);
    expect(providers).toEqual([]);
    expect(preset("deepseek")).toMatchObject({ apiKeyEnv: "DEEPSEEK_API_KEY", envDetected: true });
    expect(preset("anthropic")).toMatchObject({ apiKeyEnv: "ANTHROPIC_API_KEY", envDetected: false });
    expect(preset("openai")).toMatchObject({ apiKeyEnv: "OPENAI_API_KEY", envDetected: false });
    expect(preset("google")).toMatchObject({ apiKeyEnv: "GEMINI_API_KEY", envDetected: false });
    expect(preset("ollama")).not.toHaveProperty("envDetected");
    expect(JSON.stringify(presets)).not.toContain(FAKE_ENV_KEY);
  });

  it("omits a preset ENV status when the variable name is redacted", () => {
    const context = fixture({ DEEPSEEK_API_KEY: FAKE_ENV_KEY });
    writeFixture(globalFile(context), { models: { Legacy: {
      protocol: "openai-responses", baseUrl: "https://models.example.test", modelId: "legacy", apiKey: "DEEPSEEK_API_KEY",
    } } });
    const { presets } = listModelProviders(context, "workspace");
    const preset = presets.find((entry) => entry.id === "deepseek");
    expect(preset?.id).toBe("deepseek");
    expect(preset?.apiKeyEnv).toBeUndefined();
    expect(preset).not.toHaveProperty("envDetected");
  });

  it("stores atomically in the legacy flat registry and does not overwrite unmanaged aliases", async () => {
    const context = fixture({ [ENV]: FAKE_ENV_KEY });
    const file = workspaceFile(context);
    const manual = { protocol: "openai-responses", baseUrl: "https://manual.example.test/v1", modelId: "legacy", apiKey: "synthetic-manual!099" };
    writeFixture(file, { models: { Manual: manual } });
    await saveModelProvider(context, "global", draft({ baseUrl: "https://anthropic.example.test", apiKeyEnv: ENV }));
    const result = await saveModelProvider(context, "workspace", draft({
      protocol: "anthropic", baseUrl: "https://ANTHROPIC.example.test:443/", apiKeyEnv: ENV,
      models: [{ id: "models/alpha-1", contextWindow: 1024, maxTurns: 4 }, { id: "模型 / variant + name", allowedTools: ["git_status"] }],
    }));
    expect(result.legacyCount).toBe(1);
    expect(result.providers[0]).toMatchObject({
      id: "team-models", baseUrl: "https://anthropic.example.test", protocol: "anthropic", apiKeyEnv: ENV,
      credential: { configured: true, keyPreview: "••••••••", envVar: ENV, envDetected: true },
      models: [
        { id: "models/alpha-1", alias: "team-models/models/alpha-1", maxTokens: 1024, maxTurns: 4, allowedTools: ["read_file"] },
        { id: "模型 / variant + name", alias: expect.stringMatching(/^team-models[/]variant-name-[0-9a-f]{12}$/u), allowedTools: ["git_status"] },
      ],
    });
    const publicJson = JSON.stringify(result);
    for (const key of [FAKE_LITERAL, FAKE_ENV_KEY, manual.apiKey]) expect(publicJson).not.toContain(key);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    expect(saved.models.Manual).toEqual(manual);
    expect(saved.models["team-models/models/alpha-1"]).toMatchObject({
      protocol: "anthropic-messages", modelId: "models/alpha-1", apiKey: FAKE_LITERAL, apiKeyEnv: ENV,
    });
    expect(saved.providers["team-models"].aliases).toContain("team-models/models/alpha-1");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    const registry = loadModelRegistry(context.workspaceRoot, { globalConfigPath: globalFile(context), env: context.env });
    expect(registry.getApiKey("TEAM-MODELS/models/alpha-1")).toBe(FAKE_ENV_KEY);
    // The editor omits allowedTools so the key stays absent from disk, but runtime resolution
    // must still yield the built-in default instead of losing the effective tool allowlist.
    expect([...registry.getModel("team-models/models/alpha-1").allowedTools]).toEqual([...DEFAULT_ALLOWED_TOOLS]);
    delete context.env![ENV];
    expect(registry.getApiKey("team-models/models/alpha-1")).toBe(FAKE_LITERAL);
    await expect(saveModelProvider(context, "workspace", draft({ models: [{ id: "takeover", alias: "mAnUaL" }] })))
      .rejects.toThrow(/collides/u);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(saved);
    const removed = await deleteModelProvider(context, "workspace", "team-models");
    expect(removed.providers).toEqual([]);
    expect(removed.legacyCount).toBe(1);
    expect(JSON.parse(readFileSync(file, "utf8")).models).toEqual({ Manual: manual });
  });

  it("retains a write-only key on same-origin updates, permits clearing, and rejects changed-origin reuse", async () => {
    const context = fixture();
    await saveModelProvider(context, "global", draft({ apiKeyEnv: ENV }));
    const saved = await saveModelProvider(context, "global", draft({ apiKey: "", apiKeyEnv: ENV, baseUrl: "https://MODELS.example.test:443/new" }));
    expect(saved.providers[0]?.credential).toEqual({ configured: true, envDetected: false, envVar: ENV, keyPreview: "••••••••" });
    expect(saved.providers[0]?.models).toEqual([]);
    await expect(saveModelProvider(context, "global", draft({ apiKey: "", apiKeyEnv: ENV, baseUrl: "https://another.example.test" })))
      .rejects.toThrow(/changing the provider origin/u);
    await expect(saveModelProvider(context, "global", draft({ apiKey: "", baseUrl: "https://another.example.test" })))
      .rejects.toThrow(/requires an API key/u);
    const cleared = await saveModelProvider(context, "global", draft({ apiKey: "", apiKeyEnv: ENV, clearKey: true }));
    expect(cleared.providers[0]?.credential).toMatchObject({ configured: false, envDetected: false, envVar: ENV });
    expect(cleared.providers[0]?.credential.keyPreview).toBeUndefined();
    expect(readFileSync(globalFile(context), "utf8")).not.toContain(FAKE_LITERAL);
  });

  it("limits enabled aliases per scope, with workspace tuning over an unchanged global target", async () => {
    const context = fixture();
    const models = Array.from({ length: 64 }, (_, index) => ({ id: `model-${index}`, alias: `shared-${index}` }));
    await saveModelProvider(context, "global", draft({ models }));
    await saveModelProvider(context, "workspace", draft({
      models: [{ id: "workspace-model", alias: "SHARED-0" }],
    }));
    await expect(saveModelProvider(context, "global", draft({ id: "other", models: [{ id: "extra" }] }))).rejects.toThrow(/64 enabled/u);
    expect(listModelProviders(context, "global").providers[0]?.models).toHaveLength(64);
    expect(listModelProviders(context, "workspace").providers[0]?.models).toHaveLength(1);
    const registry = loadModelRegistry(context.workspaceRoot, { globalConfigPath: globalFile(context), env: context.env });
    expect(registry.getModel("shared-0").modelId).toBe("workspace-model");
  });

  it("keeps omitted model tuning omitted so runtime policy inheritance survives a round trip", async () => {
    const context = fixture();
    const registry = () => loadModelRegistry(context.workspaceRoot, { globalConfigPath: globalFile(context), env: context.env });
    const saved = await saveModelProvider(context, "workspace", draft({
      models: [{ id: "inherit" }, { id: "tiny-window", contextWindow: 2048 }, { id: "priced", pricing: { input: 2, output: 4 } }],
    }));
    const inheritAlias = saved.providers[0]?.models[0]?.alias ?? "";
    const tinyAlias = saved.providers[0]?.models[1]?.alias ?? "";
    const pricedAlias = saved.providers[0]?.models[2]?.alias ?? "";
    expect(inheritAlias.length).toBeGreaterThan(0);
    expect(tinyAlias.length).toBeGreaterThan(0);
    expect(pricedAlias.length).toBeGreaterThan(0);
    // The editor must not receive fabricated defaults: a round trip through it would
    // otherwise resave them and turn inheritance into an explicit override.
    expect(saved.providers[0]?.models[0]).toMatchObject({ toolsInherited: true, allowedTools: ["read_file"] });
    for (const key of ["contextWindow", "maxTokens", "maxTurns", "reasoningEffort"] as const) {
      expect(saved.providers[0]?.models[0]).not.toHaveProperty(key);
    }
    const file = JSON.parse(readFileSync(workspaceFile(context), "utf8"));
    expect(file.models[inheritAlias]).not.toHaveProperty("maxTurns");
    expect(file.models[inheritAlias]).not.toHaveProperty("allowedTools");
    expect(file.models[inheritAlias]).not.toHaveProperty("contextWindow");
    expect(registry().getModel(inheritAlias).maxTurnsExplicit).toBeUndefined();
    // A window below the default output cap still materializes maxTokens, because
    // config.ts validates the default maxTokens against contextWindow.
    expect(file.models[tinyAlias]).toMatchObject({ contextWindow: 2048, maxTokens: 2048 });
    expect(file.models[tinyAlias]).not.toHaveProperty("maxTurns");
    expect(registry().getModel(tinyAlias).maxTurnsExplicit).toBeUndefined();
    // Explicit USD pricing survives the editor round trip with only the rates that were
    // written, while the runtime registry fills unset rates with zero so pi-ai can
    // bill each request from the configured per-million-token prices.
    expect(saved.providers[0]?.models[2]?.pricing).toEqual({ input: 2, output: 4 });
    expect(file.models[pricedAlias]).toMatchObject({ pricing: { input: 2, output: 4 } });
    expect(Object.keys(file.models[pricedAlias].pricing).sort()).toEqual(["input", "output"]);
    expect(registry().getModel(pricedAlias).pricing).toEqual({ input: 2, output: 4, cacheRead: 0, cacheWrite: 0 });
    // Explicit tuning is persisted, and maxTurnsExplicit is what makes the per-model
    // budget win over runtimePolicy.defaultMaxTurns (P2-06 root cause).
    await saveModelProvider(context, "workspace", draft({
      models: [{ id: "inherit", maxTurns: 7, reasoningEffort: "low", allowedTools: ["git_status"] }],
    }));
    const explicit = JSON.parse(readFileSync(workspaceFile(context), "utf8")).models[inheritAlias];
    expect(explicit).toMatchObject({ maxTurns: 7, reasoningEffort: "low", allowedTools: ["git_status"] });
    const config = registry().getModel(inheritAlias);
    expect(config).toMatchObject({ maxTurns: 7, maxTurnsExplicit: true, reasoningEffort: "low" });
    expect([...config.allowedTools]).toEqual(["git_status"]);
  });

  it("rejects partial model pricing instead of filling a missing direction with zero", async () => {
    const context = fixture();
    writeFixture(workspaceFile(context), { models: {} });
    const original = readFileSync(workspaceFile(context), "utf8");
    for (const pricing of [
      { input: 2 }, { output: 4 }, { cacheRead: 1, cacheWrite: 2 }, { input: 0 }, { output: 0 },
    ]) {
      await expect(saveModelProvider(context, "workspace", draft({
        models: [{ id: "partial-price", pricing }],
      }))).rejects.toThrow(/Invalid model provider settings/u);
      expect(readFileSync(workspaceFile(context), "utf8")).toBe(original);
    }
    await expect(saveModelProvider(context, "workspace", draft({
      models: [{ id: "empty-price", pricing: {} }],
    }))).rejects.toThrow(/Invalid model provider settings/u);
    expect(readFileSync(workspaceFile(context), "utf8")).toBe(original);
  });

  it("keeps explicit zero pricing and optional cache rates through a settings round trip", async () => {
    const context = fixture();
    const saved = await saveModelProvider(context, "workspace", draft({
      models: [
        { id: "free", pricing: { input: 0, output: 0 } },
        { id: "cached", pricing: { input: 2, output: 4, cacheRead: 1, cacheWrite: 0 } },
        { id: "unpriced" },
      ],
    }));
    const models = saved.providers[0]?.models ?? [];
    const byId = new Map(models.map((model) => [model.id, model]));
    expect(byId.get("free")?.pricing).toEqual({ input: 0, output: 0 });
    expect(byId.get("cached")?.pricing).toEqual({ input: 2, output: 4, cacheRead: 1, cacheWrite: 0 });
    expect(byId.get("unpriced")?.pricing).toBeUndefined();

    const file = JSON.parse(readFileSync(workspaceFile(context), "utf8"));
    const freeAlias = byId.get("free")?.alias ?? "";
    const cachedAlias = byId.get("cached")?.alias ?? "";
    const unpricedAlias = byId.get("unpriced")?.alias ?? "";
    expect(Object.keys(file.models[freeAlias].pricing).sort()).toEqual(["input", "output"]);
    expect(file.models[cachedAlias].pricing).toEqual({ input: 2, output: 4, cacheRead: 1, cacheWrite: 0 });
    expect(file.models[unpricedAlias]).not.toHaveProperty("pricing");

    const registry = loadModelRegistry(context.workspaceRoot, { globalConfigPath: globalFile(context), env: context.env });
    expect(registry.getModel(freeAlias).pricing).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    expect(registry.getModel(cachedAlias).pricing).toEqual({ input: 2, output: 4, cacheRead: 1, cacheWrite: 0 });
    expect(registry.getModel(unpricedAlias).pricing).toBeUndefined();
  });

  it("rejects stored partial model pricing when reading the settings list", () => {
    const context = fixture();
    writeFixture(workspaceFile(context), {
      models: {
        partial: {
          protocol: "openai-completions", baseUrl: "https://models.example.test/v1", modelId: "partial-model",
          apiKey: FAKE_LITERAL, pricing: { input: 2 },
        },
      },
    });
    expect(() => listModelProviders(context, "workspace")).toThrow(/malformed/u);
  });

  it("rejects invalid input, secret copies, and malformed documents without damage", async () => {
    const context = fixture({ [ENV]: FAKE_ENV_KEY });
    const file = workspaceFile(context);
    const unrecognized = { ...draft(), hidden: FAKE_LITERAL };
    const futureSecrets = [
      unrecognized, draft({ displayName: `copy of ${FAKE_LITERAL}` }),
      draft({ baseUrl: `https://models.example.test/${FAKE_LITERAL.replace("!", "%21")}` }),
      draft({ apiKeyEnv: ENV, models: [{ id: `exact-${FAKE_ENV_KEY}-copy` }] }),
      draft({ baseUrl: "http://models.example.test/v1" }), draft({ baseUrl: `https://user:${FAKE_LITERAL}@models.example.test/v1` }),
      draft({ baseUrl: `https://models.example.test/v1?token=${FAKE_LITERAL}` }),
      draft({ baseUrl: `https://models.example.test/${"模".repeat(240)}` }),
      draft({ models: [{ id: "bad-alias", alias: "namespace/.//bad" }] }),
      draft({ models: [{ id: "oversized-output", contextWindow: 100, maxTokens: 101 }] }),
      draft({ models: [{ id: "negative-price", pricing: { input: -1 } }] }),
      draft({ models: [{ id: "empty-price", pricing: {} }] }),
    ];
    for (const bad of futureSecrets) {
      await expect(saveModelProvider(context, "workspace", bad)).rejects.toThrow(expect.not.stringContaining(FAKE_LITERAL));
    }
    writeFixture(file, { providers: { unrelated: { aliases: [FAKE_LITERAL] } }, models: {} });
    const original = readFileSync(file, "utf8");
    expect(() => listModelProviders(context, "workspace")).toThrow(/malformed/u);
    await expect(deleteModelProvider(context, "workspace", "unrelated")).rejects.toThrow(/malformed/u);
    expect(readFileSync(file, "utf8")).toBe(original);
  });
});

describe("model provider discovery", () => {
  it.each(["openai-completions", "openai-responses"] as const)("queries %s with preferred auth and filters reflected keys", async (protocol) => {
    const context = fixture({ [ENV]: FAKE_ENV_KEY });
    const signal = new AbortController().signal;
    const request = vi.fn<ConfiguredJsonRequest>().mockResolvedValue({ data: [
      { id: "model-1", label: FAKE_LITERAL, context_length: 4096, max_tokens: 1024, apiKey: FAKE_ENV_KEY },
      { id: "model-1", displayName: "duplicate" },
      { id: `prefix/${FAKE_ENV_KEY}` }, { id: "invalid\nID" },
      { id: FAKE_LITERAL.replace("!", "%21") },
      { id: "safe-model", name: "Friendly Model" },
    ] });
    const activeDraft = draft({ protocol, apiKeyEnv: ENV });
    await saveModelProvider(context, "global", activeDraft);
    const result = await discoverModelProvider(context, "workspace", activeDraft, signal, request);
    expect(request).toHaveBeenCalledExactlyOnceWith(new URL("https://models.example.test/v1/models"), {
      method: "GET", headers: { accept: "application/json", authorization: `Bearer ${FAKE_ENV_KEY}` }, signal,
    });
    expect(result).toEqual({ models: [{ id: "model-1", contextWindow: 4096, maxTokens: 1024 }, { id: "safe-model", label: "Friendly Model" }] });
    expect(await testConnection(context, "workspace", activeDraft, signal, request)).toEqual({ ok: true, modelCount: 2 });
  });

  it("filters even short credentials copied as a substring of a catalog identifier", async () => {
    const request = vi.fn<ConfiguredJsonRequest>().mockResolvedValue({ data: [{ id: "prefixabCsuffix" }, { id: "clean" }] });
    await expect(discoverModelProvider(fixture(), "workspace", draft({ apiKey: "abC" }), undefined, request))
      .resolves.toEqual({ models: [{ id: "clean" }] });
  });

  it("uses Anthropic and Gemini endpoints and provider-specific auth headers", async () => {
    const context = fixture();
    const request = vi.fn<ConfiguredJsonRequest>()
      .mockResolvedValueOnce({ data: [{ id: "claude-test", display_name: "Claude Test" }] })
      .mockResolvedValueOnce({ models: [
        { name: "models/gemini-test", displayName: "Gemini Test", inputTokenLimit: 1000, outputTokenLimit: 200, supportedGenerationMethods: ["generateContent"] },
        { name: "models/embed-test", supportedGenerationMethods: ["embedContent"] },
      ] });
    expect(await discoverModelProvider(context, "workspace", draft({ protocol: "anthropic", baseUrl: "https://anthropic.example.test/v1/" }), undefined, request))
      .toEqual({ models: [{ id: "claude-test", label: "Claude Test" }] });
    expect(request.mock.calls[0]?.[0].href).toBe("https://anthropic.example.test/v1/models");
    expect(request.mock.calls[0]?.[1]?.headers).toEqual({ accept: "application/json", "anthropic-version": "2023-06-01", "x-api-key": FAKE_LITERAL });
    expect(await discoverModelProvider(context, "workspace", draft({ protocol: "google", baseUrl: "https://google.example.test" }), undefined, request))
      .toEqual({ models: [{ id: "gemini-test", label: "Gemini Test", contextWindow: 1000, maxTokens: 200 }] });
    expect(request.mock.calls[1]?.[0].href).toBe("https://google.example.test/v1beta/models");
    expect(request.mock.calls[1]?.[1]?.headers).toEqual({ accept: "application/json", "x-goog-api-key": FAKE_LITERAL });
  });

  it("supports keyless Ollama and retries root api/tags without credentials", async () => {
    const context = fixture({ [ENV]: FAKE_ENV_KEY });
    const local = draft({ id: "ollama", baseUrl: "http://127.0.0.1:11434/v1", apiKeyEnv: ENV, models: [{ id: "llama3:latest" }] });
    const request = vi.fn<ConfiguredJsonRequest>()
      .mockRejectedValueOnce(new Error(`synthetic gateway error: ${FAKE_LITERAL}`))
      .mockResolvedValueOnce({ models: [{ name: "llama3:latest" }, { model: "qwen2.5:latest" }, { name: "llama3:latest" }] });
    expect(await discoverModelProvider(context, "workspace", local, undefined, request)).toEqual({ models: [{ id: "llama3:latest" }, { id: "qwen2.5:latest" }] });
    expect(request.mock.calls.map(([url, options]) => ({ url: url.href, headers: options?.headers }))).toEqual([
      { url: "http://127.0.0.1:11434/v1/models", headers: { accept: "application/json" } },
      { url: "http://127.0.0.1:11434/api/tags", headers: { accept: "application/json" } },
    ]);
    const list = await saveModelProvider(context, "workspace", local);
    expect(list.providers[0]?.credential).toMatchObject({ configured: true, envDetected: false });
    const contents = readFileSync(workspaceFile(context), "utf8");
    expect(contents).not.toContain(FAKE_LITERAL);
    expect(contents).not.toContain(ENV);
    expect(loadModelRegistry(context.workspaceRoot, { globalConfigPath: globalFile(context), env: context.env }).getApiKey("ollama/llama3:latest")).toBe("");
  });

  it("keeps Ollama catalog fallback for an incompatible endpoint, not a transport or credential failure", async () => {
    const context = fixture();
    const local = draft({ id: "ollama", baseUrl: "http://127.0.0.1:11434/v1" });
    const request = vi.fn<ConfiguredJsonRequest>()
      .mockRejectedValueOnce(new ConfiguredJsonError("http", 404))
      .mockResolvedValueOnce({ models: [{ name: "fixture-model" }] });
    await expect(discoverModelProvider(context, "workspace", local, undefined, request))
      .resolves.toEqual({ models: [{ id: "fixture-model" }] });
    expect(request.mock.calls.map(([url]) => url.pathname)).toEqual(["/v1/models", "/api/tags"]);
    for (const category of ["timeout", "blocked", "dns", "proxy", "tls", "credentials", "network"] as const) {
      request.mockClear().mockRejectedValueOnce(new ConfiguredJsonError(category));
      await expect(discoverModelProvider(context, "workspace", local, undefined, request))
        .rejects.toMatchObject({ code: "TEAM_PROVIDER_REQUEST_FAILED", details: { category } });
      expect(request).toHaveBeenCalledTimes(1);
    }
  });

  it("reports fixed Codex CLI diagnostics for startup failure, timeout and cancellation", async () => {
    const codex: ProviderDraft = {
      id: "codex-cli", displayName: "Codex CLI", protocol: "codex-cli", baseUrl: "http://127.0.0.1/codex-cli",
    };
    const env: NodeJS.ProcessEnv = {};
    const context = fixture(env);
    env.AGENT_TEAM_CODEX_BIN = join(context.workspaceRoot, "codex.cjs");
    const request = vi.fn<ConfiguredJsonRequest>();
    await expect(testConnection(context, "workspace", codex, undefined, request)).rejects.toMatchObject({
      code: "TEAM_PROVIDER_REQUEST_FAILED", details: { category: "cli_unavailable" },
    });
    writeFileSync(env.AGENT_TEAM_CODEX_BIN, `process.stderr.write(${JSON.stringify(FAKE_LITERAL)}); process.exitCode = 3;`);
    await expect(testConnection(context, "workspace", codex, undefined, request)).rejects.toMatchObject({
      code: "TEAM_PROVIDER_REQUEST_FAILED", details: { category: "cli_unavailable" },
      message: "Local CLI could not start. Install it or set its AGENT_TEAM_*_BIN environment variable to its executable.",
    });
    writeFileSync(env.AGENT_TEAM_CODEX_BIN, "setTimeout(() => {}, 30_000);");
    await expect(testConnection(context, "workspace", codex, undefined, request)).rejects.toMatchObject({
      code: "TEAM_PROVIDER_REQUEST_FAILED", details: { category: "timeout" },
    });
    const controller = new AbortController();
    controller.abort(FAKE_LITERAL);
    await expect(testConnection(context, "workspace", codex, controller.signal, request)).rejects.toMatchObject({
      code: "TEAM_INVALID_ARGUMENT", message: "Model provider request was cancelled.",
    });
    expect(request).not.toHaveBeenCalled();
  }, 10_000);

  it("applies the HTTP catalog's credential, label and size filters to discovered CLI models", async () => {
    const reflected = "opaque-reflected-fixture";
    const env: NodeJS.ProcessEnv = { [ENV]: reflected };
    const context = fixture(env);
    await saveModelProvider(context, "global", draft({ apiKeyEnv: ENV }));
    const file = join(context.workspaceRoot, "gemini.cjs");
    env.AGENT_TEAM_GEMINI_BIN = file;
    const rows = [
      { modelId: `prefix/${reflected}` }, { modelId: "label-secret", displayName: `Label ${reflected}` },
      { modelId: "label-control", displayName: "Bad\u000b" }, { modelId: "label-too-long", displayName: "z".repeat(201) },
      { modelId: "clean", displayName: " Trim me " },
      ...Array.from({ length: 300 }, (_, i) => ({ modelId: `extra-${i}` })),
    ];
    writeFileSync(file, `console.log(${JSON.stringify(JSON.stringify(rows))});`);
    const request = vi.fn<ConfiguredJsonRequest>();
    const { models } = await discoverModelProvider(context, "workspace", {
      id: "gemini-cli", displayName: "Gemini CLI", protocol: "gemini-cli", baseUrl: "http://127.0.0.1/gemini-cli",
    }, undefined, request);
    expect(models.slice(1, 5)).toEqual([
      { id: "label-secret" }, { id: "label-control" }, { id: "label-too-long" }, { id: "clean", label: "Trim me" },
    ]);
    expect(JSON.stringify(models)).not.toContain(reflected);
    expect(models.length).toBeLessThanOrEqual(256);
    expect(request).not.toHaveBeenCalled();
  });

  it("bounds catalog output and never relays transport errors or abort reasons", async () => {
    const context = fixture();
    const request = vi.fn<ConfiguredJsonRequest>()
      .mockResolvedValueOnce({ data: Array.from({ length: 500 }, (_, i) => ({ id: `m-${i}` })) })
      .mockRejectedValueOnce(new Error(FAKE_LITERAL));
    expect((await discoverModelProvider(context, "workspace", draft(), undefined, request)).models).toHaveLength(256);
    await expect(discoverModelProvider(context, "workspace", draft(), undefined, request)).rejects.toThrow("Unable to query the model provider catalog.");
    const controller = new AbortController();
    controller.abort(FAKE_LITERAL);
    await expect(discoverModelProvider(context, "workspace", draft(), controller.signal, request)).rejects.toThrow("Model provider request was cancelled.");
    expect(request).toHaveBeenCalledTimes(2);
  });
});

it("composes a web redactor with metadata-only credentials from both scopes", async () => {
  const context = fixture({ [ENV]: FAKE_ENV_KEY });
  // The global layer must bind ENV to this origin before the workspace may name it.
  await saveModelProvider(context, "global", draft({ apiKeyEnv: ENV }));
  await saveModelProvider(context, "workspace", draft({ apiKey: undefined, apiKeyEnv: ENV }));
  const redact = createModelSettingsRedactor(context, (value) => value.replace("other-secret", "[other]"));
  expect(redact(`credential=${FAKE_LITERAL}`)).toBe("[redacted]");
  expect(redact(`credential=${FAKE_ENV_KEY}`)).toBe("[redacted]");
  expect(redact("string with other-secret")).toBe("string with [other]");
});

it("registers and redacts provider-only literal, ENV, and sensitive header values from both scopes", () => {
  const workspaceLiteral = "synthetic-workspace-literal!241";
  const workspaceEnvValue = "synthetic-workspace-env!551";
  const workspaceEnvName = "AGY_PROVIDER_WORKSPACE_TEST_KEY";
  const authToken = "synthetic-auth-header!634";
  const customToken = "synthetic-private-header!975";
  const customSecret = "synthetic-custom-header!887";
  const benignHeader = "synthetic-client-version!482";
  const unrelated = vi.fn(() => "synthetic-unreferenced!773");
  const context = fixture(Object.defineProperty({ [ENV]: FAKE_ENV_KEY, [workspaceEnvName]: workspaceEnvValue },
    "AGY_PROVIDER_UNREFERENCED_TEST_KEY", { get: unrelated, enumerable: true }));
  writeFixture(globalFile(context), { models: {}, providers: { global: {
    apiKey: FAKE_LITERAL, apiKeyEnv: ENV,
    headers: { Authorization: `Bearer\t${authToken}`, "X-Client-Version": benignHeader },
    customHeaders: { "X-Auth-Token": customToken },
  } } });
  writeFixture(workspaceFile(context), { models: {}, providers: { local: {
    api_key: workspaceLiteral, api_key_env: workspaceEnvName,
    custom_headers: { "X-Provider-Secret": customSecret },
  } } });
  const registry = loadModelRegistry(context.workspaceRoot, { globalConfigPath: globalFile(context), env: context.env });
  expect(registry.listModels()).toEqual([]);
  for (const value of [FAKE_LITERAL, FAKE_ENV_KEY, workspaceLiteral, workspaceEnvValue, authToken, customToken, customSecret]) {
    expect(registry.redact(`err ${value}`)).toBe("err [redacted]");
    expect(registry.containsConfiguredCredential(`err ${value}`)).toBe(true);
  }
  expect(registry.redact(`err ${benignHeader}`)).toBe(`err ${benignHeader}`);
  expect(registry.containsConfiguredCredential(benignHeader)).toBe(false);
  expect(unrelated).not.toHaveBeenCalled();
});

describe("official DeepSeek credential reuse", () => {
  it("resolves workspace over global, fails closed on undefined/invalid overrides, and never relies on an unrelated environment key", async () => {
    const context = fixture({ [ENV]: FAKE_ENV_KEY, DEEPSEEK_API_KEY: "synthetic-unrelated-key" });
    const deepseek = draft({ id: "deepseek", baseUrl: "https://api.deepseek.com/v1" });
    expect(resolveModelProviderCredential(context, "deepseek")).toBeUndefined();
    await saveModelProvider(context, "global", deepseek);
    expect(resolveModelProviderCredential(context, "deepseek")).toBe(FAKE_LITERAL);
    // A workspace ENV reference is rejected until the same origin binds that ENV globally.
    await expect(saveModelProvider(context, "workspace", { ...deepseek, apiKey: undefined, apiKeyEnv: ENV }))
      .rejects.toThrow(/does not bind/u);
    await saveModelProvider(context, "global", { ...deepseek, apiKeyEnv: ENV });
    await saveModelProvider(context, "workspace", { ...deepseek, apiKey: undefined, apiKeyEnv: ENV });
    expect(resolveModelProviderCredential(context, "deepseek")).toBe(FAKE_ENV_KEY);
    delete context.env![ENV];
    expect(resolveModelProviderCredential(context, "deepseek")).toBeUndefined();
    await saveModelProvider(context, "workspace", { ...deepseek, baseUrl: "https://api.deepseek.com.example.test", apiKeyEnv: undefined });
    expect(resolveModelProviderCredential(context, "deepseek")).toBeUndefined();
    await deleteModelProvider(context, "workspace", "deepseek");
    expect(resolveModelProviderCredential(context, "deepseek")).toBe(FAKE_LITERAL);
    writeFileSync(workspaceFile(context), "{ invalid config", "utf8");
    expect(resolveModelProviderCredential(context, "deepseek")).toBeUndefined();
  });
});
