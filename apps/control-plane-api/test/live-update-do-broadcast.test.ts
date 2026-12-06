import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { CONFIG_SNAPSHOT_VERSION_HEADER, configSnapshotKey } from "@splitch/contracts";
import { createRepository, envScope } from "@splitch/db";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { DurableConfigUpdates } from "../../evaluation-api/src/provider/config-updates.js";
import { EnvironmentSnapshotProvider } from "../../evaluation-api/src/provider/environment-snapshot-provider.js";
import { FakeKv } from "../../evaluation-api/src/provider/fake-kv.js";
import { ids, seedConfigGraph, startSeededExperiment } from "../src/config-store-fixture-data.js";
import { LIVE_UPDATE_CONTEXT_HEADER } from "../src/config-store-live-update-context.js";

import { largeRules } from "./environment-snapshot-capacity-fixture";

const USER_ID = "user_live_updates";
const DEFAULT_SESSION_VALIDITY_MS = 3_600_000;

beforeAll(async () => {
  await seedConfigGraph(env.DB);
});

describe("live-update Durable Object broadcast", () => {
  it("broadcasts exactly one durable config nudge after a committed write", async () => {
    const stub = env.CONFIG_STORE_WRITER.getByName(`${ids.appId}:${ids.environmentId}`);
    const context = await seededLiveUpdateContext();
    const socketResponse = await stub.fetch("https://live.test/connect", {
      headers: { upgrade: "websocket", [LIVE_UPDATE_CONTEXT_HEADER]: JSON.stringify(context) },
    });
    expect(socketResponse.status).toBe(101);

    const socket = socketResponse.webSocket;
    expect(socket).not.toBeNull();
    socket?.accept();

    const messages: unknown[] = [];
    socket?.addEventListener("message", (event) => {
      messages.push(JSON.parse(String(event.data)));
    });

    const result = await stub.writeFlagConfig({
      actor: { ref: USER_ID, via: "id_jag" },
      appId: ids.appId,
      environmentId: ids.environmentId,
      flagId: ids.flagId,
      enabled: true,
      availableVariantNames: ["control"],
    });

    expect(result).toMatchObject({
      ok: true,
      config: { flagId: ids.flagId, version: 2, enabled: true },
      nudge: { type: "config.changed", entity: "flag", id: ids.flagId, version: 2 },
    });
    await waitForMessages(messages, 1);
    await delay(25);

    expect(messages).toEqual([
      { type: "config.changed", entity: "flag", id: ids.flagId, version: 2 },
    ]);

    socket?.close(1000, "test done");
  });
});

