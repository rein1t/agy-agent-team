// Browser-safe CLI protocol metadata. Never load process adapters here.
import type { ProviderCatalogModel } from "../provider-presets.js";

export const CLI_PROTOCOLS = ["codex-cli", "agy-cli", "gemini-cli", "claude-cli", "opencode-cli", "dsh-cli"] as const;
export type CliProtocol = (typeof CLI_PROTOCOLS)[number];

export const CLI_DEFAULT_BASE_URLS: Readonly<Record<CliProtocol, string>> = {
  "codex-cli": "http://127.0.0.1/codex-cli",
  "agy-cli": "http://127.0.0.1/agy-cli",
  "gemini-cli": "http://127.0.0.1/gemini-cli",
  "claude-cli": "http://127.0.0.1/claude-cli",
  "opencode-cli": "http://127.0.0.1/opencode-cli",
  "dsh-cli": "http://127.0.0.1/dsh-cli",
};

export const CLI_DISPLAY_NAMES: Readonly<Record<CliProtocol, string>> = {
  "codex-cli": "Codex CLI (本地)",
  "agy-cli": "AGY CLI (本地)",
  "gemini-cli": "Gemini CLI (本地)",
  "claude-cli": "Claude Code CLI (本地)",
  "opencode-cli": "OpenCode CLI (本地)",
  "dsh-cli": "DeepSeek Harness Headless (本地)",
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
  return [{ id: "default", label: "Inherit ~/.codex/config.toml", contextWindow: 200_000, maxTokens: 32_768 }];
}

export function agyCliModels() {
  return [{ id: "default", label: "Inherit AGY CLI default", contextWindow: 200_000, maxTokens: 32_768 }];
}

export function geminiCliModels() {
  return [{ id: "default", label: "Inherit Gemini CLI default", contextWindow: 1_048_576, maxTokens: 65_536 }];
}

export function claudeCliModels() {
  return ["default", "sonnet", "opus", "haiku"].map(id => ({
    id, contextWindow: 200_000, maxTokens: 32_768,
    ...(id === "default" ? { label: "Inherit Claude Code default" } : {}),
  }));
}

export function opencodeCliModels() {
  return [{ id: "default", label: "Inherit OpenCode default", contextWindow: 200_000, maxTokens: 32_768 }];
}

export function dshCliModels() {
  return [{ id: "default", label: "Inherit DSH_HOME config", contextWindow: 128_000, maxTokens: 32_768 }];
}

const CLI_FALLBACK_MODELS: Readonly<Record<CliProtocol, () => ProviderCatalogModel[]>> = {
  "codex-cli": codexCliModels,
  "agy-cli": agyCliModels,
  "gemini-cli": geminiCliModels,
  "claude-cli": claudeCliModels,
  "opencode-cli": opencodeCliModels,
  "dsh-cli": dshCliModels,
};

export function cliFallbackModels(protocol: unknown): ProviderCatalogModel[] | undefined {
  return isCliProtocol(protocol) ? CLI_FALLBACK_MODELS[protocol]() : undefined;
}
