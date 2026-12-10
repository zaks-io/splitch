import { CURRENT_ANALYSIS_VERSION, SUPPORTED_ANALYSIS_VERSIONS } from "@splitch/contracts";
import {
  type CommitmentIntent,
  type ResolvedRunCommitments,
  resolveRunCommitments,
} from "./experiment-start-commitments";
import { validationErrors } from "./flag-definition-errors";

/**
 * The decision spec a Run freezes at Start (ADR-0003): confidence level, horizon
 * mode, goal Metric family, Guardrail thresholds, Primary Dimensions. Everything
 * but the horizon is carried on the Experiment and frozen from it; the horizon
 * lives only on the Run (storage-schemas-d1-experiment.md), so it is chosen in
 * the Start request itself.
 *
 * Both checks here answer the same question — "is this draft decidable?" — and
 * both answer it BEFORE any state moves, naming the missing piece per field so
 * the caller is told what to fix rather than that something was wrong.
 */

export interface RunDecisionSpec extends ResolvedRunCommitments {
  horizon: "sequential" | "fixed";
  sampleSizeLocked: number | null;
}

function isRunHorizon(value: unknown): value is RunDecisionSpec["horizon"] {
  return value === "sequential" || value === "fixed";
}

export function runDecisionSpecFromBody(
  body: Record<string, unknown>,
  requestId: string,
): { ok: true; value: RunDecisionSpec } | { ok: false; response: Response } {
  const versionError = rejectUnsupportedRequestedAnalysisVersion(body, requestId);
  if (versionError) return { ok: false, response: versionError };
  // Absent means sequential (the documented default); anything else present is a
  // horizon the Control Plane cannot honour, and coercing it to sequential would
  // silently register a different stopping rule than the caller asked for.
  if (body.horizon !== undefined && !isRunHorizon(body.horizon)) {
    return {
      ok: false,
      response: validationErrors(requestId, [
        {
          path: ["body", "horizon"],
          message: "horizon must be 'sequential' or 'fixed'",
        },
      ]),
    };
  }
  const horizon = body.horizon === "fixed" ? "fixed" : "sequential";
  const sampleSizeLocked = typeof body.sampleSizeLocked === "number" ? body.sampleSizeLocked : null;
  if (horizon === "fixed" && sampleSizeLocked === null) {
    return {
      ok: false,
      response: validationErrors(requestId, [
        {
          path: ["body", "sampleSizeLocked"],
          message:
            "a fixed-horizon Run decides at a pre-registered sample size, so sampleSizeLocked is required when horizon is 'fixed'",
        },
      ]),
    };
  }
  // A sample size on a sequential Run would be stored and never read: sequential
  // inference is always-valid and has no horizon to reach (ADR-0014), so the
  // Run's "horizon reached" attention signal would never fire for it. Refuse
  // rather than accept a number that quietly means nothing.
  if (horizon === "sequential" && sampleSizeLocked !== null) {
    return {
      ok: false,
      response: validationErrors(requestId, [
        {
          path: ["body", "sampleSizeLocked"],
          message:
            "a sequential Run is decided by always-valid inference and never reaches a locked sample size; set horizon to 'fixed' to pre-register one",
        },
      ]),
    };
  }
  const commitments = resolveRunCommitments(body, horizon);
  if (!commitments.ok) {
    return {
      ok: false,
      response: validationErrors(requestId, [
        { path: ["body", commitments.issue.field], message: commitments.issue.message },
      ]),
    };
  }
  return { ok: true, value: { horizon, sampleSizeLocked, ...commitments.value } };
}

/**
 * Everything a Start request contributes to the Approval proposal, derived once.
 * The Approval `proposed` record and the idempotency `proposalInput` are both
 * built from this return value, so the recorded intent and the hash that
 * identifies it cannot drift: a Start replayed under the same Idempotency-Key
 * with different intent hashes differently and is refused rather than silently
 * replaying the proposal it does not match (ADR-0036).
 */
export function startProposalFields(
  body: Record<string, unknown>,
  decisionSpec: RunDecisionSpec,
): {
  startReason: string | null;
  horizon: RunDecisionSpec["horizon"];
  sampleSizeLocked: number | null;
  /** Caller intent; apply re-resolves against the Run's Metrics. */
  preRegistration: unknown;
  /** Explicit caller version pin when supplied; omitted stays undefined for legacy hash identity. */
  analysisVersion?: unknown;
} & Required<{ [Field in keyof CommitmentIntent]: unknown }> {
  const pinnedAnalysisVersion =
    body.analysisVersion !== undefined
      ? body.analysisVersion
      : body.analysis_version !== undefined
        ? body.analysis_version
        : undefined;
  return {
    startReason: typeof body.reason === "string" ? body.reason : null,
    horizon: decisionSpec.horizon,
    sampleSizeLocked: decisionSpec.sampleSizeLocked,
    // The caller's intent, not the resolved value: replay runs the same
    // resolver, so an omitted field is defaulted (and recorded as defaulted)
    // identically on both Start doors (ADR-0059). Omitted stays undefined so
    // canonical hashing drops it and a pre-ADR-0059 request keeps its
    // idempotency identity.
    targetN: body.targetN,
    plannedDurationDays: body.plannedDurationDays,
    plannedDurationOverrideReason: body.plannedDurationOverrideReason,
    preRegistration: body.preRegistration,
    ...(pinnedAnalysisVersion !== undefined ? { analysisVersion: pinnedAnalysisVersion } : {}),
  };
}

