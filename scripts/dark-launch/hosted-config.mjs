import { mcpAuthorizationServer } from "../lib/shared-preview-mcp-issuer.mjs";
import { SMOKE_IDS } from "../seed-shared-preview-smoke-sql.mjs";

export function readConfig() {
  const authBaseUrl = originUrl("SPLITCH_SMOKE_AUTH_BASE_URL", "https://auth.preview.splitch.dev");
  const controlPlaneBaseUrl = originUrl(
    "SPLITCH_SMOKE_CONTROL_PLANE_BASE_URL",
    "https://api.preview.splitch.dev",
  );
  const evaluationBaseUrl = originUrl(
    "SPLITCH_SMOKE_EVALUATION_BASE_URL",
    "https://edge.preview.splitch.dev",
  );
  const smokeClientSecret = process.env.SPLITCH_SMOKE_CLIENT_SECRET;
  if (!smokeClientSecret) {
    throw new Error("SPLITCH_SMOKE_CLIENT_SECRET is required for shared-preview dark-launch smoke");
  }
  return {
    authBaseUrl,
    controlPlaneBaseUrl,
    evaluationBaseUrl,
    mcpBaseUrl: originUrl("SPLITCH_SMOKE_MCP_BASE_URL", "https://mcp.preview.splitch.dev"),
    mcpAuthorizationServer: mcpAuthorizationServer("shared-preview"),
    smokeClientId: process.env.SPLITCH_SMOKE_CLIENT_ID ?? "splitch-shared-preview-smoke",
    smokeClientSecret,
    smokeOrgId: process.env.SPLITCH_SMOKE_ORG_ID ?? "org_shared_preview_smoke",
    // The smoke identity cannot discover Organizations outside its membership.
    // This hosted negative therefore proves the PAT grant and membership refusal;
    // the seeded SQL proves existence and the local journey proves the DB-backed
    // membership guard against a directly observed foreign Organization.
    foreignOrgId: SMOKE_IDS.isolationOrg,
    runId: (process.env.SPLITCH_SMOKE_RUN_ID ?? process.env.GITHUB_RUN_ID ?? String(Date.now()))
      .toLowerCase()
      .replaceAll(/[^a-z0-9-]/g, "-")
      .slice(0, 24),
    healthRoutes: [
      route("Auth API", "splitch-auth-api", "https://auth.preview.splitch.dev/health"),
      route(
        "Control Plane API",
        "splitch-control-plane-api",
        "https://api.preview.splitch.dev/health",
      ),
      route("Evaluation API", "splitch-evaluation-api", "https://edge.preview.splitch.dev/health"),
      route(
        "Event Ingest API",
        "splitch-event-ingest-api",
        "https://ingest.preview.splitch.dev/health",
      ),
      route("MCP", "splitch-mcp-server", "https://mcp.preview.splitch.dev/health"),
    ],
  };
}

function route(surface, service, fallback) {
  return { surface, service, url: fallback };
}

function originUrl(name, fallback) {
  return new URL(process.env[name] ?? fallback).origin;
}
