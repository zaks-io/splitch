import { type ConfigSnapshot, configSnapshotKey } from "@splitch/contracts";
import { describe, expect, it, vi } from "vitest";
import { ofrepInit } from "../ofrep/public-shapes";
import {
  APP_ID,
  CLIENT_KEY,
  ENVIRONMENT_ID,
  evaluateAllRouteInit,
  FLAG_KEY,
  makeSdkRouteHarness,
  sdkRouteInit,
} from "../sdk-route-test-fixtures";
import { deferred, TestSocket, upgrade } from "./config-update-test-fixtures";
import { DurableConfigUpdates } from "./config-updates";
import { EnvironmentSnapshotProvider } from "./environment-snapshot-provider";
import { FakeKv } from "./fake-kv";
import { flagConfigKV } from "./fixtures";
import type { Provider } from "./provider";

const keyFor = (version: number) => configSnapshotKey(APP_ID, ENVIRONMENT_ID, version);
const flag = flagConfigKV({ key: FLAG_KEY, experimentId: null, enabled: false });

it("times a cold snapshot miss from its first valid handshake", async () => {
  const h = harness();
  h.setVersion(2);
  await expect(h.read()).rejects.toMatchObject({ resolutionReason: "STALE" });
  expect(h.breach).not.toHaveBeenCalled();
  h.advance(5_000);
  await expect(h.read()).rejects.toMatchObject({ resolutionReason: "STALE" });
  expect(h.breach).toHaveBeenCalledExactlyOnceWith({
    appId: APP_ID,
    environmentId: ENVIRONMENT_ID,
    announcedVersion: 2,
    servedVersion: 0,
    elapsedMs: 5_000,
  });
});

describe("Environment snapshots", () => {
  it("keeps an unchanged re-pin warm and coalesces a changed version's KV miss", async () => {
    const h = harness();
    await h.read();
    h.advance(25_000);
    await h.read();
    expect(h.fetch).toHaveBeenCalledTimes(2);
    expect(h.kv.getCalls).toEqual([keyFor(1)]);
    expect(h.recover).not.toHaveBeenCalled();

    h.setVersion(2);
    h.advance(25_000);
    h.recover.mockResolvedValue(bytes(snapshot(2, [{ ...flag, enabled: true }])));
    const results = await Promise.all(Array.from({ length: 40 }, () => h.read()));
    expect(results.every((result) => result.enabled)).toBe(true);
    expect(h.kv.getCalls).toEqual([keyFor(1), keyFor(2)]);
    expect(h.recover).toHaveBeenCalledExactlyOnceWith({
      appId: APP_ID,
      environmentId: ENVIRONMENT_ID,
      version: 2,
    });
  });

  it("fails STALE on an older payload and emits the existing breach after five seconds", async () => {
    const h = harness();
    await h.read();
    h.sockets.at(-1)?.nudge(2);
    h.kv.putRaw(keyFor(2), JSON.stringify(snapshot(1)));
    await expect(h.read()).rejects.toMatchObject({
      errorCode: "SERVICE_UNAVAILABLE",
      resolutionReason: "STALE",
    });
    expect(h.breach).not.toHaveBeenCalled();
    h.advance(5_000);
    await expect(h.read()).rejects.toMatchObject({ resolutionReason: "STALE" });
    expect(h.breach).toHaveBeenCalledExactlyOnceWith({
      appId: APP_ID,
      environmentId: ENVIRONMENT_ID,
      announcedVersion: 2,
      servedVersion: 1,
      elapsedMs: 5_000,
    });
  });

  it("discards a load that started before a newer announcement", async () => {
    const h = harness();
    await h.read();
    h.sockets.at(-1)?.nudge(2);
    const pending = deferred<ArrayBuffer>();
    h.recover.mockReturnValue(pending.promise);
    const read = h.read();
    await vi.waitFor(() => expect(h.recover).toHaveBeenCalledTimes(1));
    h.kv.putRaw(keyFor(3), JSON.stringify(snapshot(3, [{ ...flag, enabled: true }])));
    h.sockets.at(-1)?.nudge(3);
    pending.resolve(bytes(snapshot(2)));
    await expect(read).resolves.toMatchObject({ enabled: true });
  });

  it("fails loud with an old Config Store and never falls back to per-Flag projections", async () => {
    const h = harness();
    h.fetch.mockResolvedValue(upgrade(new TestSocket(), null));
    await expect(h.read()).rejects.toMatchObject({
      errorCode: "SERVICE_UNAVAILABLE",
      resolutionReason: "ERROR",
    });
    expect(h.kv.getCalls).toEqual([]);
    expect(h.poll).not.toHaveBeenCalled();
  });

  it("serves 1,000 warm requests per route without KV, Config Store, or D1 calls", async () => {
    const h = harness();
    const d1 = { prepare: vi.fn(), batch: vi.fn() };
    const unexpectedColdRead = () => {
      d1.prepare();
      throw new Error("unexpected D1 read");
    };
    h.poll.mockImplementation(unexpectedColdRead);
    h.recover.mockImplementation(unexpectedColdRead);
    const app = await routeHarness(h.request);
    const requests = [
      ["/api/sdk/evaluate", sdkRouteInit(CLIENT_KEY)],
      ["/api/sdk/verify", sdkRouteInit(CLIENT_KEY)],
      ["/api/sdk/evaluate-all", evaluateAllRouteInit(CLIENT_KEY)],
      ["/ofrep/v1/evaluate/flags", ofrepInit(CLIENT_KEY)],
    ] as const;
    for (const [path, init] of requests) {
      expect((await app(path, init)).status).toBe(200);
      for (let i = 1; i < 1_000; i++) {
        const response = await app(path, init);
        if (response.status !== 200) throw new Error(`${path}: ${response.status}`);
      }
    }
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(h.kv.getCalls).toEqual([keyFor(1)]);
    expect(h.list).not.toHaveBeenCalled();
    expect(h.poll).not.toHaveBeenCalled();
    expect(h.recover).not.toHaveBeenCalled();
    expect(d1.prepare).not.toHaveBeenCalled();
    expect(d1.batch).not.toHaveBeenCalled();
  }, 30_000);

  it("discovers a new Flag from the nudge and reports an unresolvable Flag per entry", async () => {
    const h = harness();
    const app = await routeHarness(h.request);
    const bulk = "/api/sdk/evaluate-all";
    const first = await app(bulk, evaluateAllRouteInit(CLIENT_KEY));
    expect(first.status).toBe(200);
    expect(
      Object.keys(((await first.json()) as { evaluations: Record<string, unknown> }).evaluations),
    ).toEqual([FLAG_KEY]);
    h.kv.putRaw(
      keyFor(2),
      JSON.stringify(
        snapshot(2, [
          flag,
          { ...flag, id: "flag-new", key: "new-flag", defaultVariantId: "missing" },
        ]),
      ),
    );
    h.sockets.at(-1)?.nudge(2);
    const current = await app(bulk, evaluateAllRouteInit(CLIENT_KEY));
    expect(current.status).toBe(200);
    expect(await current.json()).toMatchObject({
      evaluations: {
        [FLAG_KEY]: { errorCode: null },
        "new-flag": { reason: "ERROR", errorCode: "INTERNAL_SERVER_ERROR" },
      },
    });
    const ofrep = await app("/ofrep/v1/evaluate/flags", ofrepInit(CLIENT_KEY));
    expect(ofrep.status).toBe(200);
    expect(await ofrep.json()).toMatchObject({
      flags: [{ key: FLAG_KEY }, { key: "new-flag", errorCode: "GENERAL" }],
    });
    expect(h.list).not.toHaveBeenCalled();
  });
});

