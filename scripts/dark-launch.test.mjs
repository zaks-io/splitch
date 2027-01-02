import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { inspect } from "node:util";
import { runHostedJourney } from "./dark-launch/hosted-journey.mjs";
import { assertExposureHealth } from "./dark-launch/hosted-results.mjs";
import { createMcpClient, discoverMcp } from "./dark-launch/mcp-client.mjs";
import { withPersonalAccessToken } from "./dark-launch/personal-access-token.mjs";
import { assertNoCredentials, redactCredentials } from "./lib/redact-credentials.mjs";
import { mcpAuthorizationServer } from "./lib/shared-preview-mcp-issuer.mjs";

const ISSUER = mcpAuthorizationServer("shared-preview");
const METADATA_PATH = "/.well-known/oauth-protected-resource/mcp";
const TOKEN_ID = `pat_${"a".repeat(32)}`;
const PAT = `spl_pat_${"b".repeat(64)}`;
const CLIENT_SECRET = "fixture-client-secret";
// Shaped like the Splitch client_credentials JWT that hosted MCP no longer accepts.
const SMOKE_JWT = "eyJmaXh0dXJl.eyJhdWQiOiJtY3Ai.c2lnbmF0dXJl";

test("discovery accepts exactly the committed issuer and resource", async (t) => {
  const preview = await startPreview(t);
  const discovery = await discoverMcp(preview.config);
  assert.equal(discovery.challengeStatus, 401);
  assert.equal(discovery.resource, `${preview.origin}/mcp`);
  assert.equal(discovery.authorizationServer, ISSUER);
});

for (const [name, options, expected] of [
  ["a different issuer", { issuers: ["https://auth.preview.splitch.dev"] }, /only the configured/],
  ["an extra issuer", { issuers: [ISSUER, "https://other.example"] }, /only the configured/],
  ["a different resource", { resource: "https://other.example/mcp" }, /resource mismatch/],
  ["no challenge metadata", { challenge: "Bearer" }, /omitted its exact/],
  ["no authentication", { challengeStatus: 200 }, /expected HTTP 401, got 200/],
]) {
  test(`discovery refuses ${name}`, async (t) => {
    const preview = await startPreview(t, options);
    await assert.rejects(discoverMcp(preview.config), expected);
  });
}

test("MCP accepts the PAT and refuses the Splitch smoke JWT", async (t) => {
  const preview = await startPreview(t);
  const tools = await createMcpClient(preview.config, PAT).listTools();
  assert.deepEqual(tools, [{ name: "organizations_list" }]);
  await assert.rejects(createMcpClient(preview.config, SMOKE_JWT).listTools(), /HTTP 401/);
});

test("a completed run mints one bounded PAT with only delete at owner and revokes it", async (t) => {
  const preview = await startPreview(t);
  const states = [];
  const result = await withPersonalAccessToken(
    preview.config,
    async (token) => {
      assert.equal(preview.revoked, 0);
      return (await createMcpClient(preview.config, token).listTools()).length;
    },
    (state) => states.push(state),
  );
  assert.equal(result, 1);
  assert.equal(preview.revoked, 1);
  assert.deepEqual(states, [
    { status: "mint_requested", name: "dark-launch-fixture" },
    { status: "revocation_pending", tokenId: TOKEN_ID },
    { status: "revoked", tokenId: TOKEN_ID },
  ]);
  const [{ expiresAt, grants, name }] = preview.minted;
  assert.equal(name, "dark-launch-fixture");
  assert.deepEqual(grants, [
    {
      target: "org:org_fixture",
      role: "admin",
      permissions: ["write", "credentials"],
    },
    { target: "org:org_fixture", role: "owner", permissions: ["delete"] },
  ]);
  const lifetime = Date.parse(expiresAt) - Date.now();
  assert.ok(lifetime > 0 && lifetime <= 3_600_000, `PAT lifetime was ${lifetime}ms`);
});

