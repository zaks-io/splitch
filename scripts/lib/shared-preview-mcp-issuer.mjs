import { fileURLToPath } from "node:url";
import { parseWranglerConfigFile } from "./wrangler-config.mjs";

const configPath = fileURLToPath(new URL("../../apps/mcp-server/wrangler.jsonc", import.meta.url));

/** The authorization server that hosted MCP advertises for a target, from its committed config. */
export function mcpAuthorizationServer(target) {
  const issuer =
    parseWranglerConfigFile(configPath).env?.[target]?.vars?.MCP_OAUTH_AUTHORIZATION_SERVER;
  if (typeof issuer !== "string" || !issuer) {
    throw new Error(`${target} MCP_OAUTH_AUTHORIZATION_SERVER is required for smoke discovery`);
  }
  return new URL(issuer).origin;
}