function snapshot(version: number, flags = [flag]): ConfigSnapshot {
  return {
    schemaVersion: 1,
    appId: APP_ID,
    environmentId: ENVIRONMENT_ID,
    environmentVersion: version,
    flags,
    experiments: [],
    runs: [],
  };
}

function bytes(value: ConfigSnapshot): ArrayBuffer {
  return new TextEncoder().encode(JSON.stringify(value)).buffer;
}

function harness() {
  let now = 50_000;
  let version = 1;
  const sockets: TestSocket[] = [];
  const fetch = vi.fn(async () => {
    const socket = new TestSocket();
    sockets.push(socket);
    return upgrade(socket, String(version));
  });
  const poll = vi.fn(async () => version);
  const recover = vi.fn<(...args: unknown[]) => Promise<ArrayBuffer | null>>(async () => null);
  const breach = vi.fn();
  const kv = new FakeKv().putRaw(keyFor(1), JSON.stringify(snapshot(1)));
  const list = vi.spyOn(kv, "list");
  const updates = new DurableConfigUpdates(
    {
      getByName: () => ({ fetch, readEnvironmentVersion: poll, readEnvironmentSnapshot: recover }),
    },
    { error: vi.fn() },
    () => now,
  );
  const cache = new EnvironmentSnapshotProvider(kv, updates, () => now);
  const request = () => cache.forRequest(breach);
  return {
    request,
    fetch,
    poll,
    recover,
    breach,
    kv,
    list,
    sockets,
    read: () => request().getFlag(APP_ID, ENVIRONMENT_ID, FLAG_KEY),
    advance: (ms: number) => {
      now += ms;
    },
    setVersion: (next: number) => {
      version = next;
    },
  };
}

async function routeHarness(request: () => Provider) {
  let provider = request();
  const { app } = await makeSdkRouteHarness({
    provider: {
      getFlag: (...args) => provider.getFlag(...args),
      getFlags: (...args) => provider.getFlags(...args),
      getFlagInventory: (...args) => {
        if (!provider.getFlagInventory) throw new Error("missing Flag inventory");
        return provider.getFlagInventory(...args);
      },
      getExperiment: (...args) => provider.getExperiment(...args),
    },
  });
  return (path: string, init: RequestInit) => {
    provider = request();
    return app.request(path, init);
  };
}
