import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ProviderCatalogModel } from "../provider-presets.js";
import { agyAdapter } from "./adapters/agy.js";
import { claudeAdapter } from "./adapters/claude.js";
import { codexAdapter } from "./adapters/codex.js";
import { dshAdapter } from "./adapters/dsh.js";
import { geminiAdapter } from "./adapters/gemini.js";
import { opencodeAdapter } from "./adapters/opencode.js";
import type { CliMember } from "./prompt.js";
import { CLI_PROTOCOLS, isCliProtocol, type CliProtocol } from "./protocol-metadata.js";

export { CLI_DEFAULT_BASE_URLS, CLI_PROTOCOLS, isCliProtocol, type CliProtocol } from "./protocol-metadata.js";

export interface CliAdapterDescriptor<P extends string = CliProtocol> {
  readonly protocol: P;
  readonly name: string;
  readonly displayName: string;
  readonly defaultBaseUrl: string;
  readonly binaryEnvVars: readonly string[];
  readonly defaultBinNames: readonly string[];
  readonly extraChildEnvKeys: readonly string[];
  readonly extraChildEnvPrefixes?: readonly string[];
  readonly sensitiveChildEnvKeys?: readonly string[];
  readonly credentialMode: "loopback_no_key";
  readonly supportsEffort: boolean;
  readonly supportsModelOverride: boolean;
  readonly supportsDynamicDiscovery: boolean;
  readonly requiresRunCommandForWrite: boolean;
  readonly readOnlyPolicy: "unless_shell_enabled" | "configured";
  fallbackModels(): ProviderCatalogModel[];
  discoverModels?(env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<ProviderCatalogModel[]>;
  probe(env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<void>;
  createStreamFn(model: Model<Api>, member: CliMember): StreamFn;
  assertModelId(value: unknown): void;
  assertTarget(hostname: string, credentials: { apiKey?: unknown; apiKeyEnv?: unknown }): void;
}

const adapters: Readonly<Record<CliProtocol, CliAdapterDescriptor>> = {
  [codexAdapter.protocol]: Object.freeze(codexAdapter),
  [agyAdapter.protocol]: Object.freeze(agyAdapter),
  [geminiAdapter.protocol]: Object.freeze(geminiAdapter),
  [claudeAdapter.protocol]: Object.freeze(claudeAdapter),
  [opencodeAdapter.protocol]: Object.freeze(opencodeAdapter),
  [dshAdapter.protocol]: Object.freeze(dshAdapter),
};

export function getCliAdapter(protocol: CliProtocol): CliAdapterDescriptor;
export function getCliAdapter(protocol: unknown): CliAdapterDescriptor | undefined;
export function getCliAdapter(protocol: unknown): CliAdapterDescriptor | undefined {
  return isCliProtocol(protocol) ? adapters[protocol] : undefined;
}

export function listCliAdapters(): CliAdapterDescriptor[] {
  return CLI_PROTOCOLS.map(protocol => getCliAdapter(protocol));
}

export function assertCliTarget(protocol: unknown, hostname: string, credentials: { apiKey?: unknown; apiKeyEnv?: unknown }): void {
  getCliAdapter(protocol)?.assertTarget(hostname, credentials);
}

export function assertCliModelId(protocol: unknown, value: unknown): void {
  getCliAdapter(protocol)?.assertModelId(value);
}
