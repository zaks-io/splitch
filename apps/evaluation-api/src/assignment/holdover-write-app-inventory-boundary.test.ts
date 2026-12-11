import { describe, expect, it } from "vitest";
import {
  activateAppInventoryIdentityVersion,
  admitAppInventoryAssignment,
  appInventoryStatus,
  beginAppInventoryDeletion,
  cancelAppInventoryDeletion,
  type HoldoverWriteAppInventoryStorage,
} from "./holdover-write-app-inventory";
import { DurableHoldoverWriteAppInventoryClient } from "./holdover-write-app-inventory-client";

const GENERATION_ID = "req-generation-1";

class MemoryInventoryStorage implements HoldoverWriteAppInventoryStorage {
  readonly values = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> {
    return this.values.get(key) as T | undefined;
  }
  async put<T>(key: string, value: T): Promise<void> {
    this.values.set(key, value);
  }
  async delete(key: string): Promise<boolean | undefined> {
    const had = this.values.has(key);
    this.values.delete(key);
    return had;
  }
  async list<T>(options?: { prefix?: string }): Promise<Map<string, T>> {
    const out = new Map<string, T>();
    for (const [key, value] of this.values) {
      if (options?.prefix === undefined || key.startsWith(options.prefix)) {
        out.set(key, value as T);
      }
    }
    return out;
  }
}

describe("holdover write App inventory ordering / resumability", () => {
  it("durably fences old Assignment generations and inventories the admitted writer", async () => {
    const storage = new MemoryInventoryStorage();
    const ref = { idType: "user", targetingKeyHash: "app-v1:hash-1" };

    await expect(admitAppInventoryAssignment(storage, ref, "app-v1")).resolves.toEqual({
      status: "registered",
    });
    await beginAppInventoryDeletion(storage, 1_000);
    await activateAppInventoryIdentityVersion(storage, "app-v2");
    await cancelAppInventoryDeletion(storage);

    expect((await appInventoryStatus(storage)).entities).toEqual([ref]);
    await expect(admitAppInventoryAssignment(storage, ref, "app-v1")).resolves.toEqual({
      status: "stale",
    });
  });

  it("DurableHoldoverWriteAppInventoryClient posts appId with begin-deletion", async () => {
    const bodies: unknown[] = [];
    const client = new DurableHoldoverWriteAppInventoryClient({
      idFromName(name) {
        return name as unknown as DurableObjectId;
      },
      get() {
        return {
          async fetch(_input: RequestInfo | URL, init?: RequestInit) {
            bodies.push(JSON.parse(String(init?.body)));
            return Response.json({
              suppressed: true,
              deletionComplete: false,
              generationId: GENERATION_ID,
              deleteBeforeTsMs: 1_000,
              entities: [],
            });
          },
        };
      },
    });
    await client.beginDeletion("app-A", GENERATION_ID, 1_000);
    expect(bodies).toEqual([
      { appId: "app-A", generationId: GENERATION_ID, deleteBeforeTsMs: 1_000 },
    ]);
  });
});
