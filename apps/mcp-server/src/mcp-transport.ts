import { isLocalPlatformTarget, requirePlatformTarget } from "@splitch/contracts";
import type { JsonRpcResponse } from "./json-rpc";
import type { McpSessionStore } from "./mcp-session-context";
import { McpSessionNotFoundError } from "./mcp-session-store";

const protectedResourcePath = "/.well-known/oauth-protected-resource";

/**
 * Resolves a bearer to its subject. `null` is an ordinary failed credential; a
 * `refused` description is surfaced to the client so an agent holding a
 * Personal Access Token learns WHY (revoked, expired, unknown) and what to do;
 * `unavailable` carries a fault reference when upstream token verification
 * (such as remote JWKS retrieval) timed out or failed transiently.
 */
export type BearerAuthenticator = (
  authorization: string,
  audience: string,
) => Promise<string | null | { refused: string } | { unavailable: string }>;
const defaultAuthBaseUrl = "http://localhost:8791";

export async function routeTransportRequest(options: {
  request: Request;
  service: string;
  deployedCommitSha?: string;
  platformTarget?: string;
  authBaseUrl?: string;
  oauthAuthorizationServer?: string;
  sessionStore?: McpSessionStore;
  authenticateBearer?: BearerAuthenticator;
}): Promise<Response | undefined> {
  const url = new URL(options.request.url);
  if (options.request.method === "GET" && isProtectedResourcePath(url.pathname)) {
    return protectedResourceResponse(
      url,
      options.platformTarget,
      options.oauthAuthorizationServer ?? options.authBaseUrl,
    );
  }
  if (options.request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  const authentication = await authenticateRequest(options, url);
  if (!authentication.ok) return authentication.response;
  if (options.request.method === "DELETE" && isMcpPath(url)) {
    return endSession(options.request, options.sessionStore, authentication.subject);
  }
  if (options.request.method !== "POST" || !isMcpPath(url)) {
    return new Response("not found", { status: 404 });
  }
  return validateSession(options.request, options.sessionStore, authentication.subject);
}

async function authenticateRequest(
  options: {
    request: Request;
    authenticateBearer?: BearerAuthenticator;
  },
  url: URL,
): Promise<{ ok: true; subject?: string } | { ok: false; response: Response }> {
  if (!requiresBearer(options.request, url)) return { ok: true };
  if (!options.authenticateBearer) {
    throw new Error("mcp-server: authenticateBearer is required");
  }
  const authorization = bearerAuthorization(options.request);
  if (!authorization) return { ok: false, response: unauthorizedResponse(url) };
  const subject = await options.authenticateBearer(authorization, protectedResource(url));
  if (subject !== null && typeof subject === "object") {
    if ("unavailable" in subject) {
      return { ok: false, response: serviceUnavailableResponse(subject.unavailable) };
    }
    return { ok: false, response: unauthorizedResponse(url, subject.refused) };
  }
  if (!subject) return { ok: false, response: unauthorizedResponse(url) };
  return { ok: true, subject };
}

function requiresBearer(request: Request, url: URL): boolean {
  return (
    isMcpPath(url) &&
    (request.method === "GET" || request.method === "POST" || request.method === "DELETE")
  );
}

function isProtectedResourcePath(pathname: string): boolean {
  const resourcePath = pathname.slice(protectedResourcePath.length);
  return (
    pathname.startsWith(protectedResourcePath) && (resourcePath === "" || resourcePath === "/mcp")
  );
}

function protectedResourceResponse(
  resourceUrl: URL,
  platformTarget: string | undefined,
  configuredAuthBaseUrl: string | undefined,
): Response {
  const authorizationServer = authBaseUrl(configuredAuthBaseUrl, platformTarget);
  const resourcePath = resourceUrl.pathname.slice(protectedResourcePath.length);
  return Response.json(
    {
      resource: `${resourceUrl.origin}${resourcePath}`,
      authorization_servers: [authorizationServer],
      bearer_methods_supported: ["header"],
    },
    { headers: corsHeaders() },
  );
}

function authBaseUrl(configured: string | undefined, platformTarget: string | undefined): string {
  const target = requirePlatformTarget(platformTarget);
  if (configured) return new URL(configured).origin;
  if (isLocalPlatformTarget(target)) return defaultAuthBaseUrl;
  throw new Error(`mcp-server: AUTH_API_ORIGIN is required for ${target}`);
}

function bearerAuthorization(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header?.startsWith("Bearer ")) return null;
  return header.slice("Bearer ".length).trim().length > 0 ? header : null;
}

