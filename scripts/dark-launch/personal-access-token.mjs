/** Lifetime of the temporary Personal Access Token that authenticates the hosted MCP journey. */

import { captureCleanupFailure, throwPrimaryWithCleanup } from "./cleanup-failures.mjs";

const REQUEST_TIMEOUT_MS = 30_000;
const LIFETIME_MS = 60 * 60 * 1000;

/**
 * Mints one PAT, runs `use(secret)`, then revokes the PAT however `use` ended.
 *
 * `record` receives each non-secret state change. The last state recorded before a forced stop is
 * `revocation_pending`, so an interrupted run never reads as cleaned up. Until an id comes back, the
 * name is the only way to find a PAT whose mint response was lost.
 */
export async function withPersonalAccessToken(config, use, record) {
  const accessToken = await mintControlPlaneToken(config);
  const name = `dark-launch-${config.runId}`;
  record({ status: "mint_requested", name });
  const minted = await mintPersonalAccessToken(config, accessToken, name);
  const tokenId = minted?.token?.id;
  if (typeof tokenId !== "string" || !/^pat_[0-9a-f]{32}$/.test(tokenId)) {
    throw new Error("PAT mint response omitted a valid token id, so revocation is unproven");
  }

  // From here the token exists, so nothing may run outside the cleanup below.
  let result;
  let failure;
  try {
    record({ status: "revocation_pending", tokenId });
    if (!/^spl_pat_[0-9a-f]{64}$/.test(minted.secret)) {
      throw new Error("PAT mint response omitted a valid secret");
    }
    result = await use(minted.secret);
  } catch (error) {
    failure = error ?? new Error("the journey failed without an error");
  }

  const cleanupFailures = [];
  let status = "revocation_failed";
  await captureCleanupFailure(
    cleanupFailures,
    `revoke ${tokenId}`,
    () => revoke(config, accessToken, tokenId),
    () => {
      status = "revoked";
    },
  );
  await captureCleanupFailure(cleanupFailures, `record ${tokenId} as ${status}`, () =>
    record({ status, tokenId }),
  );
  throwPrimaryWithCleanup(
    failure,
    cleanupFailures,
    failure
      ? "the journey failed and its PAT cleanup did not finish"
      : "the journey passed but its PAT cleanup did not finish",
  );
  return result;
}

async function mintControlPlaneToken(config) {
  const body = await requestJson("smoke client_credentials token", config.authBaseUrl, {
    path: "/oauth2/token",
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: config.smokeClientId,
      client_secret: config.smokeClientSecret,
    }),
  });
  if (typeof body?.access_token !== "string" || !body.access_token) {
    throw new Error("smoke client_credentials token response omitted access_token");
  }
  return body.access_token;
}

function mintPersonalAccessToken(config, accessToken, name) {
  return requestJson("PAT mint", config.controlPlaneBaseUrl, {
    path: "/personal-access-tokens",
    accessToken,
    body: JSON.stringify({
      name,
      // Creating an App needs Organization admin. Deleting it needs owner, which carries only delete.
      grants: [
        {
          target: `org:${config.smokeOrgId}`,
          role: "admin",
          permissions: ["write", "credentials"],
        },
        { target: `org:${config.smokeOrgId}`, role: "owner", permissions: ["delete"] },
      ],
      expiresAt: new Date(Date.now() + LIFETIME_MS).toISOString(),
    }),
  });
}

async function revoke(config, accessToken, tokenId) {
  const revoked = await requestJson("PAT revocation", config.controlPlaneBaseUrl, {
    path: `/personal-access-tokens/${tokenId}/revoke`,
    accessToken,
  });
  if (typeof revoked?.revokedAt !== "string") {
    throw new Error("PAT revocation response did not confirm revokedAt");
  }
}

async function requestJson(label, baseUrl, { path, accessToken, body }) {
  let response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        ...(typeof body === "string" ? { "content-type": "application/json" } : {}),
        ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
      },
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new Error(`${label} got no response`);
  }
  if (!response.ok) throw new Error(`${label} failed with HTTP ${response.status}`);
  try {
    return await response.json();
  } catch {
    throw new Error(`${label} returned a body that is not JSON`);
  }
}
