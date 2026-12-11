import { serializeFault } from "@splitch/observability/worker";
import { TinybirdCopyError, type TinybirdCopyTransport, tinybirdDateTime64 } from "./tinybird";

const SNAPSHOT_COPY_PIPE = "cp_deduped_exposures";
const SNAPSHOT_COPY_MODE = "replace";
const SNAPSHOT_JOB = "snapshot-refresh";
const SNAPSHOT_REFRESH_FAILED = "snapshot_refresh_failed";

export interface ScheduledSnapshotDeps {
  cron: string;
  logger?: Pick<Console, "log">;
  /** Reports a failed refresh as a Worker fault: a scrubbed error log and one Sentry issue. */
  reportFault: (code: string, detail: Record<string, unknown>) => void;
  scheduledTimeMs: number;
  service: string;
  tinybird: TinybirdCopyTransport;
}

export async function runScheduledSnapshot(deps: ScheduledSnapshotDeps): Promise<void> {
  try {
    const watermarkTs = copyWatermarkFromScheduledTime(deps.scheduledTimeMs);
    await deps.tinybird.runCopyPipe(SNAPSHOT_COPY_PIPE, {
      _mode: SNAPSHOT_COPY_MODE,
      copy_watermark_ts: watermarkTs,
    });
    deps.logger?.log(
      `splitch-analysis-api: Tinybird snapshot ${deps.cron} triggered at watermark ${watermarkTs}`,
    );
  } catch (cause) {
    deps.reportFault(SNAPSHOT_REFRESH_FAILED, {
      service: deps.service,
      job: SNAPSHOT_JOB,
      cron: deps.cron,
      // serializeFault withholds messages, so the status has to travel as its own field.
      ...(cause instanceof TinybirdCopyError && cause.httpStatus !== undefined
        ? { http_status: cause.httpStatus }
        : {}),
      fault: serializeFault(cause),
    });
    throw new Error(SNAPSHOT_REFRESH_FAILED);
  }
}

export function copyWatermarkFromScheduledTime(scheduledTimeMs: number): string {
  if (!Number.isFinite(scheduledTimeMs) || scheduledTimeMs < 0) {
    throw new Error("analysis-api: malformed snapshot copy watermark");
  }

  const date = new Date(scheduledTimeMs);
  if (!Number.isFinite(date.getTime())) {
    throw new Error("analysis-api: malformed snapshot copy watermark");
  }

  return tinybirdDateTime64(date.toISOString());
}
