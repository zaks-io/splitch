import { inspect } from "node:util";
import type { Repository } from "@splitch/db";
import { __setSentryModuleForTests } from "@splitch/observability/sentry-module";
import {
  createWorkerFaultReporter,
  createWorkerObservability,
} from "@splitch/observability/worker";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  appendMeasurementRunSnapshot,
  attemptRunSnapshot,
  type RunSnapshotDelivery,
} from "./run-snapshot-delivery";
import type { RunSnapshotRow } from "./run-snapshot";

const run = { appId: "app_1", environmentId: "env_prod", experimentId: "exp_1", runId: "run_1" };

function ship(delivery: RunSnapshotDelivery, attempt = 1, acknowledge = async () => true) {
  const repo = {
    runSnapshotDeliveries: {
      claim: async () => ({ attempt, payload: "{}" }),
      ownsClaim: async () => true,
      acknowledge,
      retry: async () => true,
    },
  } as unknown as Repository;
  return attemptRunSnapshot(repo, delivery, run, Date.now);
}

afterEach(() => {
  __setSentryModuleForTests(undefined);
  vi.restoreAllMocks();
});

describe("Run Snapshot fault detail", () => {
  it("withholds a native multiline parser excerpt from every serialized sink", async () => {
    const captureMessage = vi.fn();
    const addBreadcrumb = vi.fn();
    __setSentryModuleForTests({ captureMessage, addBreadcrumb } as unknown as Parameters<
      typeof __setSentryModuleForTests
    >[0]);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const pending: Promise<unknown>[] = [];
    const env = { SENTRY_DSN: "https://example@sentry.io/1" };
    const options = {
      surface: "control-plane-api" as const,
      waitUntil: (promise: Promise<unknown>) => {
        pending.push(promise);
      },
    };
    const report = createWorkerFaultReporter(env, options);
    const observability = createWorkerObservability(env, options);
    const onFault = vi.fn((detail: Record<string, unknown>, cause: unknown) => {
      report("run_snapshot_ship_failed", detail);
      observability.onError?.({
        requestId: "req-snapshot-fault",
        code: "INTERNAL_SERVER_ERROR",
        status: 500,
        cause,
      });
      observability.onError?.({
        requestId: "req-snapshot-breadcrumb",
        code: "BAD_REQUEST",
        status: 400,
        cause,
      });
    });
    const fetch = vi.fn(async (): Promise<Response> => JSON.parse("x\n    at leakprobe"));
    expect(
      await ship({ apiUrl: "https://api.tinybird.test", token: "test-token", onFault, fetch }),
    ).toBe(false);
    expect(onFault).toHaveBeenCalledOnce();
    const [detail, cause] = onFault.mock.calls[0] ?? [];
    expect(cause).toBeInstanceOf(Error);
    expect((cause as Error).cause).toBeInstanceOf(SyntaxError);
    expect(((cause as Error).cause as SyntaxError).message).toContain("leakprobe");
    expect(detail?.fault).toContain("SyntaxError: [message withheld]");
    await Promise.all(pending);
    expect(captureMessage).toHaveBeenCalledTimes(2);
    expect(addBreadcrumb).toHaveBeenCalledOnce();
    expect(consoleError).toHaveBeenCalledTimes(2);
    for (const calls of [
      captureMessage.mock.calls,
      addBreadcrumb.mock.calls,
      consoleError.mock.calls,
    ]) {
      const emitted = inspect(calls, {
        showHidden: true,
        depth: null,
        maxStringLength: null,
        maxArrayLength: null,
      });
      expect(emitted).toContain("SyntaxError: [message withheld]");
      expect(emitted).not.toContain("leakprobe");
      expect(emitted).not.toContain("Run variantSet is unparseable");
    }
  });

  it("preserves the nested ship failure in the fault sink", async () => {
    const onFault = vi.fn();
    const underlying = new Error("snapshot connection interrupted");
    const shipped = await ship({
      apiUrl: "https://api.tinybird.test",
      token: "test-token",
      fetch: () => Promise.reject(underlying),
      onFault,
    });
    expect(shipped).toBe(false);
    const fault = onFault.mock.calls[0]?.[0]?.fault;
    expect(fault).not.toContain("Tinybird Run Snapshot append failed");
    expect(fault).toContain("Error: [message withheld]");
    expect(fault).not.toContain(underlying.message);
  });
});