for (const [name, options, expected] of [
  ["discovery fails", { issuers: ["https://other.example"] }, /only the configured/],
  ["the tool list fails", { toolListStatus: 500 }, /tools\/list failed with HTTP 500/],
  ["tools are missing", {}, /parity is missing operations/],
]) {
  test(`the PAT is revoked when ${name}`, async (t) => {
    const preview = await startPreview(t, options);
    const { failure, states } = await runJourneyWithPat(preview);
    assert.match(failure.message, expected);
    assert.equal(preview.revoked, 1);
    assert.equal(states.at(-1).status, "revoked");
  });
}

for (const [name, options] of [
  ["is refused", { revokeStatus: 500 }],
  ["is not confirmed", { revokeBody: {} }],
  ["gets no response", { revokeDrops: true }],
]) {
  test(`a passing run fails when revocation ${name}`, async (t) => {
    const preview = await startPreview(t, options);
    const states = [];
    await assert.rejects(
      withPersonalAccessToken(
        preview.config,
        async () => "ok",
        (state) => states.push(state),
      ),
      /passed but its PAT cleanup did not finish/,
    );
    assert.deepEqual(states.at(-1), { status: "revocation_failed", tokenId: TOKEN_ID });
  });
}

test("a failed run with failed revocation keeps both failures", async (t) => {
  const preview = await startPreview(t, { toolListStatus: 500, revokeStatus: 500 });
  const { failure, states } = await runJourneyWithPat(preview);
  assert.ok(failure instanceof AggregateError);
  assert.match(failure.errors[0].message, /tools\/list failed/);
  assert.match(failure.errors[1].message, /revoke pat_a+ failed/);
  assert.equal(states.at(-1).status, "revocation_failed");
});

for (const failing of ["revocation_pending", "revoked"]) {
  test(`the PAT is revoked even when recording ${failing} fails`, async (t) => {
    const preview = await startPreview(t);
    await assert.rejects(
      withPersonalAccessToken(
        preview.config,
        async () => "ok",
        ({ status }) => {
          if (status === failing) throw new Error("disk full");
        },
      ),
      (error) => /disk full/.test(error.message + (error.errors?.[0]?.message ?? "")),
    );
    assert.equal(preview.revoked, 1);
  });
}

test("a malformed secret is still revoked and a failed mint runs nothing", async (t) => {
  const malformed = await startPreview(t, { secret: "not-a-pat" });
  await assert.rejects(
    withPersonalAccessToken(
      malformed.config,
      () => assert.fail("must not run"),
      () => {},
    ),
    /omitted a valid secret/,
  );
  assert.equal(malformed.revoked, 1);

  const refused = await startPreview(t, { mintStatus: 403 });
  await assert.rejects(
    withPersonalAccessToken(
      refused.config,
      () => assert.fail("must not run"),
      () => {},
    ),
    /PAT mint failed with HTTP 403/,
  );
});

test("a lost mint response leaves the name of the PAT that may exist", async (t) => {
  const preview = await startPreview(t, { mintDrops: true });
  const states = [];
  await assert.rejects(
    withPersonalAccessToken(
      preview.config,
      () => assert.fail("must not run"),
      (state) => states.push(state),
    ),
    /PAT mint got no response/,
  );
  assert.deepEqual(states, [{ status: "mint_requested", name: preview.minted[0].name }]);
});

test("a run stopped mid-journey leaves cleanup recorded as unproven", async (t) => {
  const preview = await startPreview(t);
  let recorded;
  await withPersonalAccessToken(
    preview.config,
    async () => assert.deepEqual(recorded, { status: "revocation_pending", tokenId: TOKEN_ID }),
    (state) => {
      recorded = state;
    },
  );
});

test("failures carry no credential, even when the server echoes one", async (t) => {
  const preview = await startPreview(t, { toolListStatus: 500, revokeStatus: 500 });
  const { failure, states } = await runJourneyWithPat(preview);
  for (const text of [inspect(failure, { depth: 8 }), JSON.stringify(states)]) {
    for (const secret of [PAT, SMOKE_JWT, CLIENT_SECRET]) assert.ok(!text.includes(secret));
  }
});

test("redaction removes each credential form and reports refuse them", () => {
  const text = `${PAT} ${SMOKE_JWT} authorization: Bearer opaque-token ${CLIENT_SECRET}`;
  const redacted = redactCredentials(text, [CLIENT_SECRET]);
  for (const secret of [PAT, SMOKE_JWT, "opaque-token", CLIENT_SECRET]) {
    assert.ok(!redacted.includes(secret));
  }
  assert.throws(() => assertNoCredentials(PAT), /contains a credential/);
  assert.doesNotThrow(() => assertNoCredentials(TOKEN_ID));
});

