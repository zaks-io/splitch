/**
 * Exact-resource OAuth onboarding proof for hosted MCP (SPL-737).
 *
 * A client that knows only the MCP URL discovers AuthKit, completes authorization code with S256
 * PKCE, and calls MCP with the token it was issued. Only that exchange can produce `passed`: no
 * parameter accepts a token, so a Personal Access Token can never stand in for it.
 */
import { createHash, randomBytes } from "node:crypto";
import { createMcpClient, discoverMcp, postMcp } from "./mcp-client.mjs";

const KIND = "oauth_authorization_code";
const REQUEST_TIMEOUT_MS = 30_000;

export function oauthNotRun(reason) {
  return { kind: KIND, status: "not_run", reason, proofObligation: "pending" };
}

/** Why the hosted proof must not run, or undefined when nothing stands in the way. */
export function oauthPrerequisiteGap({ previewIssuer, productionIssuer, requested }) {
  if (previewIssuer === productionIssuer) {
    return `shared preview advertises the production sign-in service (${new URL(previewIssuer).host}), so the proof would sign in and may register a client there`;
  }
  if (!requested) return "no hosted OAuth run was requested";
  return undefined;
}

/**
 * `authorize(url)` drives the person's side. It returns `{ callbackUrl }` when the provider redirects
 * back, or `{ refusedStatus }` when the provider refuses without a redirect.
 */
export async function proveOAuthOnboarding({ config, redirectUri, clientId, authorize }) {
  const discovery = await discoverMcp(config);
  const provider = await discoverProvider(discovery.authorizationServer);
  const client = clientId
    ? { id: clientId, source: "registered" }
    : await registerClient(provider, redirectUri);
  const flow = { provider, client, redirectUri, authorize };

  const granted = await exchange(flow, discovery.resource);
  if (!granted.token) throw new Error(`OAuth onboarding was refused: ${granted.refusedBy}`);
  assertTokenBinding(granted.token, provider.issuer, discovery.resource);
  await createMcpClient(config, granted.token).callTool("organizations_list", {});

  return {
    kind: KIND,
    status: "passed",
    proofObligation: "met",
    issuer: provider.issuer,
    resource: discovery.resource,
    challengeStatus: discovery.challengeStatus,
    pkce: "S256",
    client: client.source,
    mcpCall: "organizations_list",
    alteredCredential: await requireRefusal(config, alterSignature(granted.token), "altered token"),
    wrongResource: await proveWrongResourceRefused(config, flow, discovery.resource),
  };
}

async function discoverProvider(issuer) {
  const metadata = await requestJson(
    "authorization server metadata",
    `${issuer}/.well-known/oauth-authorization-server`,
  );
  if (metadata.issuer !== issuer) {
    throw new Error(`authorization server metadata issuer mismatch: expected ${issuer}`);
  }
  if (!metadata.code_challenge_methods_supported?.includes("S256")) {
    throw new Error("authorization server does not advertise S256 PKCE");
  }
  for (const name of ["authorization_endpoint", "token_endpoint"]) {
    if (!URL.canParse(metadata[name])) {
      throw new Error(`authorization server metadata omitted ${name}`);
    }
  }
  return metadata;
}

