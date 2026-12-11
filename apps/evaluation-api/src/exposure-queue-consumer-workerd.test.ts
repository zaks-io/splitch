import { exposureQueueBinding, shardedExposureEnvelope } from "@splitch/contracts";
import { expect, it, vi } from "vitest";
import { exposureQueueWorkers } from "./exposure-queue-workerd-fixture";
import { signal } from "./first-touch-test-fixtures";
import { APP_ID } from "./sdk-route-test-fixtures";

it("holds an App batch permit through Tinybird append and suppresses old-generation redelivery after reset", async () => {
  const entered = signal();
  const release = signal();
  const calls: string[] = [];
  let appends = 0;
  const runtime = await exposureQueueWorkers({
    async observe(event) {
      calls.push(event);
      return new Response(null, { status: 204 });
    },
    async append() {
      appends += 1;
      entered.resolve();
      await release.promise;
      return Response.json({ successful_rows: 2, quarantined_rows: 0 });
    },
  });
  try {
    const namespace = await runtime.getDurableObjectNamespace("ENTITY_METRIC_PRIVACY", "ingest");
    const app = namespace.get(namespace.idFromName(`${APP_ID}:app-identity-inventory`));
    const post = (path: string, body: object) =>
      app.fetch(`https://entity-privacy.local/${path}`, {
        method: "POST",
        body: JSON.stringify(body),
      });
    const queue = await runtime.getQueueProducer(exposureQueueBinding(0), "evaluation");
    const rows = ["1", "2"].map(exposureMessage);
    await queue.sendBatch(rows.map((body) => ({ body })));
    await entered.promise;
    expect(calls.filter((call) => call === "/privacy/admit-exposure-batch")).toHaveLength(1);
    expect(calls.filter((call) => call === "/privacy/admit-row")).toHaveLength(2);
    const reset = { appId: APP_ID, resetId: "reset-exposure-batch", currentVersion: "v1" };
    expect((await post("reset-app", reset)).status).toBe(409);
    release.resolve();
    await vi.waitFor(async () => {
      expect((await post("reset-app", reset)).status).toBe(200);
    });
    expect(
      (await post("complete-reset", { resetId: reset.resetId, nextVersion: "v2" })).status,
    ).toBe(200);
    await queue.sendBatch(rows.map((body) => ({ body })));
    await vi.waitFor(() =>
      expect(calls.filter((call) => call === "/privacy/complete-exposure-batch")).toHaveLength(2),
    );
    expect(appends).toBe(1);
  } finally {
    release.resolve();
    await runtime.dispose();
  }
}, 15_000);

it("retries a transient Tinybird failure without blocking App reset after settlement", async () => {
  const calls: string[] = [];
  let appends = 0;
  const runtime = await exposureQueueWorkers({
    async observe(event) {
      calls.push(event);
      return new Response(null, { status: 204 });
    },
    async append() {
      appends += 1;
      if (appends === 1) {
        return new Response(null, { status: 503, headers: { "retry-after": "0" } });
      }
      return Response.json({ successful_rows: 1, quarantined_rows: 0 });
    },
  });
  try {
    const queue = await runtime.getQueueProducer(exposureQueueBinding(0), "evaluation");
    await queue.send(exposureMessage("3"));
    await vi.waitFor(
      () => {
        expect(calls.filter((event) => event === "/privacy/complete-exposure-batch")).toHaveLength(
          2,
        );
      },
      { timeout: 5_000 },
    );
    expect(appends).toBe(2);
    const namespace = await runtime.getDurableObjectNamespace("ENTITY_METRIC_PRIVACY", "ingest");
    const app = namespace.get(namespace.idFromName(`${APP_ID}:app-identity-inventory`));
    await vi.waitFor(async () => {
      const response = await app.fetch("https://entity-privacy.local/reset-app", {
        method: "POST",
        body: JSON.stringify({ appId: APP_ID, resetId: "after-retry", currentVersion: "v1" }),
      });
      expect(response.status).toBe(200);
    });
  } finally {
    await runtime.dispose();
  }
}, 15_000);

it("releases the App permit when a terminal Exposure cannot reach its shard DLQ", async () => {
  const calls: string[] = [];
  const runtime = await exposureQueueWorkers({
    async observe(event) {
      calls.push(event);
      return new Response(null, { status: 204 });
    },
    // This fixture has real shard producers and no DLQ binding. A permanent refusal
    // must therefore retry the handoff while preserving its terminal marker.
    async append() {
      return new Response(null, { status: 400 });
    },
  });
  try {
    const queue = await runtime.getQueueProducer(exposureQueueBinding(0), "evaluation");
    await queue.send(exposureMessage("4"));
    await vi.waitFor(() => expect(calls).toContain("/privacy/complete-exposure-batch"));
    expect(calls).toContain("/privacy/mark-raw-outcome");
    expect(calls).not.toContain("/privacy/mark-raw-transferred");
    const ns = await runtime.getDurableObjectNamespace("ENTITY_METRIC_PRIVACY", "ingest");
    const app = ns.get(ns.idFromName(`${APP_ID}:app-identity-inventory`));
    await vi.waitFor(async () => {
      const reset = await app.fetch("https://entity-privacy.local/reset-app", {
        method: "POST",
        body: JSON.stringify({ appId: APP_ID, resetId: "dlq-outage", currentVersion: "v1" }),
      });
      expect(reset.status, await reset.text()).toBe(200);
    });
  } finally {
    await runtime.dispose();
  }
}, 15_000);

function exposureMessage(identity: string) {
  const eventId = identity.padStart(64, "0");
  const timestamp = new Date().toISOString();
  return shardedExposureEnvelope(
    {
      app_id: APP_ID,
      id_type: "user",
      targeting_key_hash: `v1:tk-${identity}`,
      entity_family_hash: `family-${identity}`,
      type: "exposure",
      event_id: eventId,
      dedup_key: `sha256:${eventId}`,
      server_received_at: timestamp,
    },
    timestamp,
  );
}
