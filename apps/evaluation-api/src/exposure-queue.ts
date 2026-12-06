import {
  exposureQueueBinding,
  exposureQueueShard,
  shardedExposureEnvelope,
} from "@splitch/contracts";
import type { EvaluationApiEnv } from "./env";
import {
  type ExposureIngestSink,
  ExposureIngestSinkError,
  requestExposureIngest,
} from "./exposure-redemption";

export type ExposureQueueBindings = Partial<
  Record<`RAW_EVENTS_QUEUE_${number}`, Queue<Record<string, unknown>>>
>;

type ExposureQueueEnv = ExposureQueueBindings &
  Pick<EvaluationApiEnv, "EVENT_INGEST" | "EVENT_INGEST_URL" | "SPLITCH_EVENT_INGEST_TOKEN">;

export function makeShardedExposureSink(env: ExposureQueueEnv): ExposureIngestSink {
  return {
    async write(exposure, privacyCutoffAt = exposure.exposureAt) {
      try {
        const binding = exposureQueueBinding(exposureQueueShard(exposure.eventId));
        const queue = env[binding];
        if (!queue) throw new Error(`${binding} binding is unavailable`);
        const response = await requestExposureIngest(exposure, {
          endpoint: env.EVENT_INGEST_URL,
          fetcher: env.EVENT_INGEST,
          token: env.SPLITCH_EVENT_INGEST_TOKEN,
          path: "/api/internal/exposure-admission",
          reservedExposure: true,
        });
        const row: Record<string, unknown> | null = await response.json();
        if (
          row?.event_id !== exposure.eventId ||
          row.dedup_key !== `sha256:${exposure.eventId}` ||
          row.app_id !== exposure.appId ||
          row.environment_id !== exposure.environmentId ||
          row.run_id !== exposure.runId ||
          row.experiment_id !== exposure.experimentId ||
          row.id_type !== exposure.idType ||
          row.entity_family_hash !== exposure.entityFamilyHash ||
          row.variant !== exposure.variantName ||
          row.type !== exposure.type ||
          row.targeting_key_hash !== exposure.targetingKeyHash ||
          row.exposure_at !== exposure.exposureAt
        ) {
          throw new Error("Event Ingest did not admit the sealed Exposure");
        }
        await queue.send(shardedExposureEnvelope(row, privacyCutoffAt));
      } catch (cause) {
        if (cause instanceof ExposureIngestSinkError) throw cause;
        throw new ExposureIngestSinkError("Exposure queue handoff failed", { cause });
      }
    },
  };
}
