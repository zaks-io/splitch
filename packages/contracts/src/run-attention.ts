import { z } from "@hono/zod-openapi";
import type { StatsOutput } from "./stats-result-contract";

export const RUN_ATTENTION_BATCH_LIMIT = 200;

const RunAttentionRefSchema = z.strictObject({
  environmentId: z.string().min(1).max(128),
  experimentId: z.string().min(1).max(128),
  runId: z.string().min(1).max(128),
});
export type RunAttentionRef = z.infer<typeof RunAttentionRefSchema>;

export function runAttentionKey(run: RunAttentionRef): string {
  return JSON.stringify([run.environmentId, run.experimentId, run.runId]);
}

export const RunAttentionBatchRequestSchema = z.strictObject({
  runs: z
    .array(RunAttentionRefSchema)
    .min(1)
    .max(RUN_ATTENTION_BATCH_LIMIT)
    .refine((runs) => new Set(runs.map(runAttentionKey)).size === runs.length, "Duplicate Run"),
});

export const RunAttentionSummarySchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("no_data") }),
  z.strictObject({
    state: z.literal("ready"),
    srm: z.boolean(),
    guardrail: z.boolean(),
    multipleAssignment: z.boolean(),
    significanceReached: z.boolean(),
    horizonReached: z.boolean(),
  }),
]);
export type RunAttentionSummary = z.infer<typeof RunAttentionSummarySchema>;

export const RunAttentionBatchResponseSchema = z.strictObject({
  appId: z.string().min(1),
  items: z
    .array(
      z.strictObject({
        run: RunAttentionRefSchema,
        reading: z.union([
          RunAttentionSummarySchema,
          z.strictObject({
            state: z.literal("unavailable"),
            reason: z.enum(["missing", "stale"]),
          }),
        ]),
      }),
    )
    .max(RUN_ATTENTION_BATCH_LIMIT),
});
export type RunAttentionBatchResponse = z.infer<typeof RunAttentionBatchResponseSchema>;

// Keep the attention projection and the detailed Experiment list on the same predicates.
export function srmFiring(stats: StatsOutput): boolean {
  return (
    stats.srm.srm_is_mismatch ||
    stats.srm.activated_srm_mismatch === true ||
    stats.health.activation_balance_mismatch === true
  );
}

export function guardrailBreached(stats: StatsOutput): boolean {
  return stats.guardrail_results.some((result) => result.is_breached === true);
}
