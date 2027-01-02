import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import {
  oauthNotRun,
  oauthPrerequisiteGap,
  proveOAuthOnboarding,
} from "./dark-launch/oauth-onboarding.mjs";
import { mcpAuthorizationServer } from "./lib/shared-preview-mcp-issuer.mjs";

const REDIRECT_URI = "http://127.0.0.1:9/callback";
const PAT = `spl_pat_${"b".repeat(64)}`;

test("onboarding passes only through a real code and PKCE exchange", async (t) => {
  const world = await startWorld(t);
  const proof = await prove(world);
  assert.equal(proof.status, "passed");
  assert.equal(proof.kind, "oauth_authorization_code");
  assert.equal(proof.issuer, world.issuer);
  assert.equal(proof.resource, world.resource);
  assert.equal(proof.client, "dynamically_registered");
  assert.deepEqual(proof.alteredCredential, { refusedBy: "mcp", httpStatus: 401 });
  assert.equal(proof.wrongResource.refusedBy, "provider");
  assert.equal(world.exchanged, 1);
  const text = JSON.stringify(proof);
  for (const secret of world.issued) assert.ok(!text.includes(secret));
});

test("a registered client is used without registering another", async (t) => {
  const world = await startWorld(t);
  const proof = await prove(world, { clientId: "registered-client" });
  assert.equal(proof.client, "registered");
  assert.equal(world.registered, 0);
});

test("MCP refuses a wrong-resource token when the provider issues one", async (t) => {
  const world = await startWorld(t, { issueAnyResource: true });
  const proof = await prove(world);
  assert.deepEqual(proof.wrongResource, { refusedBy: "mcp", httpStatus: 401 });
});

for (const status of [403, 429, 500]) {
  test(`HTTP ${status} on the wrong-resource request proves nothing`, async (t) => {
    const world = await startWorld(t, { unknownResourceStatus: status });
    await assert.rejects(prove(world), /wrong-resource check was inconclusive/);
  });
}

for (const [name, options, expected] of [
  [
    "a token for another audience",
    { audience: "https://other.example/mcp" },
    /not bound to the MCP/,
  ],
  ["a token from another issuer", { tokenIssuer: "https://other.example" }, /different issuer/],
  ["a provider that ignores the resource", { ignoreResource: true }, /ignored the requested/],
  ["metadata from another issuer", { metadataIssuer: "https://other.example" }, /issuer mismatch/],
  ["a provider without S256", { challengeMethods: ["plain"] }, /does not advertise S256/],
  ["no client and no registration", { registration: false }, /no registration endpoint/],
  ["a PAT returned as the token", { accessToken: PAT }, /not a JWT/],
]) {
  test(`onboarding refuses ${name}`, async (t) => {
    await assert.rejects(prove(await startWorld(t, options)), expected);
  });
}

for (const [name, change, expected] of [
  ["a substituted state", (url) => url.searchParams.set("state", "substituted"), /state does not/],
  ["a missing state", (url) => url.searchParams.delete("state"), /state does not/],
  ["another issuer", (url) => url.searchParams.set("iss", "https://x.example"), /different issuer/],
  ["a stripped issuer", (url) => url.searchParams.delete("iss"), /different issuer/],
  ["another callback", (url) => (url.pathname = "/elsewhere"), /other than the registered/],
  ["no code", (url) => url.searchParams.delete("code"), /omitted the code/],
]) {
  test(`a callback with ${name} is refused before any exchange`, async (t) => {
    const world = await startWorld(t);
    const authorize = async (url) => {
      const callback = new URL((await world.authorize(url)).callbackUrl);
      change(callback);
      return { callbackUrl: callback.toString() };
    };
    const failure = await prove(world, { authorize }).then(
      () => assert.fail("must be refused"),
      (error) => error,
    );
    assert.match(failure.message, expected);
    assert.equal(world.exchanged, 0);
    for (const secret of world.issued) assert.ok(!failure.message.includes(secret));
  });
}

test("the provider rejects a code presented with another verifier", async (t) => {
  const world = await startWorld(t);
  const authorize = (url) => {
    const altered = new URL(url);
    altered.searchParams.set("code_challenge", "substituted-challenge");
    return world.authorize(altered.toString());
  };
  await assert.rejects(prove(world, { authorize }), /refused: token endpoint HTTP 400/);
});

test("a supplied token cannot produce a pass", async (t) => {
  const world = await startWorld(t);
  const supplied = { token: PAT, accessToken: PAT };
  await assert.rejects(
    prove(world, { ...supplied, authorize: async () => ({ refusedStatus: 403 }) }),
    /OAuth onboarding was refused: authorization HTTP 403/,
  );
});

test("the proof stays pending while preview advertises production sign-in", () => {
  const previewIssuer = mcpAuthorizationServer("shared-preview");
  const productionIssuer = mcpAuthorizationServer("production");
  const reason = oauthPrerequisiteGap({ previewIssuer, productionIssuer, requested: true });
  assert.match(reason, /production sign-in service/);
  assert.deepEqual(oauthNotRun(reason), {
    kind: "oauth_authorization_code",
    status: "not_run",
    reason,
    proofObligation: "pending",
  });
  const separate = { previewIssuer: "https://staging.example", productionIssuer };
  assert.match(oauthPrerequisiteGap({ ...separate, requested: false }), /no hosted OAuth run/);
  assert.equal(oauthPrerequisiteGap({ ...separate, requested: true }), undefined);
});

