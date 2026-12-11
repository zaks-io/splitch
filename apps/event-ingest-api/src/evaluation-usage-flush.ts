import {
  EVALUATION_USAGE_FLUSH_MAX_BYTES,
  type EvaluationUsageFlush,
  EvaluationUsageFlushSchema,
} from "@splitch/contracts";
import {
  createWorkerFaultReporter,
  workerObservabilityWithWaitUntil,
} from "@splitch/observability/worker";
import { ingestAdmissionDenial } from "./ingest-admission";
import { toEvaluationUsageTinybirdRow } from "./tinybird";
import { MAX_DELIVERY_ATTEMPTS } from "./tinybird-microbatch";
import type { Env } from "./types";

export function parseEvaluationUsageFlush(body: Record<string, unknown>) {
  if (
    new TextEncoder().encode(JSON.stringify(body)).byteLength > EVALUATION_USAGE_FLUSH_MAX_BYTES
  ) {
    throw new Error("Evaluation usage flush exceeds the Queue message size limit");
  }
  const flush = EvaluationUsageFlushSchema.parse(body);
  const serverReceivedAt = new Date(flush.minuteMs).toISOString();
  const rows = flush.rows.map((row, index) =>
    toEvaluationUsageTinybirdRow({
      ...row,
      organizationId: flush.organizationId,
      appId: flush.appId,
      environmentId: flush.environmentId,
      identityVersion: flush.identityVersion,
      eventId: `usage-flush:${flush.flushId}:${index}`,
      serverReceivedAt,
      isCached: false,
    }),
  );
  const [firstRow] = rows;
  if (firstRow === undefined) throw new Error("Evaluation usage flush has no rows");
  return { flush, rows, firstRow };
}

export async function admitEvaluationUsageFlush(
  env: Env,
  flush: EvaluationUsageFlush,
  rows: readonly Record<string, unknown>[],
  attempts: number,
  ctx: ExecutionContext,
): Promise<void> {
  const denied = await ingestAdmissionDenial(
    env.INGEST_ADMISSION_GATE,
    {
      appId: flush.appId,
      environmentId: flush.environmentId,
      ingestStream: "raw_evaluations",
    },
    rows,
    "Evaluation usage ingest admission capacity exceeded",
  );
  if (denied === null) return;
  if (attempts >= MAX_DELIVERY_ATTEMPTS) {
    const report = createWorkerFaultReporter(
      env,
      workerObservabilityWithWaitUntil("event-ingest-api", ctx),
    );
    report("evaluation_usage_flush_failed", {
      reason: "ingest_admission_exhausted",
      flushId: flush.flushId,
      organizationId: flush.organizationId,
      appId: flush.appId,
      environmentId: flush.environmentId,
      lostEvaluationCount: flush.rows.reduce((total, row) => total + row.evaluationCount, 0),
    });
  }
  throw new Error(denied.message);
}
