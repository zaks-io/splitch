import {
  assignmentKey,
  assignmentWriterName,
  type EvaluateAllResponse,
  ExperimentConfigKVSchema,
  evaluationExposureId,
  experimentConfigKey,
  exposureFingerprint,
  exposureQueueShard,
  kvEnvelope,
} from "@splitch/contracts";
import { computeTargetingKeyHash, keyVersionOf } from "@splitch/privacy";
import { expect, it, vi } from "vitest";
import { exposureQueueWorkers, queueNames } from "./exposure-queue-workerd-fixture";
import { EXPOSURE_ID_A, EXPOSURE_ID_B, exposuresInit } from "./exposures-test-fixtures";
import { makeEnvSaltStore } from "./local-salt-store";
import { ofrepInit } from "./ofrep/public-shapes";
import {
  API_KEY,
  APP_ID,
  CLIENT_KEY,
  ENVIRONMENT_ID,
  EXPERIMENT_ID,
  evaluateAllRouteInit,
  FLAG_KEY,
  sdkRouteInit,
} from "./sdk-route-test-fixtures";

const SDK = "/api/sdk/evaluate";
const OFREP = `/ofrep/v1/evaluate/flags/${FLAG_KEY}`;

it("awaits one actual Queue send, retries the same Exposure ID, and routes all 16 shards", async () => {
  let rejectAdmission = true;
  let rejectSend = false;
  const calls: string[] = [];
  const attempted: string[] = [];
  const delivered: { queue: string; eventId: string }[] = [];
  const runtime = await exposureQueueWorkers({
    async observe(event, request) {
      if (event === "/admission" && rejectAdmission) return new Response(null, { status: 429 });
      calls.push(event);
      if (event.startsWith("/RAW_EVENTS_QUEUE_")) {
        const { row } = (await request.json()) as { row: { event_id: string } };
        attempted.push(row.event_id);
        if (rejectSend) return new Response(null, { status: 503 });
      }
      if (event.startsWith("/consumed/splitch-raw-events-")) {
        const rows = (await request.json()) as { row: { event_id: string } }[];
        delivered.push(
          ...rows.map(({ row }) => ({
            queue: event.slice("/consumed/".length),
            eventId: row.event_id,
          })),
        );
      }
      return new Response(null, { status: 204 });
    },
  });
  try {
    const config = await runtime.getKVNamespace("CONFIG_STORE", "evaluation");
    const assignments = await runtime.getKVNamespace("ASSIGNMENTS_KV", "evaluation");
    const saltStore = makeEnvSaltStore({ SPLITCH_PLATFORM_TARGET: "local", CONFIG_STORE: config });

    for (const [shard, expectedQueue] of queueNames.entries()) {
      const targetingKey = `shard-${shard}`;
      const targetingKeyHash = await computeTargetingKeyHash(saltStore, {
        appId: APP_ID,
        idType: "user",
        targetingKey,
      });
      const { idempotencyKey, eventId } = await keyForShard(shard, targetingKeyHash);
      const headers = { "idempotency-key": idempotencyKey };
      const path = shard === 0 ? SDK : OFREP;
      const init =
        shard === 0
          ? sdkRouteInit(CLIENT_KEY, headers, { targetingKey })
          : ofrepInit(CLIENT_KEY, headers, { targetingKey, idType: "user" });
      let idOffset = attempted.length;
      if (shard === 0) {
        const key = assignmentKey(APP_ID, "user", targetingKeyHash);
        expect((await dispatch(runtime, path, init)).status).toBe(503);
        expect(attempted).toEqual([]);
        expect(await assignments.get(key)).toBeNull();
        rejectAdmission = false;
        rejectSend = true;
        expect((await dispatch(runtime, path, init)).status).toBe(503);
        expect(attempted).toEqual([eventId]);
        expect(await assignments.get(key)).toBeNull();
        idOffset = attempted.length;
        rejectSend = false;
      }
      calls.length = 0;
      const response = await dispatch(runtime, path, init);
      expect(response.status, await response.text()).toBe(200);
      expect(attempted.slice(idOffset)).toEqual([eventId]);
      expect(calls.filter((call) => call === "/admission")).toHaveLength(1);
      expect(calls.filter((call) => call === "/inventory/reserve-assignment")).toHaveLength(1);
      expect(calls.filter((call) => call.startsWith("/writer/"))).toEqual([
        "/writer/winners",
        "/writer/winners",
        "/writer/reserve",
        "/writer/deliver",
      ]);
      expect(await assignments.get(assignmentKey(APP_ID, "user", targetingKeyHash))).toContain(
        "run-42",
      );
      await vi.waitFor(() => expect(delivered).toContainEqual({ queue: expectedQueue, eventId }));
    }
    expect(delivered).toHaveLength(16);
    expect(new Set(delivered.map(({ eventId }) => eventId)).size).toBe(16);
  } finally {
    await runtime.dispose();
  }
}, 25_000);