describe("Run Snapshot delivery faults", () => {
  const delivery = (overrides: Record<string, unknown>) => ({
    apiUrl: "https://tinybird.local",
    token: "token",
    ...overrides,
  });

  it.each([
    [1, 10_000, 5_000],
    [2, 15_000, 12_000],
    [3, 2_500, 2_500],
  ])("keeps attempt %i within its identity lease of %i ms", async (attempt, lease, timeout) => {
    vi.spyOn(Date, "now").mockReturnValue(1_000);
    const signal = vi.spyOn(AbortSignal, "timeout");
    const leaseAppIdentity = vi.fn(async () => Date.now() + lease);
    const shipped = await ship(
      delivery({
        leaseAppIdentity,
        fetch: async () => Response.json({ successful_rows: 1, quarantined_rows: 0 }),
      }),
      attempt,
    );
    expect(shipped).toBe(true);
    expect(leaseAppIdentity).toHaveBeenCalledExactlyOnceWith(run.appId, attempt > 1);
    expect(signal).toHaveBeenCalledExactlyOnceWith(timeout);
  });

  it("does not apply the 5-second Start timeout cap to measurement appends", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_000);
    const signal = vi.spyOn(AbortSignal, "timeout");
    const fetch = vi.fn(async () => Response.json({ successful_rows: 1, quarantined_rows: 0 }));
    const withoutLease = await appendMeasurementRunSnapshot(
      delivery({ fetch }),
      run,
      () => ({}) as RunSnapshotRow,
    );
    expect(withoutLease).toBe(true);
    expect(signal).not.toHaveBeenCalled();

    const withLongLease = await appendMeasurementRunSnapshot(
      delivery({ fetch, leaseAppIdentity: async () => 1_000 + 20_000 }),
      run,
      () => ({}) as RunSnapshotRow,
    );
    expect(withLongLease).toBe(true);
    expect(signal).toHaveBeenCalledExactlyOnceWith(20_000);
  });

  it("reports a Tinybird acknowledgment when local settlement is unavailable", async () => {
    const onFault = vi.fn();
    const result = await ship(
      delivery({
        fetch: async () => Response.json({ successful_rows: 1, quarantined_rows: 0 }),
        onFault,
      }),
      1,
      async () => {
        throw new Error("D1 unavailable");
      },
    );
    expect(result).toBe(true);
    expect(onFault).toHaveBeenCalledOnce();
  });

  it("routes a ship failure to onFault with the Run identifiers", async () => {
    const onFault = vi.fn();
    const shipped = await ship(
      delivery({ fetch: () => Promise.reject(new Error("boom")), onFault }),
    );
    expect(shipped).toBe(false);
    expect(onFault).toHaveBeenCalledOnce();
    const [detail] = onFault.mock.calls[0] ?? [];
    expect(detail).toMatchObject({
      appId: "app_1",
      environmentId: "env_prod",
      experimentId: "exp_1",
      runId: "run_1",
    });
  });

  it("does not call onFault on success", async () => {
    const onFault = vi.fn();
    const shipped = await ship(
      delivery({
        fetch: () => Promise.resolve(Response.json({ successful_rows: 1, quarantined_rows: 0 })),
        onFault,
      }),
    );
    expect(shipped).toBe(true);
    expect(onFault).not.toHaveBeenCalled();
  });

  it("treats a 2xx that quarantined the row as a ship failure", async () => {
    const onFault = vi.fn();
    const shipped = await ship(
      delivery({
        fetch: () => Promise.resolve(Response.json({ successful_rows: 0, quarantined_rows: 1 })),
        onFault,
      }),
    );
    expect(shipped).toBe(false);
    expect(onFault.mock.calls[0]?.[0]).toMatchObject({
      fault: expect.stringContaining("[message withheld]"),
    });
  });

  it("a throwing fault sink still reports the ship as failed", async () => {
    const shipped = await ship(
      delivery({
        fetch: () => Promise.reject(new Error("boom")),
        onFault: () => {
          throw new Error("sink down");
        },
      }),
    );
    expect(shipped).toBe(false);
  });
});