function unauthorizedResponse(url: URL, refused?: string): Response {
  const headers = corsHeaders();
  const resourcePath = url.pathname === "/" ? "" : url.pathname;
  const challenge = `Bearer realm="splitch", resource_metadata="${url.origin}${protectedResourcePath}${resourcePath}"`;
  headers.set(
    "www-authenticate",
    refused
      ? `${challenge}, error="invalid_token", error_description="${refused.replace(/["\\]/g, "")}"`
      : challenge,
  );
  return new Response(refused ? `Unauthorized: ${refused}` : "Unauthorized", {
    status: 401,
    headers,
  });
}

function serviceUnavailableResponse(reference: string): Response {
  const headers = corsHeaders();
  headers.set("access-control-expose-headers", "retry-after");
  headers.set("retry-after", "5");
  return new Response(
    `Service Unavailable: authentication verification is temporarily unavailable (reference ${reference}). Retry shortly.`,
    { status: 503, headers },
  );
}

function protectedResource(url: URL): string {
  return url.pathname === "/" ? url.origin : `${url.origin}${url.pathname}`;
}

export function jsonResponse(body: JsonRpcResponse, status = 200, sessionId?: string): Response {
  const headers = corsHeaders();
  if (sessionId) headers.set("mcp-session-id", sessionId);
  return Response.json(body, { status, headers });
}

async function endSession(
  request: Request,
  sessionStore: McpSessionStore | undefined,
  subject: string | undefined,
): Promise<Response> {
  const sessionId = request.headers.get("mcp-session-id");
  if (!sessionId) return new Response("MCP session ID is required", { status: 400 });
  if (!sessionStore) throw new Error("mcp-server: MCP session store is not configured");
  if (!subject) {
    throw new Error("mcp-server: MCP session operations require an authenticated subject");
  }
  // One subject-bound end: a prior get-then-end left a window where expiry or a
  // concurrent DELETE turned the second hop into a generic Error and a 500.
  try {
    await sessionStore.end(sessionId, subject);
  } catch (error) {
    if (error instanceof McpSessionNotFoundError) return deadSessionResponse();
    throw error;
  }
  return new Response(null, { status: 204, headers: corsHeaders() });
}

async function validateSession(
  request: Request,
  sessionStore: McpSessionStore | undefined,
  subject: string | undefined,
): Promise<Response | undefined> {
  const sessionId = request.headers.get("mcp-session-id");
  if (!sessionId) return undefined;
  if (!sessionStore) throw new Error("mcp-server: MCP session store is not configured");
  if (!subject) {
    throw new Error("mcp-server: MCP session operations require an authenticated subject");
  }
  try {
    await sessionStore.get(sessionId, subject);
    return undefined;
  } catch (error) {
    if (error instanceof McpSessionNotFoundError) return deadSessionResponse();
    throw error;
  }
}

function deadSessionResponse(): Response {
  return new Response("MCP session not found", { status: 404, headers: corsHeaders() });
}

function isMcpPath(url: URL): boolean {
  return url.pathname === "/" || url.pathname === "/mcp";
}

export function corsHeaders(): Headers {
  return new Headers({
    "access-control-allow-headers": "authorization, content-type, mcp-session-id",
    "access-control-allow-methods": "DELETE, GET, POST, OPTIONS",
    "access-control-allow-origin": "*",
  });
}
