import { type AnalysisResultsEnvelope, resolveFrozenControlIdentity } from "@splitch/contracts";

/**
 * How long after Start a Run may be missing from Analysis before that is a fault.
 * Tinybird acknowledges the Run Snapshot before a pipe can read it (4.5 to 12 seconds
 * on shared preview), and a failed append is retried by the minute cron.
 */
export const RUN_ARRIVAL_WINDOW_MS = 5 * 60_000;

interface ArrivingRun {
  id: string;
  startedAt: string;
  controlVariantId: string;
  variantSet: string;
}

/**
 * Answers `no_data` for a Run that D1 has Started but Analysis cannot read yet.
 *
 * Callers load the Run from D1 first, so RUN_NOT_FOUND here means "not arrived", not
 * "no such Run". Past the window the refusal stands: a Run Snapshot that never arrived
 * is a fault and must not look like a Run that is collecting (ADR-0036).
 */
export async function awaitingRunArrival(
  response: Response,
  run: ArrivingRun,
  now: number = Date.now(),
): Promise<Response> {
  if (response.status !== 404) return response;
  if (!(now - Date.parse(run.startedAt) < RUN_ARRIVAL_WINDOW_MS)) return response;
  const body = (await response.clone().json()) as { code?: unknown } | null;
  if (body?.code !== "RUN_NOT_FOUND") return response;
  const control = resolveFrozenControlIdentity(run.controlVariantId, run.variantSet);
  // A broken frozen Control is its own fault; never name a placeholder for it.
  if (control.state !== "frozen") return response;
  return Response.json({
    state: "no_data",
    run_id: run.id,
    control_variant: control.variant,
    missing: "exposures",
  } satisfies AnalysisResultsEnvelope);
}
