import { CLI_PROTOCOLS } from "./cli/protocol-metadata.js";

/** Runtime provider keys used by both model configuration and policy inheritance. */
export const EXTERNAL_PROTOCOLS = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
  ...CLI_PROTOCOLS,
] as const;

export type ExternalProtocol = (typeof EXTERNAL_PROTOCOLS)[number];

export const PROVIDER_PROTOCOLS = ["openai-completions", "openai-responses", "anthropic", "google", ...CLI_PROTOCOLS] as const;
export type ProviderProtocol = (typeof PROVIDER_PROTOCOLS)[number];
