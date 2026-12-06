import { assignmentKey } from "@splitch/contracts";
import { computeTargetingKeyHash, makeDerivedSaltStore } from "@splitch/privacy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serializeAssignmentValue } from "./assignment-store";
import {
  basePut,
  MapStorage,
  RAW_TARGETING_KEY,
  RecordingKv,
  StaticSaltStore,
} from "./assignment-store-test-fixtures";
import { AssignmentStoreWriter } from "./assignment-store-writer";
import { InMemoryAssignmentStore } from "./in-memory-assignment-store";

describe("InMemoryAssignmentStore", () => {
  it("serializes concurrent puts to the same assignment key to one winner", async () => {
    const store = new InMemoryAssignmentStore(new StaticSaltStore());

    const results = await Promise.all([
      store.put({ ...basePut, runId: "run-a", variant: "control" }),
      store.put({ ...basePut, runId: "run-b", variant: "treatment" }),
    ]);
    const holdovers = await store.getAll(basePut);

    expect(results.map((result) => result.status).sort()).toEqual(["existing", "stored"]);
    expect(holdovers.size).toBe(1);
    expect(["control", "treatment"]).toContain(holdovers.get("exp-checkout")?.variant);
    expect(store.entityKeyNames.join("|")).not.toContain(RAW_TARGETING_KEY);
    expect(store.writerObjectNames.join("|")).not.toContain(RAW_TARGETING_KEY);
    expect(store.policyCalls).toEqual([]);
  });

  it("makes a second put for an existing key a no-op", async () => {
    const store = new InMemoryAssignmentStore(new StaticSaltStore());

    await store.put(basePut);
    const second = await store.put({ ...basePut, runId: "run-2", variant: "treatment" });
    const holdovers = await store.getAll(basePut);

    expect(second).toEqual({
      status: "existing",
      assignment: { runId: "run-1", variant: "control" },
    });
    expect(holdovers.get("exp-checkout")).toEqual({ runId: "run-1", variant: "control" });
    expect(store.policyCalls).toEqual([]);
  });

  it("does not inspect runId or variant to decide whether a key exists", async () => {
    const store = new InMemoryAssignmentStore(new StaticSaltStore());

    await store.put(basePut);
    const second = await store.put({ ...basePut, runId: "run-new", variant: "treatment" });

    expect(second).toEqual({
      status: "existing",
      assignment: { runId: "run-1", variant: "control" },
    });
    expect(store.policyCalls).toEqual([]);
  });

  it("keeps a retained local-v1 holdover visible after the App identity epoch starts", async () => {
    const saltStore = makeDerivedSaltStore({ rootSecret: "test-root-secret-do-not-use" });
    const store = new InMemoryAssignmentStore(saltStore);
    const historicalHash = await computeTargetingKeyHash(saltStore, {
      appId: basePut.appId,
      idType: basePut.idType,
      targetingKey: basePut.targetingKey,
      keyVersion: "local-v1",
    });

    await store.putHashed({
      appId: basePut.appId,
      experimentId: "exp-checkout",
      idType: basePut.idType,
      targetingKeyHash: historicalHash,
      runId: "run-old",
      variant: "control",
    });
    const holdovers = await store.getAll(basePut);

    expect(holdovers).toEqual(
      new Map([["exp-checkout", { runId: "run-old", variant: "control" }]]),
    );
    expect(store.entityKeyNames.join("|")).not.toContain(RAW_TARGETING_KEY);
  });
});