it("recovers a historical reservation against the frozen Run's Entity type", async () => {
  let rejectSend = true;
  const seen: string[] = [];
  const attempts: string[] = [];
  const runtime = await exposureQueueWorkers({
    async observe(event, request) {
      seen.push(event);
      if (event.startsWith("/RAW_EVENTS_QUEUE_")) {
        const { row } = (await request.json()) as { row: { event_id: string; id_type: string } };
        expect(row.id_type).toBe("user");
        attempts.push(row.event_id);
        if (rejectSend) return new Response(null, { status: 503 });
      }
      return new Response(null, { status: 204 });
    },
  });
  try {
    expect((await dispatch(runtime, SDK, sdkRouteInit(CLIENT_KEY))).status).toBe(503);
    const config = await runtime.getKVNamespace("CONFIG_STORE", "evaluation");
    const key = experimentConfigKey(APP_ID, ENVIRONMENT_ID, EXPERIMENT_ID);
    const experiment = await config.get(key);
    if (!experiment) throw new Error("Fixture Experiment is unavailable");
    const envelope = kvEnvelope(ExperimentConfigKVSchema).parse(JSON.parse(experiment));
    await config.put(
      key,
      JSON.stringify({
        ...envelope,
        data: { ...envelope.data, liveRunId: null, targetingKeyType: "workspace" },
      }),
    );
    const saltStore = makeEnvSaltStore({ SPLITCH_PLATFORM_TARGET: "local", CONFIG_STORE: config });
    const identity = { appId: APP_ID, idType: "user", targetingKey: "user-1" };
    const targetingKeyHash = await computeTargetingKeyHash(saltStore, identity);
    const ns = await runtime.getDurableObjectNamespace("ASSIGNMENT_STORE_WRITER", "evaluation");
    const writer = ns.get(ns.idFromName(assignmentWriterName({ ...identity, targetingKeyHash })));
    rejectSend = false;
    expect((await writer.fetch("https://assignment-store.local/__test/alarm")).status).toBe(204);
    expect(seen.filter((event) => event === "/config/frozen-run-identity")).toHaveLength(1);
    expect(attempts).toHaveLength(2);
    expect(new Set(attempts).size).toBe(1);
    const assignments = await runtime.getKVNamespace("ASSIGNMENTS_KV", "evaluation");
    expect(
      await assignments.get(assignmentKey(APP_ID, identity.idType, targetingKeyHash)),
    ).toContain("run-42");
    expect(seen.some((event) => event.startsWith("/consumed/splitch-raw-evaluations"))).toBe(false);
  } finally {
    await runtime.dispose();
  }
}, 15_000);

it("uses the signed Ticket fingerprint and accepts replay with either client Exposure ID", async () => {
  const calls: string[] = [];
  const sent: string[] = [];
  const runtime = await exposureQueueWorkers({
    async observe(event, request) {
      calls.push(event);
      if (event.startsWith("/RAW_EVENTS_QUEUE_")) {
        const { row } = (await request.json()) as { row: { event_id: string } };
        sent.push(row.event_id);
      }
      return new Response(null, { status: 204 });
    },
  });
  try {
    const bulk = await dispatch(runtime, "/api/sdk/evaluate-all", evaluateAllRouteInit(CLIENT_KEY));
    expect(bulk.status).toBe(200);
    const { evaluations } = (await bulk.json()) as EvaluateAllResponse;
    const ticket = evaluations[FLAG_KEY]?.exposureTicket;
    if (!ticket) throw new Error("Evaluation did not mint a Ticket");
    for (const exposureId of [EXPOSURE_ID_A, EXPOSURE_ID_B]) {
      const result = await dispatch(
        runtime,
        "/api/sdk/exposures",
        exposuresInit(CLIENT_KEY, [
          { exposureId, exposureTicket: ticket, clientTimestamp: new Date().toISOString() },
        ]),
      );
      expect(result.status).toBe(202);
      await expect(result.json()).resolves.toEqual({
        results: [{ exposureId, status: "accepted", code: null }],
      });
    }
    expect(sent).toEqual([await exposureFingerprint(ticket)]);
    expect(calls.some((call) => call.startsWith("/claim/"))).toBe(false);
    expect(calls.filter((call) => call === "/admission")).toHaveLength(1);
  } finally {
    await runtime.dispose();
  }
}, 15_000);

