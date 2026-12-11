import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { configSnapshotKey } from "@splitch/contracts";
import { createRepository } from "@splitch/db";
import { beforeAll, expect, it, vi } from "vitest";
import { EnvironmentSnapshots } from "../src/config-store-environment-snapshot";
import { durableEnvironmentSnapshotAccess } from "../src/config-store-environment-snapshot-rpc";
import { ids, seedConfigGraph } from "../src/config-store-fixture-data";
import { LIVE_UPDATE_CONTEXT_HEADER } from "../src/config-store-live-update-context";

const scope = { appId: ids.appId, environmentId: ids.environmentId };
const writer = () => env.CONFIG_STORE_WRITER.getByName(`${scope.appId}:${scope.environmentId}`);
beforeAll(async () => {
  await seedConfigGraph(env.DB);
});

it("re-arms retirement and clears healthy keys when one KV delete fails", async () => {
  await runInDurableObject(writer(), async (_object, ctx) => {
    const store = new EnvironmentSnapshots(
      ctx.storage,
      {
        get: env.CONFIG_STORE.get.bind(env.CONFIG_STORE),
        put: env.CONFIG_STORE.put.bind(env.CONFIG_STORE),
        async delete(key) {
          if (key === "blocked") throw new Error("KV unavailable");
        },
      },
      createRepository(env.DB),
      () => {},
      () => {},
    );
    const sql = ctx.storage.sql;
    sql.exec("INSERT INTO environment_snapshot_retirement VALUES ('blocked', 0), ('healthy', 0)");
    await ctx.storage.deleteAlarm();
    await expect(store.maintain()).rejects.toThrow(/retire/);
    const remaining = sql
      .exec(
        "SELECT key, retire_at FROM environment_snapshot_retirement WHERE key IN ('blocked', 'healthy')",
      )
      .toArray();
    expect(remaining).toMatchObject([{ key: "blocked" }]);
    expect(remaining[0]?.retire_at).toBeGreaterThan(Date.now());
    expect(await ctx.storage.getAlarm()).toBeGreaterThan(Date.now());
    sql.exec("DELETE FROM environment_snapshot_retirement WHERE key = 'blocked'");
  });
});

async function subscribe() {
  const response = await writer().fetch("https://live.test/evaluation-live", {
    headers: {
      upgrade: "websocket",
      [LIVE_UPDATE_CONTEXT_HEADER]: JSON.stringify({
        ...scope,
        version: 1,
        authentication: "control-plane",
        principalId: "evaluation-api",
      }),
    },
  });
  const socket = response.webSocket;
  if (!socket) throw new Error("Missing Evaluation subscription");
  socket.accept();
  return socket;
}

it("keeps the active version and its subscription after a refused write", async () => {
  const stub = writer();
  const version = await stub.readEnvironmentVersion(scope);
  const client = await subscribe();
  try {
    const refused = await stub.resyncFlagConfig({ ...scope, flagId: "missing" });
    expect(refused).toMatchObject({ ok: false, reason: "FLAG_NOT_FOUND" });
    const pending = await runInDurableObject(stub, (_instance, ctx) =>
      ctx.storage.sql.exec("SELECT * FROM environment_snapshot_pending").toArray(),
    );
    expect(pending).toHaveLength(0);
    expect(await stub.readEnvironmentSnapshot({ ...scope, version })).not.toBeNull();
    await runDurableObjectAlarm(stub);
    expect(client.readyState).toBe(WebSocket.OPEN);
  } finally {
    client.close(1000);
  }
});

it("recovers intervening bulk revisions once and nudges the connected Evaluation Worker", async () => {
  const stub = writer();
  const initialVersion = await stub.readEnvironmentVersion(scope);
  const client = await subscribe();
  try {
    const message = new Promise<unknown>((resolve) => {
      client.addEventListener("message", (event) => resolve(JSON.parse(String(event.data))), {
        once: true,
      });
    });
    for (let i = 0; i < 6; i++) {
      await env.DB.prepare(
        "UPDATE environments SET config_version = config_version + 1 WHERE app_id = ? AND id = ?",
      )
        .bind(scope.appId, scope.environmentId)
        .run();
      const result = await stub.resyncFlagConfig({
        ...scope,
        flagId: ids.flagId,
        deferEnvironmentSnapshot: true,
      });
      expect(result.ok).toBe(true);
    }
    const logger = { warn: vi.fn() };
    const access = durableEnvironmentSnapshotAccess(
      {
        getByName() {
          throw new Error("final refresh unavailable");
        },
      },
      logger,
    );
    await expect(
      access.refreshEnvironmentSnapshot(scope.appId, scope.environmentId),
    ).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const finalVersion = await stub.readEnvironmentVersion(scope);
    expect(finalVersion).toBe(initialVersion + 6);
    expect(await message).toMatchObject({
      entity: "environment",
      id: scope.environmentId,
      environmentVersion: finalVersion,
    });
    for (let version = initialVersion + 1; version < finalVersion; version++)
      expect(
        await env.CONFIG_STORE.get(configSnapshotKey(scope.appId, scope.environmentId, version)),
      ).toBeNull();
  } finally {
    client.close(1000);
  }
});

it("backs off a regressed D1 version and retires expired KV keys during that outage", async () => {
  const stub = writer();
  const initial = await stub.readEnvironmentVersion(scope);
  const retired = configSnapshotKey(scope.appId, scope.environmentId, initial - 1);
  await env.CONFIG_STORE.put(retired, "retired");
  await runInDurableObject(stub, (_instance, ctx) => {
    ctx.storage.sql.exec("UPDATE environment_snapshot SET version = version + 1");
    ctx.storage.sql.exec(
      "INSERT INTO environment_snapshot_pending VALUES (1, ?, ?)",
      scope.appId,
      scope.environmentId,
    );
    ctx.storage.sql.exec("INSERT INTO environment_snapshot_retirement VALUES (?, 0)", retired);
  });
  await runInDurableObject(stub, async (instance) => {
    await expect(instance.readEnvironmentVersion(scope)).rejects.toThrow(/version regressed/);
  });
  await runInDurableObject(stub, (_instance, ctx) => {
    ctx.storage.sql.exec("UPDATE environment_snapshot_retry SET retry_at = ?", Date.now() + 60_000);
  });
  await runInDurableObject(stub, async (instance) => {
    await expect(instance.readEnvironmentVersion(scope)).rejects.toThrow(/waiting to retry/);
  });
  await runDurableObjectAlarm(stub);
  expect(await env.CONFIG_STORE.get(retired)).toBeNull();
  await env.DB.prepare("UPDATE environments SET config_version = ? WHERE app_id = ? AND id = ?")
    .bind(initial + 2, scope.appId, scope.environmentId)
    .run();
  await runInDurableObject(stub, (_instance, ctx) => {
    ctx.storage.sql.exec("UPDATE environment_snapshot_retry SET retry_at = 0");
  });
  await expect(stub.readEnvironmentVersion(scope)).resolves.toBe(initial + 2);
});