describe("InMemoryAssignmentStore retained epochs", () => {
  it("returns current A plus retained B and writes new C only to the active epoch", async () => {
    const saltStore = makeDerivedSaltStore({ rootSecret: "test-root-secret-do-not-use" });
    const store = new InMemoryAssignmentStore(saltStore);
    const historicalHash = await computeTargetingKeyHash(saltStore, {
      appId: basePut.appId,
      idType: basePut.idType,
      targetingKey: basePut.targetingKey,
      keyVersion: "local-v1",
    });
    const currentHash = await computeTargetingKeyHash(saltStore, {
      appId: basePut.appId,
      idType: basePut.idType,
      targetingKey: basePut.targetingKey,
    });

    await store.putHashed({
      appId: basePut.appId,
      experimentId: "exp-retained",
      idType: basePut.idType,
      targetingKeyHash: historicalHash,
      runId: "run-old",
      variant: "control",
    });
    await store.putHashed({
      appId: basePut.appId,
      experimentId: "exp-current",
      idType: basePut.idType,
      targetingKeyHash: currentHash,
      runId: "run-now",
      variant: "treatment",
    });

    const holdovers = await store.getAll(basePut);
    expect(holdovers).toEqual(
      new Map([
        ["exp-retained", { runId: "run-old", variant: "control" }],
        ["exp-current", { runId: "run-now", variant: "treatment" }],
      ]),
    );

    const replayed = await store.put({
      ...basePut,
      experimentId: "exp-retained",
      runId: "run-should-not-win",
      variant: "treatment",
    });
    expect(replayed).toEqual({
      status: "existing",
      assignment: { runId: "run-old", variant: "control" },
    });

    const created = await store.put({
      ...basePut,
      experimentId: "exp-new",
      runId: "run-new",
      variant: "on",
    });
    expect(created).toEqual({
      status: "stored",
      assignment: { runId: "run-new", variant: "on" },
    });
    expect(store.entityKeyNames.at(-1)).toBe(
      assignmentKey(basePut.appId, basePut.idType, currentHash),
    );
    expect(store.writerObjectNames.at(-1)).toContain(currentHash);
  });

  it("fails loud when retained epoch maps conflict for one Experiment", async () => {
    const saltStore = makeDerivedSaltStore({ rootSecret: "test-root-secret-do-not-use" });
    const store = new InMemoryAssignmentStore(saltStore);
    const historicalHash = await computeTargetingKeyHash(saltStore, {
      appId: basePut.appId,
      idType: basePut.idType,
      targetingKey: basePut.targetingKey,
      keyVersion: "local-v1",
    });
    const currentHash = await computeTargetingKeyHash(saltStore, {
      appId: basePut.appId,
      idType: basePut.idType,
      targetingKey: basePut.targetingKey,
    });
    await store.putHashed({
      appId: basePut.appId,
      experimentId: "exp-checkout",
      idType: basePut.idType,
      targetingKeyHash: historicalHash,
      runId: "run-old",
      variant: "control",
    });
    await store.putHashed({
      appId: basePut.appId,
      experimentId: "exp-checkout",
      idType: basePut.idType,
      targetingKeyHash: currentHash,
      runId: "run-new",
      variant: "treatment",
    });
    await expect(store.getAll(basePut)).rejects.toThrow(
      /Conflicting Assignment for Experiment "exp-checkout"/,
    );
  });
});

