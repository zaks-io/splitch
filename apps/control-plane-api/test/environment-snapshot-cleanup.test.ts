import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { configSnapshotKey } from "@splitch/contracts";
import { createRepository, envScope } from "@splitch/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  productionAppIdentityResetPurgers,
  productionAppIdentityResetReleasers,
} from "../src/app-identity-reset-runtime";
import {
  type ConfigStoreDurableObjectNamespace,
  durableConfigStoreAccess,
} from "../src/config-store-access";
import type { ControlPlaneApiEnv } from "../src/env";
import { purgeDeletedEnvironmentSnapshots } from "../src/environment-snapshot-cleanup";
import {
  allowAllPolicies,
  appToken,
  createDefaultApp,
  createFlag,
  type FlagDefinitionHarness,
  makeAppForRepo,
  makeFlagDefinitionHarness,
  request,
} from "../src/flag-definition-test-harness";
import { makePoolBindings } from "./pool-bindings";

let h: FlagDefinitionHarness;
beforeEach(async () => {
  h = await makeFlagDefinitionHarness(makePoolBindings);
  const repo = createRepository(env.DB);
  h.app = makeAppForRepo(
    h,
    repo,
    durableConfigStoreAccess(env.CONFIG_STORE_WRITER, env.CONFIG_STORE, { repo }),
  );
});
afterEach(async () => {
  await h.bindings.dispose();
});

async function published(appId: string, environmentId: string) {
  const scope = { appId, environmentId };
  const stub = env.CONFIG_STORE_WRITER.getByName(`${appId}:${environmentId}`);
  const version = await stub.readEnvironmentVersion(scope);
  const key = configSnapshotKey(appId, environmentId, version);
  expect(await env.CONFIG_STORE.get(key)).not.toBeNull();
  return { key, scope, stub, version };
}

