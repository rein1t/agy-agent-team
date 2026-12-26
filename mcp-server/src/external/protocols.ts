/** Runtime provider keys used by both model configuration and policy inheritance. */
export const EXTERNAL_PROTOCOLS = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
  "codex-cli",
] as const;

export type ExternalProtocol = (typeof EXTERNAL_PROTOCOLS)[number];