describe("AssignmentStoreWriter", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function makeWriter(storage: MapStorage, kv: RecordingKv) {
    return new AssignmentStoreWriter(
      storage,
      kv,
      (run) => run(),
      async (retryAt) => {
        vi.setSystemTime(retryAt);
      },
    );
  }

  it("rejects stale retries after deletion and accepts post-cutoff assignments", async () => {
    const kv = new RecordingKv();
    const writer = makeWriter(new MapStorage(), kv);
    const input = { ...basePut, targetingKeyHash: "v1:hash-deleted" };
    await writer.put(input);

    await expect(
      writer.deleteEntity(
        { appId: input.appId, idType: input.idType, targetingKeyHash: input.targetingKeyHash },
        1_000,
      ),
    ).resolves.toBe("assignment-do-cutoff-tombstone-v2");
    await expect(writer.put(input)).rejects.toThrow(/predates Entity deletion cutoff/);
    await expect(
      writer.put({ ...input, experimentId: "exp-after", sourceCreatedAtMs: 1_001 }),
    ).resolves.toMatchObject({ status: "stored" });
    expect(
      JSON.parse(kv.raw(assignmentKey("app-A", "user", "v1:hash-deleted")) as string).data,
    ).toEqual({ "exp-after": { runId: "run-1", variant: "control" } });
  });

  it("write-through merges the stored winner into the Entity KV value before put returns", async () => {
    const kv = new RecordingKv();
    const writer = makeWriter(new MapStorage(), kv);

    await expect(writer.put({ ...basePut, targetingKeyHash: "v1:hash-a" })).resolves.toMatchObject({
      status: "stored",
      assignment: { runId: "run-1", variant: "control" },
    });

    const raw = kv.raw(assignmentKey("app-A", "user", "v1:hash-a"));
    expect(raw).toBeDefined();
    expect(JSON.parse(raw as string).data).toEqual({
      "exp-checkout": { runId: "run-1", variant: "control" },
    });
  });

  it("preserves a KV-only holdover after preparation when publishing a later Run and a sibling Experiment", async () => {
    const targetingKeyHash = "v1:historical";
    const key = assignmentKey(basePut.appId, basePut.idType, targetingKeyHash);
    const historical = { runId: "prior-run", variant: "treatment" };
    const kv = new RecordingKv().putRaw(
      key,
      serializeAssignmentValue({ [basePut.experimentId]: historical }),
    );
    const writer = makeWriter(new MapStorage(), kv);

    await writer.importLegacy(
      { ...basePut, targetingKeyHash },
      { [basePut.experimentId]: historical },
    );
    await expect(writer.put({ ...basePut, targetingKeyHash })).resolves.toEqual({
      status: "existing",
      assignment: historical,
    });
    await writer.put({ ...basePut, targetingKeyHash, experimentId: "sibling" });

    expect(JSON.parse(kv.raw(key) as string).data).toEqual({
      [basePut.experimentId]: historical,
      sibling: { runId: basePut.runId, variant: basePut.variant },
    });
  });

  it("keeps per-experiment winners under one per-entity writer", async () => {
    // The writer DO is per ENTITY; the same instance serializes first-touch
    // puts for different Experiments without clobbering the shared KV blob.
    const kv = new RecordingKv();
    const writer = makeWriter(new MapStorage(), kv);

    await writer.put({ ...basePut, targetingKeyHash: "v1:hash-a" });
    await writer.put({
      ...basePut,
      targetingKeyHash: "v1:hash-a",
      experimentId: "exp-search",
      runId: "run-9",
      variant: "treatment",
    });

    expect(JSON.parse(kv.raw(assignmentKey("app-A", "user", "v1:hash-a")) as string).data).toEqual({
      "exp-checkout": { runId: "run-1", variant: "control" },
      "exp-search": { runId: "run-9", variant: "treatment" },
    });
  });

  it("leaves a rejected DO-only winner after KV failure for namespace retirement", async () => {
    const key = assignmentKey("app-A", "user", "v1:hash-a");
    const kv = new RecordingKv({ failPuts: true });
    const storage = new MapStorage();
    const writer = makeWriter(storage, kv);

    // First put: DO storage commits, awaited KV write-through fails — put rejects
    // so callers (outbox) own retry instead of treating HTTP 200 as KV-complete.
    await expect(writer.put({ ...basePut, targetingKeyHash: "v1:hash-a" })).rejects.toThrow(
      "forced KV put failure",
    );
    expect(kv.raw(key)).toBeUndefined();
    expect(await storage.get("assignment:exp-checkout")).toMatchObject({
      targetingKeyHash: "v1:hash-a",
    });
    await expect(writer.exportEntity()).resolves.toEqual({
      assignments: { "exp-checkout": { runId: "run-1", variant: "control" } },
      tombstoned: false,
      proof: "assignment-do-winners-exported-v1",
    });

    // V2 self-heals this ordinary retry. The deploy-time V1 class retirement
    // covers the pre-inventory legacy instance when no retry arrives.
    kv.failPuts = false;
    await expect(writer.put({ ...basePut, targetingKeyHash: "v1:hash-a" })).resolves.toMatchObject({
      status: "existing",
    });
    expect(JSON.parse(kv.raw(key) as string).data).toEqual({
      "exp-checkout": { runId: "run-1", variant: "control" },
    });
  });

  it("does not corrupt existing KV when awaited write-through fails", async () => {
    const key = assignmentKey("app-A", "user", "v1:hash-a");
    const kv = new RecordingKv({ failPuts: true }).putRaw(
      key,
      serializeAssignmentValue({ "exp-old": { runId: "run-old", variant: "old" } }),
    );
    const writer = makeWriter(new MapStorage(), kv);

    await expect(writer.put({ ...basePut, targetingKeyHash: "v1:hash-a" })).rejects.toThrow(
      "forced KV put failure",
    );

    expect(JSON.parse(kv.raw(key) as string).data).toEqual({
      "exp-old": { runId: "run-old", variant: "old" },
    });
  });
});