/**
 * The horizon the Approval Request recorded, replayed when a gated Start is
 * applied. An Approval that cannot be read back to the same Run config would
 * apply a different Run than the one reviewed.
 */
export function decisionSpecFromProposal(
  proposed: Record<string, unknown>,
): RunDecisionSpec | null {
  // Absent means sequential here for the same reason it does on the request:
  // it is the documented default. A proposal recorded before the horizon rode
  // the Approval carries none, and refusing it would brick every pending
  // `experiment_start` Approval Request with a remedy no operator can perform —
  // a frozen proposal cannot be edited to add the field (ADR-0036).
  const proposedHorizon = proposed.horizon ?? "sequential";
  if (!isRunHorizon(proposedHorizon)) return null;
  const horizon = proposedHorizon;
  const sampleSizeLocked =
    typeof proposed.sampleSizeLocked === "number" ? proposed.sampleSizeLocked : null;
  // The same pairing the ungated Start refuses with a 400. A proposal that
  // breaks it is a malformed row, and applying it would store a stopping rule
  // the ungated path would never have written.
  if ((horizon === "fixed") !== (sampleSizeLocked !== null)) return null;
  // If the proposer explicitly pinned an analysis version, verify it still
  // matches CURRENT_ANALYSIS_VERSION at apply time so a pending Approval cannot
  // silently open under a newer engine version after an upgrade (ADR-0059).
  const pinnedVersion =
    proposed.analysisVersion !== undefined ? proposed.analysisVersion : proposed.analysis_version;
  if (pinnedVersion !== undefined && pinnedVersion !== CURRENT_ANALYSIS_VERSION) {
    return null;
  }
  // A proposal recorded before Run commitments rode the Approval carries none
  // of these fields. It resolves exactly like a Start that omitted them: the
  // Run is opened now, under the current defaults, recorded as defaulted.
  const commitments = resolveRunCommitments(proposed, horizon);
  if (!commitments.ok) return null;
  return { horizon, sampleSizeLocked, ...commitments.value };
}

/**
 * The Run columns a resolved decision spec writes, shared by both Start doors.
 * The analysis version is stamped here, when the Run opens, rather than carried
 * on the proposal: no evidence exists before Start, so a pending Approval
 * applied after a version change has nothing an older version could have read.
 */
export function runCommitmentColumns(
  spec: RunDecisionSpec,
  preRegistrationJson: string | null = null,
) {
  if (!SUPPORTED_ANALYSIS_VERSIONS.includes(CURRENT_ANALYSIS_VERSION)) {
    throw new Error(
      `CURRENT_ANALYSIS_VERSION ${JSON.stringify(CURRENT_ANALYSIS_VERSION)} is not in SUPPORTED_ANALYSIS_VERSIONS`,
    );
  }
  return {
    horizon: spec.horizon,
    sampleSizeLocked: spec.sampleSizeLocked,
    analysisVersion: CURRENT_ANALYSIS_VERSION,
    targetN: spec.targetN,
    targetNSource: spec.targetNSource,
    plannedDurationDays: spec.plannedDurationDays,
    plannedDurationOverrideReason: spec.plannedDurationOverrideReason,
    preRegistration: preRegistrationJson,
  };
}

/**
 * Start always stamps CURRENT. A caller-supplied version is accepted only when
 * it names CURRENT_ANALYSIS_VERSION; older supported versions or unknown ones
 * fail loud rather than silently opening under a different engine (ADR-0036 / ADR-0059).
 */
function rejectUnsupportedRequestedAnalysisVersion(
  body: Record<string, unknown>,
  requestId: string,
): Response | null {
  const field =
    "analysisVersion" in body
      ? "analysisVersion"
      : "analysis_version" in body
        ? "analysis_version"
        : null;
  if (field === null) return null;
  const requested = body[field];
  if (requested === CURRENT_ANALYSIS_VERSION) {
    return null;
  }
  return validationErrors(requestId, [
    {
      path: ["body", field],
      message: `analysis_version for new Runs must be ${CURRENT_ANALYSIS_VERSION}; received ${JSON.stringify(requested)}`,
    },
  ]);
}