describe("Environment snapshot destructive lifecycles", () => {
  it("purges a later Environment while the oldest batch keeps failing", async () => {
    const ids = Array.from({ length: 51 }, (_, i) => `env-${String(i).padStart(2, "0")}`);
    const repo = createRepository(env.DB);
    await env.DB.batch(
      ids.map((id) =>
        env.DB.prepare(
          "INSERT INTO environment_snapshot_deletions (app_id, environment_id, queued_at) VALUES ('cleanup', ?, 0)",
        ).bind(id),
      ),
    );
    const namespace = {
      getByName() {
        return {
          purgeDeletedEnvironmentSnapshot: async ({ environmentId }: { environmentId: string }) =>
            environmentId === "env-50",
        };
      },
    } as unknown as ConfigStoreDurableObjectNamespace;
    const later = envScope("cleanup", "env-50");
    await expect(purgeDeletedEnvironmentSnapshots(repo, namespace)).rejects.toThrow(/cleanup/);
    expect(await repo.environmentSnapshotDeletions.listForEnvironment(later)).toHaveLength(1);
    await expect(purgeDeletedEnvironmentSnapshots(repo, namespace)).rejects.toThrow(/cleanup/);
    expect(await repo.environmentSnapshotDeletions.listForEnvironment(later)).toHaveLength(0);
  });

  it("drains a permanent Environment's cleanup on retry and preserves its sibling", async () => {
    const { app, environments } = await createDefaultApp(h);
    const jwt = await appToken(h, app.id);
    const [dev, prod] = environments;
    if (!dev || !prod) throw new Error("Expected two Environments");
    const deleted = await published(app.id, dev.id);
    const sibling = await published(app.id, prod.id);
    // Exercise bounded cleanup across a retry using the real durable inventory.
    await runInDurableObject(deleted.stub, (_object, ctx) => {
      for (let i = 0; i < 101; i++) {
        ctx.storage.sql.exec(
          "INSERT INTO environment_snapshot_retirement VALUES (?, ?)",
          configSnapshotKey(app.id, dev.id, deleted.version + i + 1),
          Date.now() + 60_000,
        );
      }
    });

    const url = `/apps/${app.id}/envs/${dev.id}`;
    const first = await request(h, "DELETE", url, jwt);
    expect(first.status, await first.clone().text()).toBe(503);
    const repo = createRepository(env.DB);
    expect(
      await repo.environmentSnapshotDeletions.listForEnvironment(envScope(app.id, dev.id)),
    ).toHaveLength(1);
    await expect(
      deleted.stub.readEnvironmentSnapshot({ ...deleted.scope, version: deleted.version }),
    ).resolves.toBeNull();

    const retry = await request(h, "DELETE", url, jwt);
    expect(retry.status, await retry.clone().text()).toBe(200);
    expect(
      await repo.environmentSnapshotDeletions.listForEnvironment(envScope(app.id, dev.id)),
    ).toEqual([]);
    await expectPurged(deleted);
    expect(await env.CONFIG_STORE.get(sibling.key)).not.toBeNull();
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO environments (id, app_id, key, name, created_at, updated_at, config_version)
       VALUES (?, ?, 'dev', 'Dev', ?, ?, ?)`,
    )
      .bind(dev.id, app.id, now, now, deleted.version + 1)
      .run();
    const reseeded = await published(app.id, dev.id);
    expect(reseeded.version).toBeGreaterThan(deleted.version);
    expect(await env.CONFIG_STORE.get(deleted.key)).toBeNull();
  });

  it("purges the current and superseded KV blobs after App deletion", async () => {
    const { app, environments } = await createDefaultApp(h);
    const jwt = await appToken(h, app.id);
    const first = environments[0];
    if (!first) throw new Error("Expected an Environment");
    const prior = await published(app.id, first.id);
    await createFlag(h, app.id, jwt);
    await allowAllPolicies(h, app.id);
    const current = await published(app.id, first.id);
    expect(current.version).toBeGreaterThan(prior.version);
    expect(await env.CONFIG_STORE.get(prior.key)).not.toBeNull();

    const response = await request(h, "DELETE", `/apps/${app.id}?force=true`, jwt);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({ deleted: true });
    expect(await env.CONFIG_STORE.get(prior.key)).toBeNull();
    await expectPurged(current);
  });

  it("purges identity-reset versions and releases only to an advanced version", async () => {
    const { app, environments } = await createDefaultApp(h);
    const first = environments[0];
    if (!first) throw new Error("Expected an Environment");
    const jwt = await appToken(h, app.id);
    const prior = await published(app.id, first.id);
    await createFlag(h, app.id, jwt);
    const current = await published(app.id, first.id);
    const resetId = "snapshot-identity-reset";
    const resetEnv = {
      DB: env.DB,
      CONFIG_STORE: env.CONFIG_STORE,
      CONFIG_STORE_WRITER: env.CONFIG_STORE_WRITER,
      CREDENTIAL_STORE: env.CREDENTIAL_STORE,
      CREDENTIAL_CACHE_WRITER: env.CREDENTIAL_CACHE_WRITER,
      EVENT_INGEST_API: { purgeAppIdentityDelivery: async () => "ingest-purged" },
      EVALUATION_API: { completeAppIdentityReset: async () => {} },
    } as unknown as ControlPlaneApiEnv;
    const stages = productionAppIdentityResetPurgers(resetEnv, resetId);
    const reset = { appId: app.id, currentVersion: "v2", destroyedVersions: ["v1"] };
    await stages.runs_and_credentials(reset);
    await stages.delivery(reset);
    expect(await env.CONFIG_STORE.get(prior.key)).toBeNull();
    await expectPurged(current, true);

    const release = productionAppIdentityResetReleasers(resetEnv, app.id, resetId);
    await release.evaluation(reset as Parameters<typeof release.evaluation>[0]);
    const recovered = await published(app.id, first.id);
    expect(recovered.version).toBeGreaterThan(current.version);
    await stages.delivery(reset);
    expect(await env.CONFIG_STORE.get(recovered.key)).not.toBeNull();
    expect(await env.CONFIG_STORE.get(current.key)).toBeNull();
  });
});

it("recovers an unpublished D1 commit on the next version handshake after eviction", async () => {
  const { app, environments } = await createDefaultApp(h);
  const target = environments[0];
  if (!target) throw new Error("Expected an Environment");
  const flag = await createFlag(h, app.id, await appToken(h, app.id));
  const prior = await published(app.id, target.id);
  const repo = createRepository(env.DB);
  await repo.flags.updateFlagConfig(envScope(app.id, target.id), flag.id, { enabled: true });

  await evictDurableObject(prior.stub);
  const recovered = await published(app.id, target.id);
  expect(recovered.version).toBeGreaterThan(prior.version);
  expect(await env.CONFIG_STORE.get(recovered.key, "json")).toMatchObject({
    flags: [{ id: flag.id, enabled: true }],
  });
});

async function expectPurged(
  { key, scope, stub, version }: Awaited<ReturnType<typeof published>>,
  resetFenced = false,
) {
  expect(await env.CONFIG_STORE.get(key)).toBeNull();
  await evictDurableObject(stub);
  await expect(stub.readEnvironmentSnapshot({ ...scope, version })).resolves.toBeNull();
  await runInDurableObject(stub, (_object, ctx) => {
    expect(
      ctx.storage.sql.exec("SELECT blocked FROM environment_snapshot_fence").toArray(),
    ).toEqual([{ blocked: resetFenced ? 1 : 0 }]);
    for (const table of ["environment_snapshot_chunk", "environment_snapshot_retirement"]) {
      expect(ctx.storage.sql.exec(`SELECT * FROM ${table}`).toArray()).toEqual([]);
    }
  });
}