it("sends verified Cloudflare and Convex Exposures to their ID shards", async () => {
  const received: { queue: string; eventId: string; source: string }[] = [];
  const runtime = await exposureQueueWorkers({
    async observe(event, request) {
      const prefix = "/consumed/splitch-raw-events-";
      if (event.startsWith(prefix)) {
        const rows = (await request.json()) as { row: { event_id: string; source_id: string } }[];
        received.push(
          ...rows.map(({ row }) => ({
            queue: event.slice("/consumed/".length),
            eventId: row.event_id,
            source: row.source_id,
          })),
        );
      }
      return new Response(null, { status: 204 });
    },
  });
  try {
    for (const [offset, source] of ["cloudflare", "convex"].entries()) {
      const exposureId = offset === 0 ? EXPOSURE_ID_A : EXPOSURE_ID_B;
      const installationId = "550e8400-e29b-41d4-a716-446655440003";
      const path = `/api/integrations/${source}/exposures`;
      const init = {
        method: "POST",
        headers: { authorization: `Bearer ${API_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({
          exposures: [
            {
              exposureId,
              installationId,
              experimentId: EXPERIMENT_ID,
              runId: "run-42",
              flagKey: FLAG_KEY,
              runConfigHash: "deadbeef",
              variantName: "treatment",
              evaluationContext: { targetingKey: source, idType: "user", attributes: {} },
              exposureAt: new Date().toISOString(),
            },
          ],
        }),
      };
      const first = await dispatch(runtime, path, init);
      expect(first.status).toBe(202);
      await expect(first.json()).resolves.toEqual({
        results: [{ exposureId, status: "accepted" }],
      });
      const retry = await dispatch(runtime, path, init);
      expect(retry.status).toBe(202);
      await expect(retry.json()).resolves.toEqual({
        results: [{ exposureId, status: "deduplicated" }],
      });
      await vi.waitFor(() => expect(received).toHaveLength(offset + 1));
      const config = await runtime.getKVNamespace("CONFIG_STORE", "evaluation");
      const saltStore = makeEnvSaltStore({
        SPLITCH_PLATFORM_TARGET: "local",
        CONFIG_STORE: config,
      });
      const sourceId = `${source}:${installationId}`;
      const eventId = await evaluationExposureId({
        appId: APP_ID,
        environmentId: ENVIRONMENT_ID,
        identityVersion: await saltStore.currentKeyVersion(APP_ID),
        requestIdentity: JSON.stringify([sourceId, exposureId]),
        flagKey: FLAG_KEY,
      });
      expect(received[offset]).toEqual({
        queue: queueNames[exposureQueueShard(eventId)],
        eventId,
        source: sourceId,
      });
    }
  } finally {
    await runtime.dispose();
  }
}, 15_000);

async function keyForShard(shard: number, targetingKeyHash: string) {
  for (let index = 0; index < 1000; index += 1) {
    const idempotencyKey = `exposure-${shard}-${index}`;
    const eventId = await evaluationExposureId({
      appId: APP_ID,
      environmentId: ENVIRONMENT_ID,
      identityVersion: keyVersionOf(targetingKeyHash),
      requestIdentity: JSON.stringify([idempotencyKey, "user", targetingKeyHash]),
      flagKey: FLAG_KEY,
    });
    if (exposureQueueShard(eventId) === shard) return { idempotencyKey, eventId };
  }
  throw new Error(`Fixture cannot generate an Exposure ID for shard ${shard}`);
}

function dispatch(
  runtime: Awaited<ReturnType<typeof exposureQueueWorkers>>,
  path: string,
  init: RequestInit,
) {
  return runtime.dispatchFetch(`http://localhost${path}`, {
    method: init.method,
    headers: Object.fromEntries(new Headers(init.headers)),
    body: String(init.body),
  });
}
