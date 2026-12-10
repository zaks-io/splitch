export type MeasurementFormState =
  | "idle"
  | "saving"
  | "saved"
  | "saved_refresh_failed"
  | "snapshot_failed"
  | "error";

export interface MeasurementPatch {
  conversionWindowMs?: number;
  metrics?: Array<{ metricId: string }>;
  guardrailMetrics?: Array<{ metricId: string }>;
}

/**
 * Emit only the measurement fields changed from the loaded Experiment snapshot
 * so two tabs editing independent fields (e.g. Secondary Metrics vs Conversion
 * Window) cannot overwrite each other's changes in D1 or Tinybird.
 */
export function buildMeasurementPatch(input: {
  initial: {
    conversionWindowMs: number;
    secondary: readonly string[];
    guardrails: readonly string[];
  };
  current: {
    conversionHours: number;
    secondary: readonly string[];
    guardrails: readonly string[];
  };
  decisionMetrics: readonly string[];
  decisionGuardrails: readonly string[];
}): MeasurementPatch {
  const nextConversionWindowMs = Math.round(input.current.conversionHours * 3_600_000);
  const patch: MeasurementPatch = {};
  if (nextConversionWindowMs !== input.initial.conversionWindowMs) {
    patch.conversionWindowMs = nextConversionWindowMs;
  }
  if (!sameIdSet(input.initial.secondary, input.current.secondary)) {
    patch.metrics = metricRefs([...input.decisionMetrics, ...input.current.secondary]);
  }
  if (!sameIdSet(input.initial.guardrails, input.current.guardrails)) {
    patch.guardrailMetrics = metricRefs([...input.decisionGuardrails, ...input.current.guardrails]);
  }
  return patch;
}

export function fullMeasurementPatch(input: {
  conversionHours: number;
  secondary: readonly string[];
  guardrails: readonly string[];
  decisionMetrics: readonly string[];
  decisionGuardrails: readonly string[];
}): MeasurementPatch {
  return {
    conversionWindowMs: Math.round(input.conversionHours * 3_600_000),
    metrics: metricRefs([...input.decisionMetrics, ...input.secondary]),
    guardrailMetrics: metricRefs([...input.decisionGuardrails, ...input.guardrails]),
  };
}

export async function saveMeasurementUpdate(
  save: () => Promise<{ ok: true; data: { runSnapshotShipped?: boolean } } | { ok: false }>,
  refresh: () => Promise<void>,
  onState: (state: MeasurementFormState) => void,
): Promise<MeasurementFormState> {
  onState("saving");
  let result: { ok: true; data: { runSnapshotShipped?: boolean } } | { ok: false };
  try {
    result = await save();
  } catch {
    onState("error");
    return "error";
  }
  if (!result.ok) {
    onState("error");
    return "error";
  }
  const snapshotFailed = result.data.runSnapshotShipped === false;
  const savedState: MeasurementFormState = snapshotFailed ? "snapshot_failed" : "saved";
  onState(savedState);
  try {
    await refresh();
  } catch {
    if (!snapshotFailed) {
      onState("saved_refresh_failed");
      return "saved_refresh_failed";
    }
  }
  return savedState;
}

function sameIdSet(left: readonly string[], right: readonly string[]): boolean {
  const a = new Set(left);
  const b = new Set(right);
  if (a.size !== b.size) return false;
  for (const id of a) {
    if (!b.has(id)) return false;
  }
  return true;
}

function metricRefs(ids: string[]) {
  return [...new Set(ids)].map((metricId) => ({ metricId }));
}
