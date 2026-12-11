import { describe, expect, it, vi } from "vitest";
import { makeHttpMcpAccessTokenVerifier } from "./mcp-access-token";
import { mcpFaultReporter } from "./mcp-fault";
import { handleMcpServerRequest } from "./mcp-handler";
import { memorySessionStore } from "./mcp-oauth-prm-harness";
import type { McpSessionStore } from "./mcp-session-context";
import { routeTransportRequest } from "./mcp-transport";

const service = "splitch-mcp-server";
const owner = "user_owner";

describe("MCP transport authenticator requirement", () => {
  it.each(["GET", "POST", "DELETE"] as const)(
    "fails closed on protected %s when authenticateBearer is missing",
    async (method) => {
      await expect(
        routeTransportRequest({
          request: new Request("https://mcp.test/mcp", {
            method,
            headers: { authorization: "Bearer local-test-token" },
          }),
          service,
          platformTarget: "local",
          sessionStore: memorySessionStore(),
        }),
      ).rejects.toThrow("mcp-server: authenticateBearer is required");
    },
  );
});

describe("MCP session DELETE", () => {
  it("returns 204 then the same opaque 404 on a repeated DELETE", async () => {
    const sessionStore = memorySessionStore();
    const sessionId = await sessionStore.create(owner);

    const first = await deleteSession(sessionStore, sessionId, owner);
    expect(first.status).toBe(204);
    expect(await first.text()).toBe("");

    const second = await deleteSession(sessionStore, sessionId, owner);
    await expectOpaqueDeadSession(second);
  });

  it("returns 404, not 500, when the session expires between get and end", async () => {
    const sessionStore = expireBetweenGetAndEndStore();
    const sessionId = await sessionStore.create(owner);
    expect(await sessionStore.get(sessionId, owner)).toBeUndefined();

    const response = await deleteSession(sessionStore, sessionId, owner);
    await expectOpaqueDeadSession(response);
  });
});

describe("MCP upstream JWKS transport fault handling", () => {
  it.each(["GET", "POST", "DELETE"] as const)(
    "returns 503 with CORS and Retry-After on %s when JWKS verification times out",
    async (method) => {
      const sessionStore = memorySessionStore();
      const sessionId = await sessionStore.create(owner);
      const endSpy = vi.spyOn(sessionStore, "end");
      const getSpy = vi.spyOn(sessionStore, "get");
      const controlPlaneFetch = vi.fn();
      const timeoutError = Object.assign(new Error("request timed out for secret-upstream-url"), {
        name: "JWKSTimeout",
        code: "ERR_JWKS_TIMEOUT",
      });
      const onError = vi.fn();
      const reportFault = mcpFaultReporter({ onError }, "trace_jwks_timeout_123");
      const verifier = makeHttpMcpAccessTokenVerifier({
        issuer: "https://splitch.authkit.test",
        profile: "authkit",
        fetchJwks: async () => {
          throw timeoutError;
        },
      });
      const bearerSecret = `${b64u({ alg: "RS256", typ: "JWT", kid: "k1" })}.${b64u({ sub: owner })}.sig_secret_value`;

      const response = await handleMcpServerRequest({
        request: new Request("https://mcp.test/mcp", {
          method,
          headers: {
            authorization: `Bearer ${bearerSecret}`,
            "mcp-session-id": sessionId,
            ...(method === "POST" ? { "content-type": "application/json" } : {}),
          },
          ...(method === "POST"
            ? { body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }
            : {}),
        }),
        service,
        platformTarget: "local",
        sessionStore,
        tokenVerifier: verifier,
        revocations: { isRevoked: async () => false },
        controlPlaneFetch,
        reportFault,
      });

      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("5");
      expect(response.headers.get("access-control-expose-headers")).toBe("retry-after");
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
      expect(response.headers.get("www-authenticate")).toBeNull();
      const text = await response.text();
      expect(text).toContain("trace_jwks_timeout_123");
      expect(text).not.toContain("secret-upstream-url");
      expect(text).not.toContain("sig_secret_value");
      expect(onError).toHaveBeenCalledExactlyOnceWith({
        requestId: "trace_jwks_timeout_123",
        code: "SERVICE_UNAVAILABLE",
        status: 503,
        cause: timeoutError,
      });
      expect(endSpy).not.toHaveBeenCalled();
      expect(getSpy).not.toHaveBeenCalled();
      expect(controlPlaneFetch).not.toHaveBeenCalled();
    },
  );

  it("still returns 401 without reporting a fault when the token itself is invalid", async () => {
    const onError = vi.fn();
    const reportFault = mcpFaultReporter({ onError }, "trace_invalid_token");
    const verifier = makeHttpMcpAccessTokenVerifier({
      issuer: "https://splitch.authkit.test",
      profile: "authkit",
      fetchJwks: async () => ({ keys: [] }),
    });

    const response = await handleMcpServerRequest({
      request: new Request("https://mcp.test/mcp", {
        method: "DELETE",
        headers: {
          authorization: "Bearer not-a-jwt",
          "mcp-session-id": "sess_1",
        },
      }),
      service,
      platformTarget: "local",
      sessionStore: memorySessionStore(),
      tokenVerifier: verifier,
      revocations: { isRevoked: async () => false },
      reportFault,
    });

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain('Bearer realm="splitch"');
    expect(onError).not.toHaveBeenCalled();
  });
});

