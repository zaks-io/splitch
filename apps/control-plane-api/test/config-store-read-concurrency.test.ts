import { envScope } from "@splitch/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startSeededExperiment } from "../src/config-store-fixture-data";
import type { Harness } from "../src/config-store-harness-core";
import { ids } from "../src/config-store-harness-core";
import { buildSnapshotFromD1 } from "../src/config-store-snapshot-build";
import { makePoolHarness as makeHarness } from "./config-store-pool-harness";

let h: Harness;

beforeEach(async () => {
  h = await makeHarness();
});

afterEach(async () => {
  await h.dispose();
});

describe("config store snapshot reads", () => {
  it("resolves targeting rules and the live Run concurrently", async () => {
    await startSeededExperiment(h.d1);
    const segmentReadStarted = deferred<void>();
    const releaseSegmentRead = deferred<void>();
    const originalSegmentRead = h.repo.flags.listSegmentsByIds.bind(h.repo.flags);
    vi.spyOn(h.repo.flags, "listSegmentsByIds").mockImplementation(async (...args) => {
      segmentReadStarted.resolve();
      await releaseSegmentRead.promise;
      return originalSegmentRead(...args);
    });
    const getRun = vi.spyOn(h.repo.experiments, "getRun");

    const snapshot = buildSnapshotFromD1(
      h.repo,
      envScope(ids.appId, ids.environmentId),
      ids.flagId,
    );
    await segmentReadStarted.promise;

    expect(getRun).toHaveBeenCalledWith(envScope(ids.appId, ids.environmentId), ids.liveRunId);

    releaseSegmentRead.resolve();
    await expect(snapshot).resolves.toMatchObject({ run: { id: ids.liveRunId } });
  });
});

function deferred<T>() {
  let resolvePromise: ((value: T | PromiseLike<T>) => void) | undefined;
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  if (!resolvePromise) throw new Error("deferred promise was not initialized");
  return { promise, resolve: resolvePromise };
}
