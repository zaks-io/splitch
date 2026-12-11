import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { configSnapshotKey } from "@splitch/contracts";
import { appScope, createRepository, envScope } from "@splitch/db";
import { mintInitialAppIdentityRecord } from "@splitch/privacy";
import { expect, it } from "vitest";
import {
  productionAppIdentityResetPurgers,
  productionAppIdentityResetReleasers,
} from "../src/app-identity-reset-runtime";
import { newClientKey } from "../src/client-key-provisioning";
import type { ControlPlaneApiEnv } from "../src/env";
import {
  appToken,
  createDefaultApp,
  makeFlagDefinitionHarness,
  request,
} from "../src/flag-definition-test-harness";
import { makePoolBindings } from "./pool-bindings";

it("fences Environment and credential creation after the reset captures its Environment inventory", async () => {
  const h = await makeFlagDefinitionHarness(makePoolBindings);
  try {
    const {
      app,
      environments: [existing],
    } = await createDefaultApp(h);
    if (!existing) throw new Error("Expected an Environment");
    const repo = createRepository(env.DB);
    const scope = envScope(app.id, existing.id);
    const stub = env.CONFIG_STORE_WRITER.getByName(`${app.id}:${existing.id}`);
    const version = await stub.readEnvironmentVersion({
      appId: app.id,
      environmentId: existing.id,
    });
    const key = configSnapshotKey(app.id, existing.id, version);
    expect(await env.CONFIG_STORE.get(key)).not.toBeNull();
    const resetId = "environment-inventory-reset";
    const resetEnv = {
      DB: env.DB,
      CONFIG_STORE: env.CONFIG_STORE,
      CONFIG_STORE_WRITER: env.CONFIG_STORE_WRITER,
      CREDENTIAL_STORE: env.CREDENTIAL_STORE,
      CREDENTIAL_CACHE_WRITER: env.CREDENTIAL_CACHE_WRITER,
      EVENT_INGEST_API: {
        purgeAppIdentityDelivery: async () => "ingest-purged",
        completeAppIdentityReset: async () => {},
      },
      EVALUATION_API: { completeAppIdentityReset: async () => {} },
    } as unknown as ControlPlaneApiEnv;
    const stages = productionAppIdentityResetPurgers(resetEnv, resetId);
    const reset = { appId: app.id, currentVersion: "v1", destroyedVersions: ["v1"] };
    expect(await stages.runs_and_credentials(reset)).toBe("d1-runs-and-credentials:environments=2");

    const jwt = await appToken(h, app.id);
    const create = (body: Record<string, unknown>) =>
      request(h, "POST", `/apps/${app.id}/envs`, jwt, body);
    for (const body of [
      { key: "during-reset" },
      { key: "during-reset-temp", temporary: { fromEnvironmentId: existing.id } },
    ]) {
      const response = await create(body);
      expect(response.status, await response.clone().text()).toBe(503);
      expect(await response.json()).toMatchObject({ code: "SERVICE_UNAVAILABLE" });
      expect(await repo.identity.getEnvironmentByKey(appScope(app.id), body.key)).toBeNull();
    }
    const mint = await request(h, "POST", `/apps/${app.id}/envs/${existing.id}/api-keys`, jwt, {
      scopes: ["data-plane:evaluate"],
    });
    expect(mint.status, await mint.clone().text()).toBe(503);
    expect(await mint.json()).toMatchObject({
      code: "SERVICE_UNAVAILABLE",
      details: { retryAfterMs: 1_000 },
    });
    const keyRow = newClientKey(
      { repo },
      { scope, appId: app.id, environmentId: existing.id, organizationId: app.organizationId },
    );
    await expect(repo.credentials.clientKeys.insert(scope, keyRow)).rejects.toHaveProperty(
      "cause.message",
      expect.stringContaining("APP_IDENTITY_RESET_IN_PROGRESS"),
    );
    const keys = await repo.credentials.listClientKeys(scope);
    expect(keys).toHaveLength(1);
    expect(keys[0]?.revokedAt).toEqual(expect.any(String));

    await stages.delivery(reset);
    expect(await env.CONFIG_STORE.get(key)).toBeNull();
    const release = productionAppIdentityResetReleasers(resetEnv, app.id, resetId);
    const newIdentity = mintInitialAppIdentityRecord(new Uint8Array(32));
    await release.evaluation(newIdentity);
    expect((await create({ key: "during-reset" })).status).toBe(503);
    await release.event_ingest(newIdentity);
    const created = await create({ key: "during-reset" });
    expect(created.status, await created.clone().text()).toBe(200);
    expect(await created.json()).toMatchObject({
      key: "during-reset",
      clientKey: { revokedAt: null },
    });
  } finally {
    await h.bindings.dispose();
  }
});

it("preserves the longer Run Snapshot retry lease when ordinary traffic follows", async () => {
  const appId = "lease_budget_app";
  const stub = env.CONFIG_STORE_WRITER.getByName(`app-identity:${appId}`);
  const start = Date.now();
  const retry = await stub.readAppIdentity(appId, { lease: true, runSnapshotRetry: true });
  const ordinary = await stub.readAppIdentity(appId, { lease: true });
  if (!retry || typeof retry === "string" || !ordinary || typeof ordinary === "string")
    throw new Error("Expected identity traffic leases");
  expect(retry.expiresAt).toBeGreaterThanOrEqual(start + 15_000);
  expect(ordinary.expiresAt).toBeLessThanOrEqual(Date.now() + 10_000);
  expect(
    await runInDurableObject(stub, (_instance, state) =>
      state.storage.get("app-identity-traffic-lease-expires-at"),
    ),
  ).toBe(retry.expiresAt);
});
