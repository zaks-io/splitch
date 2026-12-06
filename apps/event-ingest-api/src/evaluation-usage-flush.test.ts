import { gunzipSync } from "node:zlib";
import { EVALUATION_USAGE_FLUSH_KIND, type EvaluationUsageFlush } from "@splitch/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ingestAdmissionScopeName } from "./ingest-admission-config";
import {
  deliverRawEventMessages as deliver,
  rawEventMessage as message,
  rawEventPrivacyNamespace,
} from "./raw-event-queue-test-fixture";
import { type AdmissionCharge, makeEnv } from "./test-fixtures";

const queue = "splitch-raw-evaluations";
const flushId = "02f52231-48d1-421e-836c-874c794cca47";
const minuteMs = Date.parse("2026-07-03T00:00:00Z");
const flush = {
  kind: EVALUATION_USAGE_FLUSH_KIND,
  flushId,
  organizationId: "org_1",
  appId: "app_1",
  environmentId: "env_1",
  identityVersion: "app-v1",
  minuteMs,
  rows: [
    {
      flagKey: "checkout",
      sdkRuntime: "node",
      evaluationCount: 17,
      isBatch: false,
      hasExposure: true,
    },
    { flagKey: "*", sdkRuntime: "browser", evaluationCount: 31, isBatch: true, hasExposure: false },
  ],
} satisfies EvaluationUsageFlush;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("packed Evaluation usage delivery", () => {
  it("projects stable per-row identities across redelivery alongside a legacy usage row", async () => {
    const received: Record<string, unknown>[] = [];
    const append = vi.fn(async (_url, init: RequestInit) => {
      const bytes = await new Response(init.body).arrayBuffer();
      const rows = gunzipSync(Buffer.from(bytes))
        .toString()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      received.push(...rows);
      return Response.json({ successful_rows: rows.length, quarantined_rows: 0 });
    });
    vi.stubGlobal("fetch", append);
    const charges: AdmissionCharge[] = [];
    const env = makeEnv(undefined, undefined, { admissionCharges: charges });
    const first = packed("arrival");
    const duplicate = packed("different-queue-id");
    const legacy = message("legacy-usage", "raw_evaluations");
    const privacy = rawEventPrivacyNamespace();
    await deliver(queue, [first, duplicate, legacy], {
      ...env,
      SPLITCH_PLATFORM_TARGET: "production",
      ENTITY_METRIC_PRIVACY: privacy.namespace,
    });

    expect(append).toHaveBeenCalledOnce();
    expect(first.ack).toHaveBeenCalledOnce();
    expect(duplicate.ack).toHaveBeenCalledOnce();
    expect(legacy.ack).toHaveBeenCalledOnce();
    expect(charges).toEqual(
      Array.from({ length: 2 }, () => ({
        scope: ingestAdmissionScopeName("app_1", "env_1", "raw_evaluations"),
        rowCost: 2,
        byteCost: expect.any(Number),
      })),
    );
    const checkout = received.filter((row) => row.dedup_key === `usage-flush:${flushId}:0`);
    const batch = received.filter((row) => row.dedup_key === `usage-flush:${flushId}:1`);
    expect(checkout).toHaveLength(2);
    expect(batch).toHaveLength(2);
    expect(checkout[0]).toEqual(checkout[1]);
    expect(batch[0]).toEqual(batch[1]);
    expect(checkout[0]).toMatchObject({
      organization_id: "org_1",
      app_id: "app_1",
      environment_id: "env_1",
      identity_version: "app-v1",
      server_received_at: "2026-07-03T00:00:00.000Z",
      sdk_runtime: "node",
      flag_key: "checkout",
      evaluation_count: 17,
      is_batch: 0,
      is_cached: 0,
      has_exposure: 1,
    });
    expect(batch[0]).toMatchObject({
      flag_key: "*",
      sdk_runtime: "browser",
      is_batch: 1,
      is_cached: 0,
      has_exposure: 0,
      evaluation_count: 31,
    });
    expect(JSON.stringify([...checkout, ...batch])).not.toContain("targeting_key");
  });

  it("never appends if ingest admission denies the packed rows", async () => {
    const append = vi.fn();
    vi.stubGlobal("fetch", append);
    const privacy = rawEventPrivacyNamespace();
    const fault = vi.spyOn(console, "error");
    const queued = packed("over-budget");
    queued.attempts = 8;
    const env = makeEnv(undefined, undefined, {
      admission: { allowed: false, retryAfterMs: 1_000 },
    });
    await deliver(queue, [queued], {
      ...env,
      SPLITCH_PLATFORM_TARGET: "production",
      ENTITY_METRIC_PRIVACY: privacy.namespace,
    });
    expect(append).not.toHaveBeenCalled();
    expect(queued.retry).toHaveBeenCalledOnce();
    expect(fault).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "ingest_admission_exhausted",
        lostEvaluationCount: 48,
        flushId,
      }),
    );
    expect(queued.ack).not.toHaveBeenCalled();
    expect(
      (
        await privacy.fetch("app_1:app-identity-inventory", "/reset-app", {
          appId: "app_1",
          resetId: "reset_1",
          currentVersion: "app-v1",
        })
      ).status,
    ).toBe(200);
  });
});

