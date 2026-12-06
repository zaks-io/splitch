import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { waitForAppIdentityTrafficLeases } from "../src/config-store-app-identity";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Config Store App identity traffic leases", () => {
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
  it("holds a reset until the last issued traffic lease expires", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-02T12:00:00.000Z"));
    const deleteLease = vi.fn(async () => true);
    const ctx = {
      storage: {
        get: async () => Date.now() + 1_000,
        delete: deleteLease,
      },
    } as unknown as DurableObjectState;

    const waiting = waitForAppIdentityTrafficLeases(ctx);
    await vi.advanceTimersByTimeAsync(999);
    expect(deleteLease).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(deleteLease).toHaveBeenCalledWith("app-identity-traffic-lease-expires-at");
  });
});
