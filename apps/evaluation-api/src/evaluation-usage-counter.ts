import {
  EVALUATION_USAGE_FLUSH_KIND,
  EVALUATION_USAGE_FLUSH_MAX_BYTES,
  EVALUATION_USAGE_FLUSH_MAX_ROWS,
  type EvaluationUsageFlush,
} from "@splitch/contracts";
import type { AppIdentityAdmission } from "./app-identity-traffic";
import { sdkRuntime } from "./evaluate-response";
import type { EvaluationUsageScope } from "./evaluation-usage";

type UsageRow = EvaluationUsageFlush["rows"][number];
type FlushScope = Pick<
  EvaluationUsageFlush,
  "organizationId" | "appId" | "environmentId" | "identityVersion" | "minuteMs"
>;
interface UsageQueue {
  send(message: EvaluationUsageFlush, options: { contentType: "json" }): Promise<unknown>;
}

type UsageFlushFaultReporter = (code: string, detail: Record<string, unknown>) => void;

type UsageGroup = { scope: FlushScope; rows: Map<string, UsageRow> };

export type RecordEvaluationUsage = (
  scope: EvaluationUsageScope,
  admission: Pick<AppIdentityAdmission, "identityVersion">,
  request: Request,
  usage: Omit<UsageRow, "sdkRuntime">,
) => void;

export class EvaluationUsageCounter {
  private groups = new Map<string, UsageGroup>();

  record(
    scope: Parameters<RecordEvaluationUsage>[0],
    admission: Parameters<RecordEvaluationUsage>[1],
    request: Request,
    usage: Parameters<RecordEvaluationUsage>[3],
    queue: UsageQueue | undefined,
    waitUntil: (promise: Promise<void>) => void,
    reportFault: UsageFlushFaultReporter,
  ): void {
    if (usage.evaluationCount === 0) return;
    const minuteMs = Math.floor(Date.now() / 60_000) * 60_000;
    const flushScope = { ...scope, identityVersion: admission.identityVersion, minuteMs };
    const scopeKey = JSON.stringify(flushScope);
    const runtime = sdkRuntime(request);
    const rowKey = JSON.stringify([usage.flagKey, runtime, usage.isBatch, usage.hasExposure]);
    const idle = this.groups.size === 0;
    let group = this.groups.get(scopeKey);
    if (group === undefined) {
      group = { scope: flushScope, rows: new Map() };
      this.groups.set(scopeKey, group);
    }
    const row = group.rows.get(rowKey);
    if (row === undefined) {
      group.rows.set(rowKey, { ...usage, sdkRuntime: runtime });
    } else {
      row.evaluationCount += usage.evaluationCount;
    }
    if (idle) waitUntil(this.flushAfterDelay(queue, reportFault));
  }

  private async flushAfterDelay(
    queue: UsageQueue | undefined,
    reportFault: UsageFlushFaultReporter,
  ): Promise<void> {
    await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
    const groups = this.groups;
    this.groups = new Map();
    await Promise.all(
      [...groups.values()].map(({ scope, rows }) =>
        flushGroup(scope, rows.values(), queue, reportFault),
      ),
    );
  }
}

async function flushGroup(
  scope: FlushScope,
  rows: Iterable<UsageRow>,
  queue: UsageQueue | undefined,
  reportFault: UsageFlushFaultReporter,
): Promise<void> {
  const encoder = new TextEncoder();
  let message = newFlush(scope);
  const overhead = encoder.encode(JSON.stringify(message)).byteLength;
  let bytes = overhead;
  for (const row of rows) {
    const rowBytes = encoder.encode(JSON.stringify(row)).byteLength;
    if (rowBytes + overhead > EVALUATION_USAGE_FLUSH_MAX_BYTES) {
      logLostCount(reportFault, message, row.evaluationCount, "row_exceeds_message_limit");
      continue;
    }
    if (
      (message.rows.length > 0 && bytes + rowBytes + 1 > EVALUATION_USAGE_FLUSH_MAX_BYTES) ||
      message.rows.length === EVALUATION_USAGE_FLUSH_MAX_ROWS
    ) {
      await sendFlush(queue, message, reportFault);
      message = newFlush(scope);
      bytes = overhead;
    }
    bytes += rowBytes + (message.rows.length === 0 ? 0 : 1);
    message.rows.push(row);
  }
  if (message.rows.length > 0) await sendFlush(queue, message, reportFault);
}

function newFlush(scope: FlushScope): EvaluationUsageFlush {
  return { kind: EVALUATION_USAGE_FLUSH_KIND, flushId: crypto.randomUUID(), ...scope, rows: [] };
}

async function sendFlush(
  queue: UsageQueue | undefined,
  message: EvaluationUsageFlush,
  reportFault: UsageFlushFaultReporter,
): Promise<void> {
  const evaluationCount = message.rows.reduce((count, row) => count + row.evaluationCount, 0);
  if (queue === undefined) {
    logLostCount(reportFault, message, evaluationCount, "queue_binding_unavailable");
    return;
  }
  try {
    await queue.send(message, { contentType: "json" });
  } catch {
    // A rejected send can mean the Queue accepted the message and lost the acknowledgment.
    logLostCount(reportFault, message, evaluationCount, "queue_send_failed");
  }
}

function logLostCount(
  reportFault: UsageFlushFaultReporter,
  message: EvaluationUsageFlush,
  evaluationCount: number,
  reason: string,
): void {
  reportFault("evaluation_usage_flush_failed", {
    reason,
    flushId: message.flushId,
    organizationId: message.organizationId,
    appId: message.appId,
    environmentId: message.environmentId,
    lostEvaluationCount: evaluationCount,
  });
}
