// Browser-safe CLI protocol metadata. Never load process adapters here.
import type { ProviderCatalogModel } from "../provider-presets.js";

export const CLI_PROTOCOLS = ["codex-cli"] as const;
export type CliProtocol = (typeof CLI_PROTOCOLS)[number];

export const CLI_DEFAULT_BASE_URLS: Readonly<Record<CliProtocol, string>> = {
  "codex-cli": "http://127.0.0.1/codex-cli",
};

export const CLI_DISPLAY_NAMES: Readonly<Record<CliProtocol, string>> = {
  "codex-cli": "Codex CLI (本地订阅)",
};

export const cliPresetDefinitions = /* @__PURE__ */ CLI_PROTOCOLS.map(protocol => ({
  protocol,
  displayName: CLI_DISPLAY_NAMES[protocol],
  defaultBaseUrl: CLI_DEFAULT_BASE_URLS[protocol],
}));

export function isCliProtocol(value: unknown): value is CliProtocol {
  return typeof value === "string" && (CLI_PROTOCOLS as readonly string[]).includes(value);
}

export function codexCliModels() {
  return ["default", "gpt-6.2-sol", "gpt-6.3-astra", "gpt-5.3-codex", "gpt-5.2-codex"].map(id => ({
    id, contextWindow: 200_000, maxTokens: 32_768,
    ...(id === "default" ? { label: "Inherit ~/.codex/config.toml" } : { reasoningEffort: "high" as const }),
  }));
}

const CLI_FALLBACK_MODELS: Readonly<Record<CliProtocol, () => ProviderCatalogModel[]>> = {
  "codex-cli": codexCliModels,
};

export function cliFallbackModels(protocol: unknown): ProviderCatalogModel[] | undefined {
  return isCliProtocol(protocol) ? CLI_FALLBACK_MODELS[protocol]() : undefined;
}
