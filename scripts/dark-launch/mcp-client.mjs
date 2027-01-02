/** MCP discovery and JSON-RPC client shared by the hosted dark-launch and OAuth onboarding proofs. */

const REQUEST_TIMEOUT_MS = 60_000;

/** Follows the unauthenticated challenge to metadata, and requires the exact resource and issuer. */
export async function discoverMcp(config) {
  const resource = `${config.mcpBaseUrl}/mcp`;
  const protectedResourceUrl = `${config.mcpBaseUrl}/.well-known/oauth-protected-resource/mcp`;
  const challenge = await postMcp(config, undefined, {
    jsonrpc: "2.0",
    id: "discover",
    method: "initialize",
    params: {},
  });
  await challenge.body?.cancel();
  if (challenge.status !== 401) {
    throw new Error(`MCP unauthenticated discovery expected HTTP 401, got ${challenge.status}`);
  }
  const authenticate = challenge.headers.get("www-authenticate") ?? "";
  if (!authenticate.includes(`resource_metadata="${protectedResourceUrl}"`)) {
    throw new Error("MCP challenge omitted its exact protected-resource metadata URL");
  }

  const response = await fetch(protectedResourceUrl, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`MCP protected-resource metadata failed with HTTP ${response.status}`);
  }
  const metadata = await response.json();
  if (metadata.resource !== resource) {
    throw new Error(`MCP protected resource mismatch: expected ${resource}`);
  }
  const issuers = metadata.authorization_servers;
  if (
    !Array.isArray(issuers) ||
    issuers.length !== 1 ||
    issuers[0] !== config.mcpAuthorizationServer
  ) {
    throw new Error(
      `MCP metadata must advertise only the configured authorization server ${config.mcpAuthorizationServer}`,
    );
  }
  return {
    challengeStatus: challenge.status,
    protectedResourceUrl,
    resource,
    authorizationServer: config.mcpAuthorizationServer,
  };
}

/** One raw request, for proofs that need the transport status rather than a result. */
export function postMcp(config, token, body) {
  return fetch(`${config.mcpBaseUrl}/mcp`, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

export function createMcpClient(config, token) {
  let requestNumber = 0;

  async function request(method, params) {
    requestNumber += 1;
    const response = await postMcp(config, token, {
      jsonrpc: "2.0",
      id: `dark-launch-${requestNumber}`,
      method,
      params,
    });
    if (!response.ok) throw new Error(`MCP ${method} failed with HTTP ${response.status}`);
    const envelope = await response.json();
    if (envelope.error) {
      throw new Error(`MCP ${method} JSON-RPC error: ${JSON.stringify(envelope.error)}`);
    }
    return envelope.result;
  }

  async function callToolResult(name, args) {
    const result = await request("tools/call", { name, arguments: args });
    return {
      ok: result?.isError !== true,
      status: result?.isError === true ? 400 : 200,
      body: result?.structuredContent,
    };
  }

  return {
    async callTool(name, args) {
      const result = await callToolResult(name, args);
      if (!result.ok) {
        throw new Error(`MCP ${name} returned ${JSON.stringify(result.body)}`);
      }
      return result.body;
    },
    callToolResult,
    async listTools() {
      const result = await request("tools/list");
      return result?.structuredContent?.tools ?? result?.tools ?? [];
    },
  };
}
