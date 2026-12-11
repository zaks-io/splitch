import {
  type ExperimentConfigKV,
  ExperimentConfigKVSchema,
  experimentConfigKey,
  kvEnvelope,
  type RunConfigKV,
  RunConfigKVSchema,
  runConfigKey,
} from "@splitch/contracts";
import { serializeFault } from "@splitch/observability/worker";
import { emptyError, serviceUnavailable, validationError } from "./errors";
import type { CredentialScope, Env, Outcome, RunScope } from "./types";

const ExperimentConfigEnvelope = kvEnvelope(ExperimentConfigKVSchema);
const RunConfigEnvelope = kvEnvelope(RunConfigKVSchema);

/**
 * Validate the FIRE-TIME run identity carried in the payload. `run_id` is
 * stamped at SDK fire-time by the Evaluation Worker and is never inferred at
 * ingest time (exposure-pipeline.md, edge-ingest-contract.md §run_id stamping):
 * re-deriving it from the live-run pointer here would relabel an exposure that
 * raced a Run boundary, contaminating the new Run's first-touch counts. Run
 * config blobs persist after a Run ends (only the live-run pointer is
 * deleted), so a legitimate late exposure still validates.
 */
export async function loadRunScope(
  env: Env,
  scope: CredentialScope,
  experimentId: string,
  idType: string,
  runId: string,
  reserved?: { variantName: unknown },
): Promise<Outcome<RunScope>> {
  if (!env.CONFIG_STORE) {
    return { ok: false, error: serviceUnavailable("CONFIG_STORE binding is unavailable") };
  }

  const experiment = await readExperiment(env.CONFIG_STORE, scope, experimentId);
  if (!experiment.ok) return experiment;

  const run = await readRun(env.CONFIG_STORE, scope, experimentId, runId);
  if (!run.ok) return run;

  const targetingKeyType = await readTargetingKeyType(
    env,
    scope,
    experiment.value,
    runId,
    reserved !== undefined,
  );
  if (!targetingKeyType.ok) return targetingKeyType;
  if (targetingKeyType.value !== idType) {
    return {
      ok: false,
      error: validationError(
        reserved ? "idType does not match the Run" : "idType does not match the Experiment",
        ["body", "idType"],
      ),
    };
  }
  if (reserved && !run.value.variantSet.some((variant) => variant.name === reserved.variantName)) {
    return {
      ok: false,
      error: validationError("variantName does not belong to the Run", ["body", "variantName"]),
    };
  }

  return { ok: true, value: { runId, idType: targetingKeyType.value } };
}

async function readTargetingKeyType(
  env: Env,
  scope: CredentialScope,
  experiment: ExperimentConfigKV,
  runId: string,
  reserved: boolean,
): Promise<Outcome<string>> {
  // The Control Plane freezes this field while the Experiment points to this Run.
  if (!reserved || experiment.liveRunId === runId) {
    return { ok: true, value: experiment.targetingKeyType };
  }
  // Ended Run configs stay in KV, with their frozen Targeting Key type in D1.
  try {
    const writer = env.CONFIG_STORE_WRITER?.getByName(`${scope.appId}:${scope.environmentId}`);
    const idType = await writer?.readRunTargetingKeyType?.(
      scope.appId,
      scope.environmentId,
      experiment.id,
      runId,
    );
    if (idType === null) {
      return { ok: false, error: emptyError("RUN_NOT_FOUND", "Run config not found") };
    }
    if (typeof idType === "string" && idType.length > 0) return { ok: true, value: idType };
  } catch (cause) {
    console.warn("retained_run_targeting_key_read_failed", { fault: serializeFault(cause) });
  }
  return { ok: false, error: serviceUnavailable("Run Targeting Key type is unavailable") };
}

async function readExperiment(
  kv: KVNamespace,
  scope: CredentialScope,
  experimentId: string,
): Promise<Outcome<ExperimentConfigKV>> {
  const raw = await kv.get(
    experimentConfigKey(scope.appId, scope.environmentId, experimentId),
    "text",
  );
  if (raw === null) {
    return { ok: false, error: emptyError("EXPERIMENT_NOT_FOUND", "Experiment config not found") };
  }

  try {
    const parsed = ExperimentConfigEnvelope.parse(JSON.parse(raw)).data;
    if (parsed.id !== experimentId || parsed.environmentId !== scope.environmentId) {
      return { ok: false, error: emptyError("INTERNAL_SERVER_ERROR", "Experiment scope mismatch") };
    }
    return { ok: true, value: parsed };
  } catch {
    return {
      ok: false,
      error: emptyError("INTERNAL_SERVER_ERROR", "Experiment config is invalid"),
    };
  }
}

async function readRun(
  kv: KVNamespace,
  scope: CredentialScope,
  experimentId: string,
  runId: string,
): Promise<Outcome<RunConfigKV>> {
  const raw = await kv.get(runConfigKey(scope.appId, scope.environmentId, runId), "text");
  if (raw === null) {
    return { ok: false, error: emptyError("RUN_NOT_FOUND", "Run config not found") };
  }

  try {
    const parsed = RunConfigEnvelope.parse(JSON.parse(raw)).data;
    if (parsed.id !== runId || parsed.experimentId !== experimentId) {
      return { ok: false, error: emptyError("INTERNAL_SERVER_ERROR", "Run scope mismatch") };
    }
    return { ok: true, value: parsed };
  } catch {
    return { ok: false, error: emptyError("INTERNAL_SERVER_ERROR", "Run config is invalid") };
  }
}
