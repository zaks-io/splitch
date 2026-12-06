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
