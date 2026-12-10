import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeHandlers, pinHarness, pinnedLifetime } from "./config-updates-test-harness";

// Every pinned socket arms a 25s release timer; fake timers keep it out of real time.
beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

/** The pin is released at the window, before the platform cancels the invocation. */
describe("DurableConfigUpdates pin release", () => {
  it("closes the socket and settles the pin once the window elapses", async () => {
    const harness = pinHarness();

    await harness.provider.getFlag("app-A", "env-1", "f");
    const settled = vi.fn();
    void pinnedLifetime(harness.waitUntil, 0).then(settled);

    await vi.advanceTimersByTimeAsync(24_999);
    expect(harness.sockets[0]?.close).not.toHaveBeenCalled();
    expect(settled).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(harness.sockets[0]?.close).toHaveBeenCalledTimes(1);
    expect(harness.sockets[0]?.close).toHaveBeenCalledWith(1000, expect.any(String));
    expect(settled).toHaveBeenCalledTimes(1);
  });

  it("re-subscribes after a release even when the request clock has not reached the window", async () => {
    const harness = pinHarness();

    await harness.provider.getFlag("app-A", "env-1", "f");
    harness.invalidateEnvironment.mockClear();
    harness.toggleOff();
    await vi.advanceTimersByTimeAsync(25_000);

    await expect(harness.provider.getFlag("app-A", "env-1", "f")).resolves.toMatchObject({
      enabled: false,
    });
    expect(harness.fetch).toHaveBeenCalledTimes(2);
    expect(harness.invalidateEnvironment).toHaveBeenCalledWith("app-A", "env-1");
  });

  it("does not close a socket that already closed inside the window", async () => {
    const harness = pinHarness();

    await harness.provider.getFlag("app-A", "env-1", "f");
    for (const handler of closeHandlers(harness.sockets[0])) handler();
    await expect(pinnedLifetime(harness.waitUntil, 0)).resolves.toBeUndefined();

    await vi.advanceTimersByTimeAsync(25_000);
    expect(harness.sockets[0]?.close).not.toHaveBeenCalled();
  });

  it("keeps the replacement socket subscribed when the superseded pin is released", async () => {
    const harness = pinHarness();

    await harness.provider.getFlag("app-A", "env-1", "f");
    await vi.advanceTimersByTimeAsync(10_000);
    harness.advance(25_000);
    await harness.provider.getFlag("app-A", "env-1", "f");
    expect(harness.fetch).toHaveBeenCalledTimes(2);
    harness.invalidateEnvironment.mockClear();

    await vi.advanceTimersByTimeAsync(15_000);
    expect(harness.sockets[0]?.close).toHaveBeenCalledTimes(1);
    expect(harness.sockets[1]?.close).not.toHaveBeenCalled();

    await harness.provider.getFlag("app-A", "env-1", "f");
    expect(harness.fetch).toHaveBeenCalledTimes(2);
    expect(harness.invalidateEnvironment).not.toHaveBeenCalled();
  });
});