describe("packed Evaluation usage reset and recovery", () => {
  it("fences reset while a flush is appending and drops a late old-generation flush", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const append = vi.fn(async () => {
      await gate;
      return Response.json({ successful_rows: 2, quarantined_rows: 0 });
    });
    vi.stubGlobal("fetch", append);
    const privacy = rawEventPrivacyNamespace();
    const env = {
      ...makeEnv(),
      SPLITCH_PLATFORM_TARGET: "production",
      ENTITY_METRIC_PRIVACY: privacy.namespace,
    };
    const appInventory = "app_1:app-identity-inventory";
    const reset = { appId: "app_1", resetId: "reset_1", currentVersion: "app-v1" };
    const first = packed("in-flight");
    const delivery = deliver(queue, [first], env);
    try {
      await vi.waitFor(() => expect(append).toHaveBeenCalledOnce());
      expect((await privacy.fetch(appInventory, "/reset-app", reset)).status).toBe(409);
    } finally {
      release();
      await delivery;
    }
    expect(first.ack).toHaveBeenCalledOnce();

    const proof = await privacy.fetch(appInventory, "/reset-app", reset);
    await expect(proof.json()).resolves.toEqual({
      proof: "event-delivery:entities=0;evaluation_commits=0",
    });
    expect(
      (
        await privacy.fetch(appInventory, "/complete-reset", {
          resetId: "reset_1",
          nextVersion: "app-v2",
        })
      ).status,
    ).toBe(200);
    const old = packed("old-after-reset");
    const current = packed("new-after-reset", {
      ...flush,
      identityVersion: "app-v2",
      flushId: crypto.randomUUID(),
    });
    await deliver(queue, [old, current], env);
    expect(old.ack).toHaveBeenCalledOnce();
    expect(current.ack).toHaveBeenCalledOnce();
    expect(append).toHaveBeenCalledTimes(2);
  });

  it("dead-letters an interrupted append once with the original packed message", async () => {
    const append = vi.fn(async () => {
      throw new Error("connection interrupted");
    });
    vi.stubGlobal("fetch", append);
    const privacy = rawEventPrivacyNamespace();
    const queued = packed("interrupted");
    const { rawEvaluationsDlq } = await deliver(queue, [queued], {
      ...makeEnv(),
      SPLITCH_PLATFORM_TARGET: "production",
      ENTITY_METRIC_PRIVACY: privacy.namespace,
    });
    expect(rawEvaluationsDlq.sendBatch).toHaveBeenCalledExactlyOnceWith([
      {
        body: expect.objectContaining({ original: flush, classification: "indeterminate" }),
      },
    ]);
    await deliver(queue, [queued], {
      ...makeEnv(),
      SPLITCH_PLATFORM_TARGET: "production",
      ENTITY_METRIC_PRIVACY: privacy.namespace,
    });
    expect(append).toHaveBeenCalledOnce();
  });
});

function packed(messageId: string, body: EvaluationUsageFlush = flush) {
  return { ...message(messageId, "raw_evaluations"), body: structuredClone(body) };
}
