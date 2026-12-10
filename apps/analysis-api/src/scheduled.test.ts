import { describe, expect, it } from "vitest";
import { copyWatermarkFromScheduledTime, runScheduledSnapshot } from "./scheduled";
import { type PipeParams, TinybirdCopyError, type TinybirdCopyTransport } from "./tinybird";

const HOURLY_CRON = "0 * * * *";
const SCHEDULED_TIME_MS = Date.UTC(2026, 6, 3, 21, 0, 0, 123);
const WATERMARK_TS = "2026-07-03 21:00:00.123";

const SERVICE = "splitch-analysis-api";

class FakeTinybirdCopy implements TinybirdCopyTransport {
  readonly calls: { pipeName: string; params: PipeParams }[] = [];

  constructor(private readonly failure?: Error) {}

  async runCopyPipe(pipeName: string, params: PipeParams): Promise<void> {
    this.calls.push({ pipeName, params: { ...params } });
    if (this.failure) throw this.failure;
  }
}

function faultRecorder() {
  const faults: { code: string; detail: Record<string, unknown> }[] = [];
  return {
    faults,
    reportFault: (code: string, detail: Record<string, unknown>) => {
      faults.push({ code, detail });
    },
  };
}

describe("scheduled snapshot refresh", () => {
  it("invokes the deduped exposure Copy Pipe with the scheduled ingest watermark", async () => {
    const tinybird = new FakeTinybirdCopy();
    const { faults, reportFault } = faultRecorder();

    await runScheduledSnapshot({
      cron: HOURLY_CRON,
      logger: { log: () => undefined },
      reportFault,
      scheduledTimeMs: SCHEDULED_TIME_MS,
      service: SERVICE,
      tinybird,
    });

    expect(faults).toEqual([]);

    expect(tinybird.calls).toEqual([
      {
        pipeName: "cp_deduped_exposures",
        params: {
          _mode: "replace",
          copy_watermark_ts: WATERMARK_TS,
        },
      },
    ]);
  });

  it("fails loud on a malformed watermark before starting a copy job", async () => {
    const tinybird = new FakeTinybirdCopy();
    const { faults, reportFault } = faultRecorder();

    await expect(
      runScheduledSnapshot({
        cron: HOURLY_CRON,
        logger: { log: () => undefined },
        reportFault,
        scheduledTimeMs: Number.NaN,
        service: SERVICE,
        tinybird,
      }),
    ).rejects.toThrow(/^snapshot_refresh_failed$/);
    expect(tinybird.calls).toEqual([]);
    expect(faults.map((fault) => fault.code)).toEqual(["snapshot_refresh_failed"]);
  });

  it("reports a refused copy run as one Worker fault and rejects with only the fault code", async () => {
    const failure = new TinybirdCopyError("Tinybird copy run failed with HTTP 403", 403);
    const tinybird = new FakeTinybirdCopy(failure);
    const { faults, reportFault } = faultRecorder();

    await expect(
      runScheduledSnapshot({
        cron: HOURLY_CRON,
        logger: { log: () => undefined },
        reportFault,
        scheduledTimeMs: SCHEDULED_TIME_MS,
        service: SERVICE,
        tinybird,
      }),
    ).rejects.toThrow(/^snapshot_refresh_failed$/);

    expect(faults).toHaveLength(1);
    expect(faults[0]?.code).toBe("snapshot_refresh_failed");
    expect(faults[0]?.detail).toMatchObject({
      service: SERVICE,
      job: "snapshot-refresh",
      cron: HOURLY_CRON,
      http_status: 403,
    });
    expect(faults[0]?.detail.fault).toEqual(expect.stringContaining("TinybirdCopyError"));
  });

  it("reports no HTTP status when Tinybird never answered", async () => {
    const tinybird = new FakeTinybirdCopy(
      new TinybirdCopyError("Tinybird copy run failed: timeout"),
    );
    const { faults, reportFault } = faultRecorder();

    await expect(
      runScheduledSnapshot({
        cron: HOURLY_CRON,
        logger: { log: () => undefined },
        reportFault,
        scheduledTimeMs: SCHEDULED_TIME_MS,
        service: SERVICE,
        tinybird,
      }),
    ).rejects.toThrow(/^snapshot_refresh_failed$/);

    expect(faults).toHaveLength(1);
    expect(faults[0]?.detail).not.toHaveProperty("http_status");
  });

  it("formats Tinybird DateTime64 query parameters with millisecond precision", () => {
    expect(copyWatermarkFromScheduledTime(SCHEDULED_TIME_MS)).toBe(WATERMARK_TS);
  });
});
