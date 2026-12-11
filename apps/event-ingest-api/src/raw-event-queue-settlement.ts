import { serializeFault } from "@splitch/observability/worker";
import { queueRetryDelaySeconds } from "./queue-retry";
import { rawFailureChunks, requiredRawEventDeadLetterQueue } from "./raw-event-dead-letter";
import { completeRawEventPrivacy } from "./raw-event-privacy-delivery";
import type { RawEventDatasource, RawEventDelivery } from "./raw-event-queue-envelope";
import type { RawEventOutcomeCounts } from "./raw-event-queue-telemetry";
import {
  markRawEventDelivered,
  markRawEventRetryable,
  markRawEventTerminal,
  markRawEventTransferred,
  type RawEventTerminalState,
} from "./raw-event-terminal-state";
import {
  completeExposureBatch,
  completeShardedExposureEntity,
  groupExposuresByApp,
} from "./sharded-exposure-privacy";
import { tinybirdDelivery } from "./tinybird";
import { ndjsonBatches, sendNdjsonBatch } from "./tinybird-microbatch";
import type { Env } from "./types";

export async function deliverGroup(
  datasource: RawEventDatasource,
  admitted: readonly RawEventDelivery[],
  env: Env,
  outcomes: RawEventOutcomeCounts,
): Promise<void> {
  const delivery = tinybirdDelivery(env, datasource);
  if (!delivery.ok) {
    outcomes.retryable += admitted.length;
    await recordThenComplete(admitted, env, markRawEventRetryable, (item) =>
      retryRawEventMessage(item.message, new Error(delivery.error.message)),
    );
    return;
  }
  for (const microbatch of ndjsonBatches(admitted, (item) => item.rows)) {
    const rowCount = microbatch.items.reduce((count, item) => count + item.rows.length, 0);
    const outcome = await sendNdjsonBatch(microbatch.body, rowCount, delivery.value);
    outcomes[outcome.kind] += microbatch.items.length;
    await settleMicrobatch(datasource, microbatch.items, outcome, env);
  }
}

async function settleMicrobatch(
  datasource: RawEventDatasource,
  items: readonly RawEventDelivery[],
  outcome: Awaited<ReturnType<typeof sendNdjsonBatch>>,
  env: Env,
): Promise<void> {
  if (outcome.kind === "delivered") {
    await recordThenComplete(items, env, markRawEventDelivered, (item) => item.message.ack());
    return;
  }
  if (outcome.kind === "retryable") {
    await recordThenComplete(items, env, markRawEventRetryable, (item) =>
      retryDelivery(item, outcome),
    );
    return;
  }
  await transferTerminalFailure(datasource, items, outcome, env);
}

async function completeAdmission(item: RawEventDelivery, env: Env): Promise<void> {
  if (item.exposure) return completeShardedExposureEntity(env, item);
  await completeRawEventPrivacy(item.datasource, item.row, item.deliveryId, env);
}

export async function settleCompletedAdmissions(
  items: readonly RawEventDelivery[],
  env: Env,
  settle: (item: RawEventDelivery) => void,
): Promise<void> {
  const entitySucceeded = new Set<RawEventDelivery>();
  const shardedExposures: RawEventDelivery[] = [];
  await Promise.all(
    items.map(async (item) => {
      if (item.exposure) shardedExposures.push(item);
      try {
        await completeAdmission(item, env);
        if (item.exposure) entitySucceeded.add(item);
        else settle(item);
      } catch (error) {
        retryRawEventMessage(item.message, error);
      }
    }),
  );
  await Promise.all(
    [...groupExposuresByApp(shardedExposures)].map(([appId, group]) =>
      settleExposureGroup(appId, group, entitySucceeded, env, settle),
    ),
  );
}

async function settleExposureGroup(
  appId: string,
  group: readonly RawEventDelivery[],
  entitySucceeded: ReadonlySet<RawEventDelivery>,
  env: Env,
  settle: (item: RawEventDelivery) => void,
): Promise<void> {
  const ready = group.filter((item) => entitySucceeded.has(item));
  try {
    await completeExposureBatch(env, appId, group);
    for (const item of ready) settle(item);
  } catch (error) {
    for (const item of ready) retryRawEventMessage(item.message, error);
  }
}

export async function recordThenComplete(
  items: readonly RawEventDelivery[],
  env: Env,
  record: (env: Env, row: Record<string, unknown>, deliveryId: string) => Promise<void>,
  settle: (item: RawEventDelivery) => void,
): Promise<void> {
  const recorded = await recordItems(items, env, (item) => record(env, item.row, item.deliveryId));
  await settleCompletedAdmissions(recorded, env, settle);
}