function prove(world, overrides = {}) {
  return proveOAuthOnboarding({
    config: { mcpBaseUrl: world.issuer, mcpAuthorizationServer: world.issuer },
    redirectUri: REDIRECT_URI,
    authorize: world.authorize,
    ...overrides,
  });
}

/** An authorization server and an MCP resource that verifies its tokens, on one origin. */
async function startWorld(t, options = {}) {
  const key = randomBytes(32);
  const codes = new Map();
  const world = { exchanged: 0, registered: 0, issued: [] };
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const url = new URL(request.url, world.issuer);
    const reply = route(url, Buffer.concat(chunks).toString("utf8"), request.headers);
    response.writeHead(reply.status, { "content-type": "application/json", ...reply.headers });
    response.end(JSON.stringify(reply.body ?? {}));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  world.issuer = `http://127.0.0.1:${server.address().port}`;
  world.resource = `${world.issuer}/mcp`;
  world.authorize = async (url) => {
    const response = await fetch(url, { redirect: "manual" });
    await response.body?.cancel();
    const callbackUrl = response.headers.get("location");
    return callbackUrl ? { callbackUrl } : { refusedStatus: response.status };
  };
  return world;

  function route(url, body, headers) {
    switch (url.pathname) {
      case "/.well-known/oauth-protected-resource/mcp":
        return {
          status: 200,
          body: { resource: world.resource, authorization_servers: [world.issuer] },
        };
      case "/.well-known/oauth-authorization-server":
        return { status: 200, body: metadata() };
      case "/register":
        world.registered += 1;
        assert.deepEqual(JSON.parse(body).redirect_uris, [REDIRECT_URI]);
        return { status: 201, body: { client_id: "dynamic-client" } };
      case "/authorize":
        return authorize(url.searchParams);
      case "/token":
        return token(new URLSearchParams(body));
      case "/mcp":
        return mcp(body, headers.authorization);
      default:
        return { status: 404 };
    }
  }

  function metadata() {
    return {
      issuer: options.metadataIssuer ?? world.issuer,
      authorization_endpoint: `${world.issuer}/authorize`,
      token_endpoint: `${world.issuer}/token`,
      ...(options.registration === false
        ? {}
        : { registration_endpoint: `${world.issuer}/register` }),
      code_challenge_methods_supported: options.challengeMethods ?? ["S256"],
      authorization_response_iss_parameter_supported: true,
    };
  }

  function authorize(params) {
    const resource = params.get("resource");
    const known = resource === world.resource || options.issueAnyResource || options.ignoreResource;
    if (!known) return { status: options.unknownResourceStatus ?? 400 };
    assert.equal(params.get("code_challenge_method"), "S256");
    const code = randomBytes(16).toString("hex");
    world.issued.push(code);
    codes.set(code, {
      challenge: params.get("code_challenge"),
      clientId: params.get("client_id"),
      resource: options.ignoreResource ? world.resource : resource,
    });
    const callback = new URL(params.get("redirect_uri"));
    callback.searchParams.set("code", code);
    callback.searchParams.set("state", params.get("state"));
    callback.searchParams.set("iss", world.issuer);
    return { status: 302, headers: { location: callback.toString() } };
  }

  function token(params) {
    const grant = codes.get(params.get("code"));
    codes.delete(params.get("code"));
    const challenge = createHash("sha256")
      .update(params.get("code_verifier") ?? "")
      .digest("base64url");
    if (!grant || grant.challenge !== challenge || grant.clientId !== params.get("client_id")) {
      return { status: 400, body: { error: "invalid_grant" } };
    }
    world.exchanged += 1;
    const accessToken =
      options.accessToken ??
      sign({
        iss: options.tokenIssuer ?? world.issuer,
        aud: options.audience ?? grant.resource,
      });
    world.issued.push(accessToken);
    return { status: 200, body: { access_token: accessToken, token_type: "Bearer" } };
  }

  function mcp(body, authorization = "") {
    if (!accepts(authorization.replace("Bearer ", ""))) {
      const metadataUrl = `${world.issuer}/.well-known/oauth-protected-resource/mcp`;
      return {
        status: 401,
        headers: { "www-authenticate": `Bearer resource_metadata="${metadataUrl}"` },
      };
    }
    const { id } = JSON.parse(body);
    return { status: 200, body: { jsonrpc: "2.0", id, result: { structuredContent: {} } } };
  }

  function accepts(candidate) {
    const [header, payload, signature] = candidate.split(".");
    if (!signature || signature !== mac(`${header}.${payload}`)) return false;
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return claims.iss === world.issuer && claims.aud === world.resource;
  }

  function sign(claims) {
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const input = `${encode({ alg: "HS256" })}.${encode(claims)}`;
    return `${input}.${mac(input)}`;
  }

  function mac(input) {
    return createHmac("sha256", key).update(input).digest("base64url");
  }
}