describe("Evaluation Worker live-update subscription", () => {
  it("bootstraps pre-existing D1 rows and repairs a KV miss after hibernation", async () => {
    const scope = { appId: ids.appId, environmentId: ids.environmentId };
    const stub = env.CONFIG_STORE_WRITER.getByName(`${ids.appId}:${ids.environmentId}`);
    const version = await stub.readEnvironmentVersion(scope);
    const key = configSnapshotKey(ids.appId, ids.environmentId, version);
    const payload = await env.CONFIG_STORE.get(key);
    expect(payload).not.toBeNull();
    expect(JSON.parse(payload ?? "")).toMatchObject({ flags: [{ key: ids.flagKey }] });

    await env.CONFIG_STORE.delete(key);
    await evictDurableObject(stub);
    const recovered = await stub.readEnvironmentSnapshot({ ...scope, version });
    expect(recovered).toBeInstanceOf(ArrayBuffer);
    expect(new TextDecoder().decode(recovered ?? undefined)).toBe(payload);
    expect(await env.CONFIG_STORE.get(key)).toBe(payload);
    await expect(
      stub.readEnvironmentSnapshot({ ...scope, environmentId: "wrong", version }),
    ).resolves.toBeNull();
  });

  it("serves versions from the actual upgrade, publication, and RPC miss path", async () => {
    const scope = { appId: ids.appId, environmentId: ids.environmentId };
    const stub = env.CONFIG_STORE_WRITER.getByName(`${ids.appId}:${ids.environmentId}`);
    const initial = await stub.readEnvironmentVersion(scope);
    const staleKv = new FakeKv();
    const provider = new EnvironmentSnapshotProvider(
      staleKv,
      new DurableConfigUpdates(env.CONFIG_STORE_WRITER),
    );
    const getFlag = () =>
      provider.forRequest(() => {}).getFlag(ids.appId, ids.environmentId, ids.flagKey);
    const prior = await getFlag();

    const result = await stub.writeFlagConfig({
      actor: { ref: USER_ID, via: "id_jag" },
      ...scope,
      flagId: ids.flagId,
      enabled: !prior.enabled,
      availableVariantNames: ["control"],
    });
    expect(result.ok).toBe(true);
    await delay(25);

    await expect(getFlag()).resolves.toMatchObject({ enabled: !prior.enabled });
    const current = await stub.readEnvironmentVersion(scope);
    expect(current).toBeGreaterThan(initial);
    expect(staleKv.getCalls).toEqual([
      configSnapshotKey(ids.appId, ids.environmentId, initial),
      configSnapshotKey(ids.appId, ids.environmentId, current),
    ]);
    expect(await stub.readEnvironmentSnapshot({ ...scope, version: initial })).toBeNull();
  });

  it("accepts 1,000 real workerd upgrades without enumerating open sockets", async () => {
    const stub = env.CONFIG_STORE_WRITER.getByName(`${ids.appId}:${ids.environmentId}`);
    await stub.readEnvironmentVersion({ appId: ids.appId, environmentId: ids.environmentId });
    await runInDurableObject(stub, async (instance, ctx) => {
      const original = ctx.getWebSockets;
      let enumerations = 0;
      ctx.getWebSockets = (...args) => {
        enumerations++;
        return original.apply(ctx, args);
      };
      const headers = {
        upgrade: "websocket",
        [LIVE_UPDATE_CONTEXT_HEADER]: JSON.stringify({
          version: 1,
          authentication: "control-plane",
          principalId: "evaluation-api",
          appId: ids.appId,
          environmentId: ids.environmentId,
        }),
      };
      const clients: WebSocket[] = [];
      try {
        for (let i = 0; i < 1_000; i++) {
          const response = await instance.fetch(
            new Request("https://live.test/evaluation-live", { headers }),
          );
          expect(response.status).toBe(101);
          expect(response.headers.get(CONFIG_SNAPSHOT_VERSION_HEADER)).toMatch(/^\d+$/u);
          clients.push(acceptTestSocket(response));
        }
        expect(enumerations).toBe(0);
      } finally {
        ctx.getWebSockets = original;
        for (const socket of clients) socket.close(1000, "test done");
      }
    });
  }, 30_000);

  it("shares one real upgrade and version poll during a socket outage", async () => {
    const scope = { appId: ids.appId, environmentId: ids.environmentId };
    const stub = env.CONFIG_STORE_WRITER.getByName(`${scope.appId}:${scope.environmentId}`);
    const version = await stub.readEnvironmentVersion(scope);
    const fetch = vi.fn((url: RequestInfo | URL, init?: RequestInit) => stub.fetch(url, init));
    const poll = vi.fn(() => stub.readEnvironmentVersion(scope));
    const updates = new DurableConfigUpdates(
      {
        getByName: () => ({
          fetch,
          readEnvironmentVersion: poll,
          readEnvironmentSnapshot: (input) => stub.readEnvironmentSnapshot(input),
        }),
      },
      { error: vi.fn() },
    );
    const onReconnect = vi.fn();
    await stub.setLiveUpdatesAvailable(false);
    try {
      await Promise.all(
        Array.from({ length: 40 }, () =>
          updates.ensureSubscribed(scope.appId, scope.environmentId, {
            onReconnect,
            onNudge: vi.fn(),
          }),
        ),
      );
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(poll).toHaveBeenCalledTimes(1);
      expect(onReconnect).toHaveBeenLastCalledWith(version);
    } finally {
      await stub.setLiveUpdatesAvailable(true);
    }
  });
});