async function recordItems(
  items: readonly RawEventDelivery[],
  env: Env,
  record: (item: RawEventDelivery) => Promise<void>,
): Promise<RawEventDelivery[]> {
  const outcomes = await Promise.allSettled(items.map(record));
  const recorded: RawEventDelivery[] = [];
  const failedSharded: Array<{ item: RawEventDelivery; reason: unknown }> = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const outcome = outcomes[index];
    if (!item || !outcome) continue;
    if (outcome.status === "fulfilled") recorded.push(item);
    else if (item.exposure) failedSharded.push({ item, reason: outcome.reason });
    else retryRawEventMessage(item.message, outcome.reason);
  }
  if (failedSharded.length > 0) {
    const reasons = new Map(failedSharded.map(({ item, reason }) => [item, reason]));
    await settleCompletedAdmissions(
      failedSharded.map(({ item }) => item),
      env,
      (item) => retryRawEventMessage(item.message, reasons.get(item)),
    );
  }
  return recorded;
}

function retryDelivery(
  item: RawEventDelivery,
  outcome: Extract<Awaited<ReturnType<typeof sendNdjsonBatch>>, { kind: "retryable" }>,
): void {
  const error = new Error(outcome.reason);
  console.error("event-ingest-api raw event delivery failed", {
    datasource: item.datasource,
    queueMessageId: item.message.id,
    attempts: item.message.attempts,
    errorMessage: serializeFault(error),
  });
  item.message.retry({
    delaySeconds:
      outcome.retryAfterSeconds !== undefined
        ? Math.min(Math.max(outcome.retryAfterSeconds, 0), 43_200)
        : queueRetryDelaySeconds(item.message.attempts, item.message.id),
  });
}

async function transferTerminalFailure(
  datasource: RawEventDatasource,
  items: readonly RawEventDelivery[],
  outcome: Extract<
    Awaited<ReturnType<typeof sendNdjsonBatch>>,
    { kind: "indeterminate" | "poison" }
  >,
  env: Env,
): Promise<void> {
  const terminal = { classification: outcome.kind, reason: outcome.reason } as const;
  const marked = await recordItems(items, env, (item) =>
    markRawEventTerminal(env, item.row, item.deliveryId, terminal),
  );
  const chunks = rawFailureChunks(marked, terminal);
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index] ?? [];
    try {
      const queue = requiredRawEventDeadLetterQueue(env, datasource, items[0]?.exposure?.shard);
      await queue.sendBatch(chunk.map((entry) => ({ body: entry.envelope })));
      const transferred = await recordItems(
        chunk.map((entry) => entry.item),
        env,
        (item) => markRawEventTransferred(env, item.row, item.deliveryId),
      );
      await settleCompletedAdmissions(transferred, env, (item) => item.message.ack());
    } catch (error) {
      await retryTerminalTransfer(
        chunks
          .slice(index)
          .flat()
          .map(({ item }) => item),
        env,
        error,
      );
      return;
    }
  }
  console.error("event-ingest-api raw event deliveries transferred for operator review", {
    datasource,
    classification: outcome.kind,
    reason: outcome.reason,
    rowCount: marked.reduce((count, item) => count + item.rows.length, 0),
    chunkCount: chunks.length,
  });
}

export async function resumeTerminalFailure(
  item: RawEventDelivery,
  terminal: RawEventTerminalState,
  env: Env,
): Promise<void> {
  if (!terminal.transferred) {
    const entry = rawFailureChunks([item], terminal)[0]?.[0];
    if (!entry) throw new Error("Raw event terminal failure envelope is unavailable");
    try {
      await requiredRawEventDeadLetterQueue(env, item.datasource, item.exposure?.shard).send(
        entry.envelope,
      );
      await markRawEventTransferred(env, item.row, item.deliveryId);
    } catch (error) {
      await retryTerminalTransfer([item], env, error);
      return;
    }
  }
  await settleCompletedAdmissions([item], env, (completed) => completed.message.ack());
}

async function retryTerminalTransfer(items: readonly RawEventDelivery[], env: Env, error: unknown) {
  // The terminal record survives the permit. A redelivery rechecks the generation and
  // resumes its DLQ handoff without starting another Tinybird append.
  const sharded = items.filter((item) => item.exposure);
  for (const item of items) if (!item.exposure) retryRawEventMessage(item.message, error);
  await settleCompletedAdmissions(sharded, env, (item) =>
    retryRawEventMessage(item.message, error),
  );
}

export function retryRawEventMessage(
  message: Message<Record<string, unknown>>,
  error: unknown,
): void {
  console.error("event-ingest-api raw event queue admission failed", {
    queueMessageId: message.id,
    attempts: message.attempts,
    errorMessage: serializeFault(error),
  });
  message.retry({ delaySeconds: queueRetryDelaySeconds(message.attempts, message.id) });
}