test("zero Exposures is proven only by no_data that names them", () => {
  assert.doesNotThrow(() =>
    assertExposureHealth({ state: "no_data", missing: "exposures", run_id: "run_1" }, 0),
  );
  const measured = {
    state: "ready",
    stats: {
      health: { exposure_counts: { on: 1 }, deduped_counts: { on: 1 }, multiple_count: 0 },
    },
  };
  for (const results of [
    { state: "no_data", missing: "metric_events" },
    { state: "no_run" },
    measured,
  ]) {
    assert.throws(() => assertExposureHealth(results, 0), /no Exposures/);
  }
  assert.doesNotThrow(() => assertExposureHealth(measured, 1));
});

async function runJourneyWithPat(preview) {
  const states = [];
  const failure = await withPersonalAccessToken(
    preview.config,
    (token) => runHostedJourney({ config: preview.config, consumer: {}, runs: 1, token }),
    (state) => states.push(state),
  ).then(
    () => assert.fail("the journey must fail"),
    (error) => error,
  );
  return { failure, states };
}

/** One origin standing in for the Auth API, Control Plane and hosted MCP. */
async function startPreview(t, options = {}) {
  const preview = { minted: [], revoked: 0 };
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    handle(request, Buffer.concat(chunks).toString("utf8"), response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  preview.origin = `http://127.0.0.1:${server.address().port}`;
  preview.config = {
    authBaseUrl: preview.origin,
    controlPlaneBaseUrl: preview.origin,
    evaluationBaseUrl: preview.origin,
    mcpBaseUrl: preview.origin,
    mcpAuthorizationServer: ISSUER,
    smokeClientId: "fixture-client",
    smokeClientSecret: CLIENT_SECRET,
    smokeOrgId: "org_fixture",
    foreignOrgId: "org_foreign",
    runId: "fixture",
  };
  return preview;

  function handle(request, body, response) {
    if (request.url === METADATA_PATH) {
      return send(response, 200, {
        resource: options.resource ?? `${preview.origin}/mcp`,
        authorization_servers: options.issuers ?? [ISSUER],
      });
    }
    if (request.url === "/mcp") return handleMcp(request.headers.authorization, body, response);
    if (request.url === "/oauth2/token") {
      assert.equal(new URLSearchParams(body).get("client_secret"), CLIENT_SECRET);
      return send(response, 200, { access_token: SMOKE_JWT });
    }
    assert.equal(request.headers.authorization, `Bearer ${SMOKE_JWT}`);
    if (request.url === "/personal-access-tokens") return handleMint(body, response);
    assert.equal(request.url, `/personal-access-tokens/${TOKEN_ID}/revoke`);
    return handleRevoke(response);
  }

  function handleMcp(bearer, body, response) {
    if (bearer !== `Bearer ${PAT}`) {
      const challenge =
        options.challenge ?? `Bearer resource_metadata="${preview.origin}${METADATA_PATH}"`;
      return send(response, options.challengeStatus ?? 401, {}, { "www-authenticate": challenge });
    }
    if (options.toolListStatus) return send(response, options.toolListStatus, { echoed: bearer });
    const result = { tools: [{ name: "organizations_list" }] };
    return send(response, 200, { jsonrpc: "2.0", id: JSON.parse(body).id, result });
  }

  function handleMint(body, response) {
    if (options.mintStatus) return send(response, options.mintStatus, { echoed: SMOKE_JWT });
    preview.minted.push(JSON.parse(body));
    if (options.mintDrops) return response.destroy();
    return send(response, 201, { token: { id: TOKEN_ID }, secret: options.secret ?? PAT });
  }

  function handleRevoke(response) {
    preview.revoked += 1;
    if (options.revokeDrops) return response.destroy();
    const body = options.revokeBody ?? { revokedAt: new Date().toISOString(), echoed: PAT };
    return send(response, options.revokeStatus ?? 200, body);
  }
}

function send(response, status, value, headers = {}) {
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(value));
}
