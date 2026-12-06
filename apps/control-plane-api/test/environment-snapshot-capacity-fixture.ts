import { MAX_CONFIG_SNAPSHOT_BYTES } from "@splitch/contracts";
import { expect } from "vitest";

export async function reserveSnapshotCapacity(
  d1: D1Database,
  environmentId: string,
  remainingBytes: number,
) {
  await d1
    .prepare(
      `INSERT OR IGNORE INTO environment_snapshot_totals (environment_id, envelope_bytes)
     SELECT environment_id, envelope_bytes FROM environment_snapshot_envelopes WHERE environment_id = ?`,
    )
    .bind(environmentId)
    .run();
  await d1
    .prepare(
      `UPDATE environment_snapshot_totals
     SET envelope_bytes = ? - payload_bytes
       - max(0, flag_count - 1) - max(0, experiment_count - 1) - max(0, run_count - 1)
     WHERE environment_id = ?`,
    )
    .bind(MAX_CONFIG_SNAPSHOT_BYTES - remainingBytes, environmentId)
    .run();
}

export async function measuredSnapshotBytes(d1: D1Database, environmentId: string) {
  const bytes = await d1
    .prepare(
      `SELECT envelope_bytes + payload_bytes
       + max(0, flag_count - 1) + max(0, experiment_count - 1) + max(0, run_count - 1) AS bytes
     FROM environment_snapshot_totals WHERE environment_id = ?`,
    )
    .bind(environmentId)
    .first<number>("bytes");
  if (bytes === null) throw new Error("Missing Environment snapshot capacity");
  return bytes;
}

export const snapshotCapacityIssue = {
  code: "ENVIRONMENT_SNAPSHOT_TOO_LARGE",
  message: expect.stringContaining("20 MiB"),
};

export function largeRules(count: number, flagId: string, variantId: string) {
  const value = "ø".repeat(512 * 1024);
  return Array.from({ length: count }, (_, priority) => ({
    id: `rule-big-${priority}`,
    flagId,
    priority,
    variantId,
    conditions: [{ attribute: "name", operator: "eq" as const, value }],
  }));
}
