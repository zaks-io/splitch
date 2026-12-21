import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { scheduleRetryableRefresh } from "#lib/live-updates/use-retryable-refresh";

class PageVisibility extends EventTarget {
  visibilityState: DocumentVisibilityState = "visible";

  setVisibility(state: DocumentVisibilityState): void {
    this.visibilityState = state;
    this.dispatchEvent(new Event("visibilitychange"));
  }
}

let page: PageVisibility;
beforeEach(() => {
  page = new PageVisibility();
  vi.stubGlobal("document", page);
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function deferred() {
  let resolve: () => void = () => {
    throw new Error("Deferred promise was not initialized");
  };
  const promise = new Promise<void>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

it("retries at the five specified delays, then stops", async () => {
  const refresh = vi.fn(async () => {});
  const stop = scheduleRetryableRefresh(true, refresh);
  let attempts = 0;
  for (const delay of [2_000, 4_000, 8_000, 15_000, 30_000]) {
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(refresh).toHaveBeenCalledTimes(attempts);
    await vi.advanceTimersByTimeAsync(1);
    attempts += 1;
    expect(refresh).toHaveBeenCalledTimes(attempts);
  }
  await vi.advanceTimersByTimeAsync(60_000);
  expect(refresh).toHaveBeenCalledTimes(5);
  stop?.();
});

it("pauses while hidden and resumes at the next retry delay", async () => {
  const refresh = vi.fn(async () => {});
  page.setVisibility("hidden");
  const stop = scheduleRetryableRefresh(true, refresh);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(refresh).not.toHaveBeenCalled();

  page.setVisibility("visible");
  await vi.advanceTimersByTimeAsync(2_000);
  expect(refresh).toHaveBeenCalledTimes(1);
  page.setVisibility("hidden");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(refresh).toHaveBeenCalledTimes(1);

  page.setVisibility("visible");
  await vi.advanceTimersByTimeAsync(3_999);
  expect(refresh).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(refresh).toHaveBeenCalledTimes(2);
  stop?.();
});

it("stops when the route clears the retryable state during an invalidation", async () => {
  const pending = deferred();
  const refresh = vi.fn(() => pending.promise);
  const stop = scheduleRetryableRefresh(true, refresh);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(refresh).toHaveBeenCalledTimes(1);

  stop?.();
  pending.resolve();
  scheduleRetryableRefresh(false, refresh);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(refresh).toHaveBeenCalledTimes(1);
});

it("waits for a manual refresh before restarting at the first retry delay", async () => {
  const refresh = vi.fn(async () => {});
  const stop = scheduleRetryableRefresh(true, refresh);
  await vi.advanceTimersByTimeAsync(6_000);
  expect(refresh).toHaveBeenCalledTimes(2);
  stop?.();

  const manual = deferred();
  const stopRestarted = scheduleRetryableRefresh(true, refresh, manual.promise);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(refresh).toHaveBeenCalledTimes(2);
  manual.resolve();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(refresh).toHaveBeenCalledTimes(3);
  stopRestarted?.();
});