describe("Environment snapshot persistence", () => {
  it("writes and recovers a 19 MiB snapshot across SQLite chunks", async () => {
    const scope = { appId: ids.appId, environmentId: ids.devEnvironmentId };
    const stub = env.CONFIG_STORE_WRITER.getByName(`${scope.appId}:${scope.environmentId}`);
    const result = await stub.replaceTargetingRules({
      ...scope,
      actor: { ref: USER_ID, via: "id_jag" },
      flagId: ids.flagId,
      targetingRules: largeRules(19, ids.flagId, ids.controlVariantId),
    });
    expect(result.ok).toBe(true);
    const version = await stub.readEnvironmentVersion(scope);
    const key = configSnapshotKey(scope.appId, scope.environmentId, version);
    const before = await env.CONFIG_STORE.get(key, "arrayBuffer");
    expect(before?.byteLength).toBeGreaterThan(19 * 1024 * 1024);
    const { chunks } = await runInDurableObject(stub, (_instance, ctx) =>
      ctx.storage.sql
        .exec<{ chunks: number }>("SELECT count(*) AS chunks FROM environment_snapshot_chunk")
        .one(),
    );
    expect(chunks).toBeGreaterThan(1);
    await env.CONFIG_STORE.delete(key);
    await evictDurableObject(stub);
    const bytes = await stub.readEnvironmentSnapshot({ ...scope, version });
    const repaired = await env.CONFIG_STORE.get(key, "arrayBuffer");
    if (!before || !bytes || !repaired) throw new Error("Missing snapshot payload");
    const digest = (buffer: ArrayBuffer) => crypto.subtle.digest("SHA-256", buffer);
    expect(await digest(bytes)).toEqual(await digest(before));
    expect(await digest(repaired)).toEqual(await digest(before));
  });

  it("rejects a proposal over 20 MiB before committing the Flag Configuration", async () => {
    const scope = { appId: ids.appId, environmentId: ids.devEnvironmentId };
    const stub = env.CONFIG_STORE_WRITER.getByName(`${scope.appId}:${scope.environmentId}`);
    const repo = createRepository(env.DB);
    const scoped = envScope(scope.appId, scope.environmentId);
    const before = await repo.flags.getFlagConfigWithTargetingRules(scoped, ids.flagId);
    const version = await stub.readEnvironmentVersion(scope);
    const result = await runInDurableObject(stub, (instance) =>
      instance.replaceTargetingRules({
        ...scope,
        actor: { ref: USER_ID, via: "id_jag" },
        flagId: ids.flagId,
        targetingRules: largeRules(21, ids.flagId, ids.controlVariantId),
      }),
    );
    expect(result).toMatchObject({
      ok: false,
      reason: "ENVIRONMENT_SNAPSHOT_TOO_LARGE",
      message: expect.stringContaining("20 MiB"),
    });
    expect(await repo.flags.getFlagConfigWithTargetingRules(scoped, ids.flagId)).toEqual(before);
    expect(await stub.readEnvironmentVersion(scope)).toBe(version);
  });

  it("publishes the Run number and retires only superseded keys", async () => {
    const scope = { appId: ids.appId, environmentId: ids.environmentId };
    const stub = env.CONFIG_STORE_WRITER.getByName(`${scope.appId}:${scope.environmentId}`);
    const oldVersion = await stub.readEnvironmentVersion(scope);
    const oldKey = configSnapshotKey(scope.appId, scope.environmentId, oldVersion);
    await startSeededExperiment(env.DB);
    const written = await stub.syncExperimentConfig({ ...scope, experimentId: ids.experimentId });
    expect(written.ok).toBe(true);
    const version = await stub.readEnvironmentVersion(scope);
    const currentKey = configSnapshotKey(scope.appId, scope.environmentId, version);
    expect(await env.CONFIG_STORE.get(currentKey, "json")).toMatchObject({
      runs: [{ id: ids.liveRunId, runNumber: 1 }],
    });
    expect(await env.CONFIG_STORE.get(oldKey)).not.toBeNull();
    await runInDurableObject(stub, (_instance, ctx) => {
      ctx.storage.sql.exec("UPDATE environment_snapshot_retirement SET retire_at = 0");
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await env.CONFIG_STORE.get(oldKey)).toBeNull();
    expect(await env.CONFIG_STORE.get(currentKey)).not.toBeNull();
  });
});

async function seededLiveUpdateContext() {
  const sessionTokenHash = "a".repeat(64);
  const expiresAt = Math.ceil((Date.now() + DEFAULT_SESSION_VALIDITY_MS) / 1_000);
  await env.SESSION_STORE.put(
    `session:${sessionTokenHash}`,
    JSON.stringify({
      userId: USER_ID,
      expiresAt,
      version: 2,
      orgs: [
        {
          orgId: ids.orgId,
          orgSlug: "config-org",
          orgRole: "admin",
          isProvisional: false,
          demoExpiresAt: null,
          apps: [{ appId: ids.appId, appSlug: "config-app", role: "admin" }],
        },
      ],
    }),
  );
  return {
    version: 1 as const,
    sessionTokenHash,
    userId: USER_ID,
    orgId: ids.orgId,
    appId: ids.appId,
    environmentId: ids.environmentId,
    expiresAt,
  };
}

async function waitForMessages(messages: unknown[], count: number): Promise<void> {
  for (let i = 0; i < 20 && messages.length < count; i++) {
    await delay(5);
  }
  expect(messages).toHaveLength(count);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function acceptTestSocket(response: Response): WebSocket {
  const socket = response.webSocket;
  if (!socket) throw new Error("missing WebSocket");
  socket.accept();
  return socket;
}