async function registerClient(provider, redirectUri) {
  if (!provider.registration_endpoint) {
    throw new Error("no client id was given and the provider advertises no registration endpoint");
  }
  const registered = await requestJson("client registration", provider.registration_endpoint, {
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Splitch shared-preview onboarding proof",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  if (typeof registered.client_id !== "string" || !registered.client_id) {
    throw new Error("client registration response omitted client_id");
  }
  return { id: registered.client_id, source: "dynamically_registered" };
}

/** One code exchange: `{ token }`, or `{ refusedBy, rejectsRequest }` when the provider declines. */
async function exchange({ provider, client, redirectUri, authorize }, resource) {
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const url = new URL(provider.authorization_endpoint);
  for (const [name, value] of Object.entries({
    response_type: "code",
    client_id: client.id,
    redirect_uri: redirectUri,
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource,
  })) {
    url.searchParams.set(name, value);
  }

  const outcome = await authorize(url.toString());
  if (outcome.refusedStatus) {
    return {
      refusedBy: `authorization HTTP ${outcome.refusedStatus}`,
      rejectsRequest: outcome.refusedStatus === 400,
    };
  }
  const callback = readCallback(outcome.callbackUrl, { provider, redirectUri, state });
  if (callback.error) {
    return {
      refusedBy: `authorization ${callback.error}`,
      rejectsRequest: callback.error === "invalid_target",
    };
  }

  const response = await fetch(provider.token_endpoint, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: callback.code,
      redirect_uri: redirectUri,
      client_id: client.id,
      code_verifier: verifier,
      resource,
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (response.status >= 400 && response.status < 500) {
    const { error } = await response.json().catch(() => ({}));
    return {
      refusedBy: `token endpoint HTTP ${response.status}`,
      rejectsRequest: error === "invalid_target",
    };
  }
  if (!response.ok) throw new Error(`token endpoint failed with HTTP ${response.status}`);
  const body = await response.json();
  if (typeof body.access_token !== "string" || !/^bearer$/i.test(body.token_type ?? "")) {
    throw new Error("token endpoint response omitted a bearer access token");
  }
  return { token: body.access_token };
}

/** Messages name the failed check only. The callback URL itself carries the code. */
function readCallback(callbackUrl, { provider, redirectUri, state }) {
  const callback = new URL(callbackUrl);
  if (`${callback.origin}${callback.pathname}` !== redirectUri) {
    throw new Error("authorization returned to an address other than the registered callback");
  }
  if (callback.searchParams.get("state") !== state) {
    throw new Error("authorization callback state does not match this request");
  }
  const issuer = callback.searchParams.get("iss");
  if (
    issuer === null
      ? provider.authorization_response_iss_parameter_supported
      : issuer !== provider.issuer
  ) {
    throw new Error("authorization callback came from a different issuer");
  }
  const error = callback.searchParams.get("error");
  // Limited to RFC 6749 characters so provider text cannot carry anything else into a report.
  if (error) return { error: error.replace(/[^a-z_]/g, "").slice(0, 64) };
  const code = callback.searchParams.get("code");
  if (!code) throw new Error("authorization callback omitted the code");
  return { code };
}

/** MCP verifies the signature. This only pins which issuer and resource the token names. */
function assertTokenBinding(token, issuer, resource) {
  const claims = decodeClaims(token);
  if (claims.iss !== issuer) throw new Error("access token names a different issuer");
  if (claims.aud !== resource) throw new Error("access token is not bound to the MCP resource");
}

function decodeClaims(token) {
  try {
    return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
  } catch {
    throw new Error("access token is not a JWT");
  }
}

/**
 * Asks for another resource. Either the provider declines, or MCP must refuse the token.
 *
 * The same request just succeeded for the right resource, so only HTTP 400 or `invalid_target`
 * (RFC 8707) shows the resource was the reason. A rate limit or an outage proves nothing.
 */
async function proveWrongResourceRefused(config, flow, resource) {
  const attempt = await exchange(flow, `${resource}-not-this-one`);
  if (!attempt.token) {
    if (!attempt.rejectsRequest) {
      throw new Error(`the wrong-resource check was inconclusive: ${attempt.refusedBy}`);
    }
    return { refusedBy: "provider", detail: attempt.refusedBy };
  }
  if (decodeClaims(attempt.token).aud === resource) {
    throw new Error("the provider ignored the requested resource and issued an MCP token");
  }
  return requireRefusal(config, attempt.token, "wrong-resource token");
}

async function requireRefusal(config, token, label) {
  const response = await postMcp(config, token, {
    jsonrpc: "2.0",
    id: "refusal",
    method: "tools/list",
  });
  await response.body?.cancel();
  if (response.status !== 401) {
    throw new Error(`MCP expected HTTP 401 for a ${label}, got ${response.status}`);
  }
  return { refusedBy: "mcp", httpStatus: response.status };
}

function alterSignature(token) {
  const [header, payload, signature] = token.split(".");
  // The first character always changes decoded bytes; the last one may hold only padding bits.
  return `${header}.${payload}.${signature.startsWith("A") ? "B" : "A"}${signature.slice(1)}`;
}

async function requestJson(label, url, init) {
  const response = await fetch(url, {
    ...init,
    method: init ? "POST" : "GET",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`${label} failed with HTTP ${response.status}`);
  return response.json();
}
