import { t } from "./i18n/index.js";
// Keep untrusted MCP error data out of the exception and UI feedback.
class ConnectionDiagnosticError extends Error {
  constructor(readonly readFeedback: () => string | undefined) { super("Provider connection probe failed."); }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function diagnosticText(details: Record<string, unknown> | undefined): string | undefined {
  switch (details?.category) {
    case "cli_unavailable": return t("connection.diagnostic.diagnosticText.cliUnavailable");
    case "timeout": return t("connection.diagnostic.diagnosticText.timeout");
    case "blocked": return t("connection.diagnostic.diagnosticText.blocked");
    case "dns": return t("connection.diagnostic.diagnosticText.dns");
    case "proxy": return t("connection.diagnostic.diagnosticText.proxy");
    case "tls": return t("connection.diagnostic.diagnosticText.tls");
    case "credentials": return t("connection.diagnostic.diagnosticText.credentials");
    case "http": {
      const status = details.http_status;
      const response = typeof status === "number" && Number.isInteger(status) && status >= 300 && status <= 599
        ? ` HTTP ${status}` : t("connection.diagnostic.diagnosticText.response");
      return t("connection.diagnostic.diagnosticText.http", { response });
    }
    case "json": return t("connection.diagnostic.diagnosticText.json");
    case "network": return t("connection.diagnostic.diagnosticText.network");
    case "request": return t("connection.diagnostic.diagnosticText.request");
    default: return undefined;
  }
}

export function readConnectionDiagnosticError(payload: Record<string, unknown> | null): Error | undefined {
  const error = record(payload?.error);
  if (error?.code !== "TEAM_PROVIDER_REQUEST_FAILED") return undefined;
  const details = record(error.details);
  const safeDetails = { category: details?.category, http_status: details?.http_status };
  return diagnosticText(safeDetails) === undefined ? undefined : new ConnectionDiagnosticError(() => diagnosticText(safeDetails));
}

export function connectionDiagnosticFeedback(error: unknown): string | undefined {
  return error instanceof ConnectionDiagnosticError ? error.readFeedback() : undefined;
}
