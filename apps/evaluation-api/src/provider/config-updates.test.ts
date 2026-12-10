import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DurableConfigUpdates } from "./config-updates";
import {
  closeHandlers,
  deferred,
  fakeSocket,
  pinHarness,
  refusedResponse,
  snapshot,
  upgradeResponse,
} from "./config-updates-test-harness";
import { FakeKv } from "./fake-kv";
import { KvProvider } from "./kv-provider";

// Every pinned socket arms a 25s release timer; fake timers keep it out of real time.
beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("DurableConfigUpdates", () => {
  it("shares one in-flight connect across concurrent Flag reads", async () => {
    const connection = deferred<Response>();
    const socket = fakeSocket();
    const fetch = vi.fn(() => connection.promise);
    const readFlagConfigForEvaluation = vi.fn(async () => snapshot());
    const updates = new DurableConfigUpdates({
      getByName: () => ({ fetch, readFlagConfigForEvaluation }),
    });
    const kv = new FakeKv();
    const provider = new KvProvider(kv, { configUpdates: updates });

    const reads = Array.from({ length: 8 }, () => provider.getFlag("app-A", "env-1", "f"));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    connection.resolve(upgradeResponse(socket));

    await expect(Promise.all(reads)).resolves.toEqual(
      Array.from({ length: 8 }, () => expect.objectContaining({ flagKey: "f" })),
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(socket.accept).toHaveBeenCalledTimes(1);
    expect(kv.getCalls).toHaveLength(0);
  });

  it("rejects loudly when the shared connect genuinely fails", async () => {
    const fetch = vi.fn(async () => refusedResponse());
    const updates = new DurableConfigUpdates({
      getByName: () => ({ fetch, readFlagConfigForEvaluation: async () => snapshot() }),
    });
    const provider = new KvProvider(new FakeKv(), { configUpdates: updates });

    const results = await Promise.allSettled(
      Array.from({ length: 4 }, () => provider.getFlag("app-A", "env-1", "f")),
    );

    expect(results).toEqual(
      Array.from({ length: 4 }, () => ({
        status: "rejected",
        reason: expect.objectContaining({
          errorCode: "SERVICE_UNAVAILABLE",
          resolutionReason: "ERROR",
        }),
      })),
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("pins the open socket with waitUntil until close", async () => {
    const socket = fakeSocket();
    const waitUntil = vi.fn();
    const updates = new DurableConfigUpdates({
      getByName: () => ({
        fetch: async () => upgradeResponse(socket),
        readFlagConfigForEvaluation: async () => snapshot(),
      }),
    });
    updates.setWaitUntil(waitUntil);
    const provider = new KvProvider(new FakeKv(), { configUpdates: updates });

    await provider.getFlag("app-A", "env-1", "f");

    expect(waitUntil).toHaveBeenCalledTimes(1);
    const lifetime = waitUntil.mock.calls[0]?.[0] as Promise<unknown>;
    expect(lifetime).toBeInstanceOf(Promise);
    const handlers = closeHandlers(socket);
    expect(handlers.length).toBeGreaterThan(0);
    for (const handler of handlers) handler();
    await expect(lifetime).resolves.toBeUndefined();
  });
});

/** The 25s pin window: an open socket stops counting as a live socket. */
describe("DurableConfigUpdates pin window", () => {
  it("re-subscribes and drops the Environment cache once the pin outlives the waitUntil window", async () => {
    const harness = pinHarness();

    await expect(harness.provider.getFlag("app-A", "env-1", "f")).resolves.toMatchObject({
      enabled: true,
    });
    harness.invalidateEnvironment.mockClear();
    harness.toggleOff();
    harness.advance(25_000);

    await expect(harness.provider.getFlag("app-A", "env-1", "f")).resolves.toMatchObject({
      enabled: false,
    });
    expect(harness.fetch).toHaveBeenCalledTimes(2);
    expect(harness.waitUntil).toHaveBeenCalledTimes(2);
    expect(harness.invalidateEnvironment).toHaveBeenCalledWith("app-A", "env-1");
    expect(harness.readFlagConfigForEvaluation).toHaveBeenCalledTimes(2);
  });

  it("keeps serving the cache while the pin is still inside the waitUntil window", async () => {
    const harness = pinHarness();

    await harness.provider.getFlag("app-A", "env-1", "f");
    harness.invalidateEnvironment.mockClear();
    harness.toggleOff();
    harness.advance(24_999);

    await expect(harness.provider.getFlag("app-A", "env-1", "f")).resolves.toMatchObject({
      enabled: true,
    });
    expect(harness.fetch).toHaveBeenCalledTimes(1);
    expect(harness.invalidateEnvironment).not.toHaveBeenCalled();
    expect(harness.readFlagConfigForEvaluation).toHaveBeenCalledTimes(1);
  });

  it("serves the authoritative read and logs when the re-subscribe fails", async () => {
    const harness = pinHarness();

    await harness.provider.getFlag("app-A", "env-1", "f");
    harness.invalidateEnvironment.mockClear();
    harness.toggleOff();
    harness.refuseConnects(1);
    harness.advance(25_000);

    await expect(harness.provider.getFlag("app-A", "env-1", "f")).resolves.toMatchObject({
      enabled: false,
    });
    expect(harness.logger.error).toHaveBeenCalledWith(
      "evaluation_config_resubscribe_failed",
      expect.objectContaining({ appId: "app-A", environmentId: "env-1" }),
    );
    expect(harness.invalidateEnvironment).toHaveBeenCalledWith("app-A", "env-1");
  });

  it("keeps degrading gracefully for every request of a Config Store outage", async () => {
    const harness = pinHarness();

    await harness.provider.getFlag("app-A", "env-1", "f");
    harness.toggleOff();
    harness.refuseConnects(2);
    harness.advance(25_000);

    await expect(harness.provider.getFlag("app-A", "env-1", "f")).resolves.toMatchObject({
      enabled: false,
    });
    // The second request of the same outage must not start failing loud just
    // because the first one already cleared `connected`.
    await expect(harness.provider.getFlag("app-A", "env-1", "f")).resolves.toMatchObject({
      enabled: false,
    });
    expect(harness.logger.error).toHaveBeenCalledTimes(2);
    expect(harness.readFlagConfigForEvaluation).toHaveBeenCalledTimes(3);
  });

  it("fulfils every concurrent read of a Config Store outage", async () => {
    const harness = pinHarness();

    await harness.provider.getFlag("app-A", "env-1", "f");
    harness.toggleOff();
    harness.refuseConnects(3);
    harness.advance(25_000);

    // Siblings share the owner's in-flight connect, so they have to share its
    // degrade too instead of getting the rejection handed straight back.
    const reads = await Promise.allSettled(
      Array.from({ length: 3 }, () => harness.provider.getFlag("app-A", "env-1", "f")),
    );

    expect(reads).toEqual(
      Array.from({ length: 3 }, () => ({
        status: "fulfilled",
        value: expect.objectContaining({ enabled: false }),
      })),
    );
    expect(harness.fetch).toHaveBeenCalledTimes(2);
    expect(harness.logger.error).toHaveBeenCalledTimes(3);
  });

  it("re-subscribes when the live socket closes inside the pin window", async () => {
    const harness = pinHarness();

    await harness.provider.getFlag("app-A", "env-1", "f");
    harness.invalidateEnvironment.mockClear();
    for (const handler of closeHandlers(harness.sockets[0])) handler();
    harness.toggleOff();

    await expect(harness.provider.getFlag("app-A", "env-1", "f")).resolves.toMatchObject({
      enabled: false,
    });
    expect(harness.fetch).toHaveBeenCalledTimes(2);
    expect(harness.waitUntil).toHaveBeenCalledTimes(2);
    expect(harness.invalidateEnvironment).toHaveBeenCalledWith("app-A", "env-1");
  });

  it("logs the re-pin so a healthy isolate is observable", async () => {
    const harness = pinHarness();

    await harness.provider.getFlag("app-A", "env-1", "f");
    expect(harness.logger.info).not.toHaveBeenCalled();
    harness.advance(25_000);
    await harness.provider.getFlag("app-A", "env-1", "f");

    expect(harness.logger.info).toHaveBeenCalledWith("evaluation_config_resubscribed", {
      appId: "app-A",
      environmentId: "env-1",
      pinAgeMs: 25_000,
    });
  });

  it("ignores a close from the socket the re-subscribe replaced", async () => {
    const harness = pinHarness();

    await harness.provider.getFlag("app-A", "env-1", "f");
    harness.advance(25_000);
    await harness.provider.getFlag("app-A", "env-1", "f");
    expect(harness.fetch).toHaveBeenCalledTimes(2);
    harness.invalidateEnvironment.mockClear();

    // The superseded socket closes after its replacement connected.
    for (const handler of closeHandlers(harness.sockets[0])) handler();
    await harness.provider.getFlag("app-A", "env-1", "f");

    expect(harness.fetch).toHaveBeenCalledTimes(2);
    expect(harness.invalidateEnvironment).not.toHaveBeenCalled();
  });
});
