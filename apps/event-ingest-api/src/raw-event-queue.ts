import { isShardedExposureQueue, requirePlatformTarget } from "@splitch/contracts";
import { serializeFault } from "@splitch/observability/worker";
import { admitEvaluationUsageFlush } from "./evaluation-usage-flush";
import { createIngestPhaseTiming } from "./ingest-phase-timing";
import { admitRawEventPrivacy } from "./raw-event-privacy-delivery";
import {
  parseRawQueueMessage,
  type RawEventDatasource,
  type RawEventDelivery,
  rawEventDatasourceForQueue,
} from "./raw-event-queue-envelope";
import {
  deliverGroup,
  recordThenComplete,
  resumeTerminalFailure,
  retryRawEventMessage,
  settleCompletedAdmissions,
} from "./raw-event-queue-settlement";
import {
  emitRawEventBatchSettlement,
  emptyRawEventOutcomeCounts,
  type RawEventOutcomeCounts,
} from "./raw-event-queue-telemetry";
import { beginRawEventAttempt, markRawEventRetryable } from "./raw-event-terminal-state";
import {
  admitExposureBatch,
  admitShardedExposureEntity,
  completeExposureBatch,
  groupExposuresByApp,
} from "./sharded-exposure-privacy";
import type { Env } from "./types";

/**
 * Queue handoff is the intake durability boundary. The consumer owns privacy
 * admission and Tinybird latency, so a slow analytics sink cannot hold an SDK
 * Evaluation response open.
 */
export async function handleRawEventQueue(
  batch: MessageBatch<Record<string, unknown>>,
  env: Env,
  ctx: ExecutionContext,
): Promise<void> {
  requirePlatformTarget(env.SPLITCH_PLATFORM_TARGET);
  const queueDatasource = rawEventDatasourceForQueue(batch.queue);
  const exposureShard = isShardedExposureQueue(batch.queue)
    ? Number(batch.queue.slice(-2))
    : undefined;
  const timing = createIngestPhaseTiming(env, {
    route: "raw_queue_settlement",
    stream: queueDatasource,
  });
  const outcomes = emptyRawEventOutcomeCounts();
  try {
    const groups = await timing.measure("admission", () =>
      admitBatch(batch.messages, queueDatasource, env, outcomes, ctx, exposureShard),
    );
    await timing.measure("delivery", async () => {
      for (const [datasource, admitted] of groups) {
        await deliverGroup(datasource, admitted, env, outcomes);
      }
    });
  } finally {
    emitRawEventBatchSettlement(timing, batch, queueDatasource, outcomes);
  }
}

async function admitBatch(
  messages: readonly Message<Record<string, unknown>>[],
  queueDatasource: RawEventDatasource,
  env: Env,
  outcomes: RawEventOutcomeCounts,
  ctx: ExecutionContext,
  exposureShard?: number,
): Promise<Map<RawEventDatasource, RawEventDelivery[]>> {
  const groups = new Map<RawEventDatasource, RawEventDelivery[]>();
  const items = messages.flatMap((message) => {
    try {
      return [parseRawQueueMessage(message, queueDatasource, exposureShard)];
    } catch (error) {
      outcomes.retryable += 1;
      retryRawEventMessage(message, error);
      return [];
    }
  });
  if (exposureShard === undefined) {
    await Promise.all(items.map((item) => admitMessage(item, env, groups, outcomes, ctx)));
    return groups;
  }
  await Promise.all(
    [...groupExposuresByApp(items)].map(async ([appId, appItems]) => {
      let admitted: ReadonlySet<string>;
      try {
        admitted = await admitExposureBatch(env, appId, appItems);
      } catch (error) {
        await completeExposureBatch(env, appId, appItems).catch((cleanupError) => {
          console.error("event-ingest-api exposure batch cleanup failed", {
            appId,
            errorMessage: serializeFault(cleanupError),
          });
        });
        outcomes.retryable += appItems.length;
        for (const item of appItems) retryRawEventMessage(item.message, error);
        return;
      }
      const suppressed = appItems.filter((item) => !admitted.has(item.deliveryId));
      outcomes.suppressed += suppressed.length;
      await settleCompletedAdmissions(suppressed, env, (item) => item.message.ack());
      await Promise.all(
        appItems
          .filter((item) => admitted.has(item.deliveryId))
          .map((item) => admitMessage(item, env, groups, outcomes, ctx)),
      );
    }),
  );
  return groups;
}

async function admitMessage(
  item: RawEventDelivery,
  env: Env,
  groups: Map<RawEventDatasource, RawEventDelivery[]>,
  outcomes: RawEventOutcomeCounts,
  ctx: ExecutionContext,
): Promise<void> {
  const { message } = item;
  const { datasource, flush, rows } = item;
  try {
    const privacy = await admitDelivery(item, env);
    if (privacy.kind === "suppressed") {
      outcomes.suppressed += 1;
      if (item.exposure) {
        return settleCompletedAdmissions([item], env, (completed) => completed.message.ack());
      }
      return message.ack();
    }
    if (privacy.kind === "delivered") {
      outcomes.delivered += 1;
      await settleCompletedAdmissions([item], env, (completed) => completed.message.ack());
      return;
    }
    if (privacy.kind === "terminal") {
      outcomes[privacy.state.classification] += 1;
      return resumeTerminalFailure(item, privacy.state, env);
    }
  } catch (error) {
    outcomes.retryable += 1;
    await settleCompletedAdmissions([item], env, (completed) =>
      retryRawEventMessage(completed.message, error),
    );
    return;
  }
  if (flush !== undefined) {
    try {
      await admitEvaluationUsageFlush(env, flush, rows, message.attempts, ctx);
    } catch (error) {
      outcomes.retryable += 1;
      await recordThenComplete([item], env, markRawEventRetryable, () =>
        retryRawEventMessage(message, error),
      );
      return;
    }
  }
  const group = groups.get(datasource) ?? [];
  group.push(item);
  groups.set(datasource, group);
}

async function admitDelivery(item: RawEventDelivery, env: Env) {
  const { datasource, row, deliveryId } = item;
  if (!item.exposure) return admitRawEventPrivacy(datasource, row, deliveryId, env);
  if (await admitShardedExposureEntity(env, item)) return { kind: "suppressed" as const };
  return beginRawEventAttempt(env, row, deliveryId);
}