describe("MCP remote JOSE credential rejections", () => {
  it("returns 401 without reporting an outage for an unsupported critical JWT header through the remote JOSE verifier", async () => {
    const onError = vi.fn();
    const reportFault = mcpFaultReporter({ onError }, "trace_unsupported_crit");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const verifier = makeHttpMcpAccessTokenVerifier({
        issuer: "https://splitch.authkit.test",
        jwksUrl: `https://splitch.authkit.test/oauth2/jwks?case=${crypto.randomUUID()}`,
        profile: "authkit",
      });
      const unsupportedCrit = `${b64u({ alg: "RS256", typ: "JWT", crit: ["x-unsupported"], "x-unsupported": 1 })}.${b64u({ sub: owner })}.sig`;

      const response = await handleMcpServerRequest({
        request: new Request("https://mcp.test/mcp", {
          method: "DELETE",
          headers: {
            authorization: `Bearer ${unsupportedCrit}`,
            "mcp-session-id": "sess_1",
          },
        }),
        service,
        platformTarget: "local",
        sessionStore: memorySessionStore(),
        tokenVerifier: verifier,
        revocations: { isRevoked: async () => false },
        reportFault,
      });

      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toContain('Bearer realm="splitch"');
      expect(onError).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("returns 401 without reporting an outage when a token omits kid during multi-key rotation", async () => {
    const onError = vi.fn();
    const reportFault = mcpFaultReporter({ onError }, "trace_missing_kid");
    const [first, second] = await Promise.all([generateRsaJwk("rot-1"), generateRsaJwk("rot-2")]);
    const fetchSpy = vi.fn(async () =>
      Response.json({ keys: [first.publicJwk, second.publicJwk] }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const verifier = makeHttpMcpAccessTokenVerifier({
        issuer: "https://splitch.authkit.test",
        jwksUrl: `https://splitch.authkit.test/oauth2/jwks?case=${crypto.randomUUID()}`,
        profile: "authkit",
      });
      const signingInput = `${b64u({ alg: "RS256", typ: "JWT" })}.${b64u({ sub: owner })}`;
      const signature = await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        first.privateKey,
        new TextEncoder().encode(signingInput),
      );
      const tokenWithoutKid = `${signingInput}.${Buffer.from(signature).toString("base64url")}`;

      const response = await handleMcpServerRequest({
        request: new Request("https://mcp.test/mcp", {
          method: "DELETE",
          headers: {
            authorization: `Bearer ${tokenWithoutKid}`,
            "mcp-session-id": "sess_1",
          },
        }),
        service,
        platformTarget: "local",
        sessionStore: memorySessionStore(),
        tokenVerifier: verifier,
        revocations: { isRevoked: async () => false },
        reportFault,
      });

      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toContain('Bearer realm="splitch"');
      expect(onError).not.toHaveBeenCalled();
      expect(fetchSpy).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

async function generateRsaJwk(kid: string) {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return { privateKey: pair.privateKey, publicJwk: { ...publicJwk, kid } };
}

function b64u(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

async function deleteSession(
  sessionStore: McpSessionStore,
  sessionId: string,
  subject: string,
): Promise<Response> {
  const response = await routeTransportRequest({
    request: new Request("https://mcp.test/mcp", {
      method: "DELETE",
      headers: {
        authorization: "Bearer local-test-token",
        "mcp-session-id": sessionId,
      },
    }),
    service,
    platformTarget: "local",
    sessionStore,
    authenticateBearer: async () => subject,
  });
  if (!response) throw new Error("expected a DELETE transport response");
  return response;
}

async function expectOpaqueDeadSession(response: Response): Promise<void> {
  expect(response.status).toBe(404);
  expect(response.headers.get("content-type")).toBe("text/plain;charset=UTF-8");
  expect(await response.text()).toBe("MCP session not found");
}

/**
 * A live session whose get still succeeds, then end observes expiry. This is
 * the DELETE race: validation and termination used to be two hops, and a
 * generic Error from the second hop escaped as a 500.
 */
function expireBetweenGetAndEndStore(): McpSessionStore {
  const inner = memorySessionStore();
  return {
    create: (subject, transport) => inner.create(subject, transport),
    get: (id, subject) => inner.get(id, subject),
    getTransport: (id, subject) => inner.getTransport(id, subject),
    set: (id, context, subject) => inner.set(id, context, subject),
    async end(id, subject) {
      await inner.get(id, subject);
      await inner.end(id, subject);
      return inner.end(id, subject);
    },
  };
}
