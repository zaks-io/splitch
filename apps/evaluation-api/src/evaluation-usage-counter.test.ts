import {
  EVALUATION_USAGE_FLUSH_MAX_BYTES,
  type EvaluationUsageFlush,
  EvaluationUsageFlushSchema,
  flagConfigKey,
} from "@splitch/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EvaluationUsageCounter, type RecordEvaluationUsage } from "./evaluation-usage-counter";
import { ofrepInit } from "./ofrep/public-shapes";
import { flagConfigKV } from "./provider/fixtures";
import {
  APP_ID,
  CLIENT_KEY,
  ENVIRONMENT_ID,
  evaluateAllRouteInit,
  FLAG_KEY,
  makeSdkRouteHarness,
  sdkRouteInit,
} from "./sdk-route-test-fixtures";

const sdkSingle = "/api/sdk/evaluate";
const sdkBulk = "/api/sdk/evaluate-all";
const ofrepBulk = "/ofrep/v1/evaluate/flags";
const ofrepSingle = `${ofrepBulk}/${FLAG_KEY}`;
const scope = { organizationId: "org_verify", appId: APP_ID, environmentId: ENVIRONMENT_ID };
const row = { flagKey: FLAG_KEY, isBatch: false, hasExposure: false, evaluationCount: 1 };
const queueAcknowledgment: QueueSendResponse = {
  metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-07-03T00:00:10Z"));
});
afterEach(() => vi.useRealTimers());

describe("isolate Evaluation usage", () => {
  it("serves SDK and OFREP with no usage RPC and flushes 85 Flag Evaluations in one message", async () => {
    const meter = usageCounter();
    const { app, configKv, evaluationUsageSink } = await makeSdkRouteHarness({
      recordUsage: meter.record,
      flagOverrides: { enabled: false },
    });
    configKv.put(
      flagConfigKey(APP_ID, ENVIRONMENT_ID, "second-flag"),
      flagConfigKV({ id: "second-flag", key: "second-flag", experimentId: null }),
    );

    const responses = await Promise.all([
      // All retries intentionally reuse the same key.
      ...Array.from({ length: 80 }, () =>
        app.request(sdkSingle, sdkRouteInit(CLIENT_KEY, { "idempotency-key": "retry" })),
      ),
      app.request(ofrepSingle, ofrepInit(CLIENT_KEY)),
      app.request(sdkBulk, evaluateAllRouteInit(CLIENT_KEY)),
      app.request(ofrepBulk, ofrepInit(CLIENT_KEY)),
    ]);
    expect(responses.every((response) => response.status === 200)).toBe(true);
    const served = 81 + 2 + 2;
    expect(evaluationUsageSink.writes).toEqual([]);
    expect(meter.send).not.toHaveBeenCalled();
    expect(meter.pending).toHaveLength(1);

    await meter.flush();
    expect(meter.send).toHaveBeenCalledOnce();
    expect(meter.messages()[0]).toMatchObject({
      ...scope,
      identityVersion: "v1",
      minuteMs: Date.parse("2026-07-03T00:00:00Z"),
      rows: [
        { flagKey: FLAG_KEY, evaluationCount: 81, isBatch: false, hasExposure: false },
        { flagKey: "*", evaluationCount: 4, isBatch: true, hasExposure: false },
      ],
    });
    expect(count(meter.messages())).toBe(served);
    expect(JSON.stringify(meter.messages())).not.toContain("user-1");
  });

  it("omits failed and rate-limited responses and matching 304s from the counter", async () => {
    const meter = usageCounter();
    const { app } = await makeSdkRouteHarness({
      recordUsage: meter.record,
      rateLimiter: ({ request }) =>
        request.headers.has("x-limited")
          ? { limited: true, retryAfterMs: 1_000 }
          : { limited: false },
    });
    const first = await app.request(sdkBulk, evaluateAllRouteInit(CLIENT_KEY));
    const etag = first.headers.get("etag");
    const revalidate = await app.request(
      sdkBulk,
      evaluateAllRouteInit(CLIENT_KEY, { "if-none-match": etag ?? "" }),
    );
    const failed = await app.request(sdkSingle, sdkRouteInit("invalid"));
    const limited = await app.request(sdkSingle, sdkRouteInit(CLIENT_KEY, { "x-limited": "true" }));

    expect([first.status, revalidate.status, failed.status, limited.status]).toEqual([
      200, 304, 401, 429,
    ]);
    await meter.flush();
    expect(count(meter.messages())).toBe(1);
  });
});

