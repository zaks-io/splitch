import { z } from "zod";
import {
  ExperimentConfigKVSchema,
  FlagConfigKVSchema,
  RunConfigKVSchema,
} from "./storage-schemas-kv";

export const CONFIG_SNAPSHOT_SCHEMA_VERSION = 1;
export const MAX_CONFIG_SNAPSHOT_BYTES = 20 * 1024 * 1024;
export const CONFIG_SNAPSHOT_VERSION_HEADER = "splitch-environment-version";
export const CONFIG_SNAPSHOT_LIVE_PATH = "/evaluation-live";
export const ConfigSnapshotVersionSchema = z.number().int().nonnegative();

export const ConfigSnapshotSchema = z
  .object({
    schemaVersion: z.literal(CONFIG_SNAPSHOT_SCHEMA_VERSION),
    environmentVersion: ConfigSnapshotVersionSchema,
    appId: z.string(),
    environmentId: z.string(),
    flags: z.array(FlagConfigKVSchema),
    experiments: z.array(ExperimentConfigKVSchema),
    runs: z.array(RunConfigKVSchema),
  })
  .strict();

export type ConfigSnapshot = z.infer<typeof ConfigSnapshotSchema>;

export const EnvironmentConfigSnapshotSchema = ConfigSnapshotSchema.extend({
  runs: z.array(RunConfigKVSchema.extend({ runNumber: z.number().int().positive().optional() })),
});
export type EnvironmentConfigSnapshot = z.infer<typeof EnvironmentConfigSnapshotSchema>;

const rawArray = z.custom<unknown[]>(Array.isArray);
const snapshotEnvelope = EnvironmentConfigSnapshotSchema.extend({
  flags: rawArray,
  experiments: rawArray,
  runs: rawArray,
});

/** Owns the decoded rows. Validate one row at a time so two complete object graphs never coexist. */
export function parseOwnedEnvironmentSnapshot(value: unknown): EnvironmentConfigSnapshot {
  const snapshot = snapshotEnvelope.parse(value);
  return {
    ...snapshot,
    flags: parseRows(snapshot.flags, FlagConfigKVSchema),
    experiments: parseRows(snapshot.experiments, ExperimentConfigKVSchema),
    runs: parseRows(snapshot.runs, EnvironmentConfigSnapshotSchema.shape.runs.element),
  };
}

function parseRows<T>(rows: unknown[], schema: z.ZodType<T>): T[] {
  for (let index = 0; index < rows.length; index++) rows[index] = schema.parse(rows[index]);
  return rows as T[];
}
