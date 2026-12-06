import { z } from "zod";

export const EVALUATION_USAGE_FLUSH_KIND = "evaluation-usage-flush-v1";
export const EVALUATION_USAGE_FLUSH_MAX_BYTES = 64_000;
export const EVALUATION_USAGE_FLUSH_MAX_ROWS = 128;
const MINUTE_MS = 60_000;

const rowSchema = z.strictObject({
  flagKey: z.string().min(1).max(255),
  sdkRuntime: z.string().min(1).max(64),
  isBatch: z.boolean(),
  hasExposure: z.boolean(),
  evaluationCount: z.int().min(1).max(0xffffffff),
});

export const EvaluationUsageFlushSchema = z.strictObject({
  kind: z.literal(EVALUATION_USAGE_FLUSH_KIND),
  flushId: z.uuid(),
  organizationId: z.string().min(1),
  appId: z.string().min(1),
  environmentId: z.string().min(1),
  identityVersion: z.string().min(1),
  minuteMs: z.int().min(0).max(8.64e15).multipleOf(MINUTE_MS),
  rows: z.array(rowSchema).min(1).max(EVALUATION_USAGE_FLUSH_MAX_ROWS),
});

export type EvaluationUsageFlush = z.infer<typeof EvaluationUsageFlushSchema>;
