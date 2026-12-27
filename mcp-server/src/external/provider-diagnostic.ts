import { TeamError } from "../types.js";

const MESSAGES = {
  cli_unavailable: "Local CLI could not start. Install it or set its AGENT_TEAM_*_BIN environment variable to its executable.",
  timeout: "Provider request timed out or was cancelled.",
  blocked: "Provider endpoint resolved to a blocked private or reserved network address.",
  dns: "Could not resolve the provider endpoint hostname.",
  proxy: "Failed to connect via configured HTTP(S) proxy.",
  tls: "TLS certificate verification failed for the provider endpoint.",
  credentials: "Provider rejected the credentials (HTTP 401/403).",
  http: "Provider returned an unexpected HTTP status. Check the base URL and protocol.",
  json: "Provider returned an invalid or oversized JSON response.",
  network: "Could not reach the provider endpoint. Check the network and proxy settings.",
  request: "Provider request failed. Check the endpoint and request settings.",
} as const;

export type ProviderRequestCategory = keyof typeof MESSAGES;

/** Only fixed text and a validated numeric HTTP status cross the settings boundary. */
export class ConfiguredJsonError extends TeamError {
  readonly httpStatus?: number;

  constructor(readonly category: ProviderRequestCategory, status?: number) {
    const httpStatus = category === "http" && status !== undefined &&
      Number.isInteger(status) && status >= 300 && status <= 599 ? status : undefined;
    super("TEAM_PROVIDER_REQUEST_FAILED", httpStatus === undefined ? MESSAGES[category]
      : `Provider returned HTTP ${httpStatus}. Check the base URL and protocol.`,
      httpStatus === undefined ? { category } : { category, http_status: httpStatus });
    this.httpStatus = httpStatus;
  }
}