describe("Evaluation usage flush boundaries", () => {
  it("recovers counts after the request owning the flush timer is interrupted", async () => {
    const meter = usageCounter();
    const extended = { ...scope, unused: "not part of a usage envelope" };
    const record = () =>
      meter.record(extended, { identityVersion: "v1" }, new Request("https://worker.test"), row);
    record();
    vi.clearAllTimers();
    vi.setSystemTime(new Date("2026-07-03T00:00:12.100Z"));
    record();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(meter.send).toHaveBeenCalledOnce();
    expect(count(meter.messages())).toBe(2);
    expect(EvaluationUsageFlushSchema.safeParse(meter.messages()[0]).success).toBe(true);
  });

  it("splits UTF-8 messages and keeps tenant, Environment, generation, runtime, and minute distinct", async () => {
    vi.setSystemTime(new Date("2026-07-03T00:00:59.750Z"));
    const meter = usageCounter();
    const defaultRequest = new Request("https://worker.test");
    for (let index = 0; index < 150; index += 1) {
      meter.record(scope, { identityVersion: "v1" }, defaultRequest, {
        ...row,
        flagKey: `${"世".repeat(250)}${index}`,
      });
    }
    await vi.advanceTimersByTimeAsync(250);
    meter.record(scope, { identityVersion: "v1" }, defaultRequest, row);
    meter.record(scope, { identityVersion: "v2" }, defaultRequest, row);
    meter.record(
      { ...scope, environmentId: "env_other" },
      { identityVersion: "v1" },
      defaultRequest,
      row,
    );
    meter.record(
      { ...scope, organizationId: "org_other", appId: "app_other" },
      { identityVersion: "v1" },
      defaultRequest,
      row,
    );
    meter.record(
      scope,
      { identityVersion: "v1" },
      new Request("https://worker.test", {
        headers: { "x-splitch-sdk-runtime": "node" },
      }),
      row,
    );
    await meter.flush();

    const messages = meter.messages();
    expect(messages).toHaveLength(6);
    expect(new Set(messages.map(({ flushId }) => flushId)).size).toBe(6);
    expect(count(messages)).toBe(155);
    for (const message of messages) {
      expect(EvaluationUsageFlushSchema.safeParse(message).success).toBe(true);
      expect(new TextEncoder().encode(JSON.stringify(message)).byteLength).toBeLessThanOrEqual(
        EVALUATION_USAGE_FLUSH_MAX_BYTES,
      );
    }
    expect(
      messages.filter(({ minuteMs }) => minuteMs === Date.parse("2026-07-03T00:00:00Z")),
    ).toHaveLength(2);
    expect(
      messages.map(({ identityVersion, rows }) => [identityVersion, rows.length]),
    ).toContainEqual(["v2", 1]);
    expect(messages.flatMap(({ rows }) => rows).some((item) => item.sdkRuntime === "node")).toBe(
      true,
    );
  });

  it("serves while a Queue send stalls, logs acknowledgment loss, and sends later counts under a new ID", async () => {
    const meter = usageCounter();
    let interrupt!: (error: Error) => void;
    const promise = new Promise<never>((_resolve, reject) => {
      interrupt = reject;
    });
    meter.send.mockImplementationOnce(() => promise);
    const { app } = await makeSdkRouteHarness({ recordUsage: meter.record });

    expect((await app.request(sdkSingle, sdkRouteInit(CLIENT_KEY))).status).toBe(200);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(meter.send).toHaveBeenCalledOnce();
    expect((await app.request(sdkSingle, sdkRouteInit(CLIENT_KEY))).status).toBe(200);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(meter.send).toHaveBeenCalledTimes(2);
    interrupt(new Error("Queue acknowledgment lost"));

    await Promise.all(meter.pending);
    const [first, second] = meter.messages();
    expect(second?.flushId).not.toBe(first?.flushId);
    expect(second?.rows[0]?.evaluationCount).toBe(1);
    expect(meter.reportFault).toHaveBeenCalledExactlyOnceWith(
      "evaluation_usage_flush_failed",
      expect.objectContaining({
        lostEvaluationCount: 1,
        flushId: first?.flushId,
        reason: "queue_send_failed",
      }),
    );
  });
});

it("reports all affected counts before waitUntil expires when a Queue send never settles", async () => {
  const meter = usageCounter();
  const request = new Request("https://worker.test");
  let acknowledge!: () => void;
  meter.send.mockReturnValueOnce(
    new Promise<QueueSendResponse>((resolve) => {
      acknowledge = () => resolve(queueAcknowledgment);
    }),
  );
  for (let i = 0; i < 130; i++) {
    meter.record(scope, { identityVersion: "v1" }, request, { ...row, flagKey: `flag-${i}` });
  }
  await vi.advanceTimersByTimeAsync(16_000);
  await Promise.all(meter.pending);
  expect(meter.send).toHaveBeenCalledTimes(1);
  const [sent] = meter.messages();
  expect(meter.reportFault).toHaveBeenCalledWith(
    "evaluation_usage_flush_failed",
    expect.objectContaining({
      reason: "queue_ack_timeout",
      flushId: sent?.flushId,
      lostEvaluationCount: 128,
    }),
  );
  expect(meter.reportFault).toHaveBeenCalledWith(
    "evaluation_usage_flush_failed",
    expect.objectContaining({
      reason: "flush_deadline_before_send",
      lostEvaluationCount: 2,
    }),
  );
  acknowledge();
  meter.record(scope, { identityVersion: "v1" }, request, row);
  await meter.flush();
  expect(meter.send).toHaveBeenCalledTimes(2);
  expect(meter.reportFault).toHaveBeenCalledTimes(2);
});

function usageCounter() {
  const counter = new EvaluationUsageCounter();
  const send = vi.fn(async (_message: EvaluationUsageFlush) => queueAcknowledgment);
  const pending: Promise<void>[] = [];
  const reportFault = vi.fn();
  const record: RecordEvaluationUsage = (...args) =>
    counter.record(...args, { send }, (work) => pending.push(work), reportFault);
  return {
    record,
    pending,
    send,
    reportFault,
    messages: () => send.mock.calls.map(([message]) => message),
    async flush() {
      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.all(pending);
    },
  };
}

function count(messages: readonly EvaluationUsageFlush[]): number {
  return messages
    .flatMap(({ rows }) => rows)
    .reduce((total, item) => total + item.evaluationCount, 0);
}
