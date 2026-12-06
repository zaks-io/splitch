import {
  type RunAttentionRef,
  runAttentionKey,
  SUPPORTED_ANALYSIS_VERSIONS,
} from "@splitch/contracts";
import { AnalysisIsolationError, AnalysisProvenanceError } from "./results-errors";
import { rowObject, stringField } from "./results-row-fields";
import { type TinybirdReadTransport, tinybirdDateTime64 } from "./tinybird";

// Change this when the summary projection or the interpretation of its evidence changes.
const SUMMARY_VERSION = 2;

export interface RunAttentionEvidence {
  key: string;
  dataWatermark: string | null;
  configHash: string;
  analysisVersion: string | null;
  supported: boolean;
}

export async function readRunAttentionEvidence(
  tinybird: TinybirdReadTransport,
  appId: string,
  runs: readonly RunAttentionRef[],
  readAt: number,
): Promise<Map<string, RunAttentionEvidence>> {
  const keys = runs.map(runAttentionKey);
  const expected = new Set(keys);
  const evidence = new Map<string, RunAttentionEvidence>();
  const rows = await tinybird.readPipe(
    "analysis_run_attention_evidence",
    {
      app_id: appId,
      run_keys: `[${keys.join(",")}]`,
      read_at: tinybirdDateTime64(new Date(readAt).toISOString()),
    },
    { method: "POST" },
  );
  for (const value of rows) {
    const row = rowObject(value);
    if (stringField(row, "app_id") !== appId) throw new AnalysisIsolationError();
    const key = runAttentionKey({
      environmentId: stringField(row, "environment_id"),
      experimentId: stringField(row, "experiment_id"),
      runId: stringField(row, "run_id"),
    });
    if (!expected.delete(key)) {
      throw new AnalysisProvenanceError("Run attention evidence was duplicated or out of scope");
    }
    const dataWatermark = nullableString(row, "data_watermark");
    const analysisVersion = nullableString(row, "analysis_version");

    const configHash = stringField(row, "config_hash");
    evidence.set(key, {
      key: JSON.stringify([
        SUMMARY_VERSION,
        configHash,
        analysisVersion,
        stringField(row, "evidence_version"),
      ]),
      dataWatermark,
      analysisVersion,
      supported: analysisVersion === null || SUPPORTED_ANALYSIS_VERSIONS.includes(analysisVersion),
      configHash,
    });
  }
  return evidence;
}

function nullableString(row: Record<string, unknown>, field: string): string | null {
  return row[field] === null ? null : stringField(row, field);
}
