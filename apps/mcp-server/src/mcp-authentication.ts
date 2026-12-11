import { noopPerformanceSpanRecorder } from "@splitch/observability/performance-spans";
import type { McpAccessTokenActor, McpAccessTokenVerifier } from "./mcp-access-token";
import type { McpServerRequestOptions } from "./mcp-handler";
import {
  looksLikePersonalAccessToken,
  verifyPersonalAccessToken,
} from "./mcp-personal-access-token";

export async function authenticateMcpBearer(
  options: McpServerRequestOptions,
  verifier: McpAccessTokenVerifier,
  authorization: string,
  audience: string,
): Promise<McpAccessTokenActor | null | { refused: string } | { unavailable: unknown }> {
  const spans = options.performanceSpans ?? noopPerformanceSpanRecorder;
  return spans.record({ name: "mcp.auth.bearer.verify", op: "auth" }, async () => {
    const nowMs = options.now?.() ?? Date.now();
    if (looksLikePersonalAccessToken(authorization)) {
      return verifyPatBearer(spans, options, authorization, nowMs);
    }
    // Covers JWKS/auth-api fetches without changing the verifier or its cache.
    // Upstream JWKS transport faults (e.g. JWKSTimeout) fail closed as 503 rather
    // than crashing unhandled or masquerading as a 401 invalid credential.
    const verified = await verifyOAuthBearer(spans, verifier, authorization, audience, nowMs);
    if (!verified || "unavailable" in verified) return verified;
    const revoked = await spans.record({ name: "mcp.auth.revocation", op: "auth" }, async () => {
      if (!options.revocations) {
        throw new Error("mcp-server: SESSION_STORE revocation binding is required");
      }
      return options.revocations.isRevoked(verified.subject, verified.issuedAt);
    });
    return revoked ? null : verified;
  });
}

async function verifyPatBearer(
  spans: NonNullable<McpServerRequestOptions["performanceSpans"]>,
  options: McpServerRequestOptions,
  authorization: string,
  nowMs: number,
): Promise<McpAccessTokenActor | { refused: string }> {
  // PAT revocation belongs to the PAT itself, not the CLI session marker.
  const verified = await spans.record({ name: "mcp.auth.pat.verify", op: "auth" }, async () => {
    if (!options.personalAccessTokens) {
      throw new Error("mcp-server: SESSION_STORE personal access token binding is required");
    }
    return verifyPersonalAccessToken(options.personalAccessTokens, authorization, nowMs);
  });
  return verified.ok ? verified.actor : { refused: verified.description };
}

async function verifyOAuthBearer(
  spans: NonNullable<McpServerRequestOptions["performanceSpans"]>,
  verifier: McpAccessTokenVerifier,
  authorization: string,
  audience: string,
  nowMs: number,
): Promise<McpAccessTokenActor | null | { unavailable: unknown }> {
  try {
    return await spans.record({ name: "mcp.auth.oauth.verify", op: "auth" }, () =>
      verifier.verify(authorization, audience, Math.floor(nowMs / 1000)),
    );
  } catch (cause) {
    return { unavailable: cause };
  }
}
