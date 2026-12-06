import type { ApprovalRequest, ErrorCode } from "@splitch/contracts";
import { type ApprovalCommit, envScope } from "@splitch/db";
import type { ApprovalApplicationDeps } from "./approval-application";
import { json } from "./experiment-model";
import { prepareStart, startResetUnavailable } from "./experiment-start";
import { commitExperimentStart } from "./experiment-start-commit";
import { decisionSpecFromProposal } from "./experiment-start-decision-spec";
import {
  lockedGoalMetricIdsFromPrepared,
  resolveStartPreRegistration,
  runMetricIdsFromPrepared,
} from "./experiment-start-preregistration";

export async function applyExperimentStart(
  deps: ApprovalApplicationDeps,
  request: ApprovalRequest,
  commit: ApprovalCommit,
) {
  // A missing binding is transient and worth retrying; a stored Approval
  // Request with no Environment context is a malformed row and never will be.
  if (!deps.configStore) {
    return {
      ok: false as const,
      targetState: "rolled_back" as const,
      error: { code: "SERVICE_UNAVAILABLE" as const, details: { retryAfterMs: 1000 } },
    };
  }
  const environmentId = request.policyContexts[0]?.environmentId;
  if (!environmentId) return malformedProposal("policyContexts");
  const scope = envScope(request.appId, environmentId);
  const experiment = await deps.repo.experiments.getExperiment(scope, request.target.id);
  if (!experiment) {
    return {
      ok: false as const,
      targetState: "rolled_back" as const,
      error: { code: "EXPERIMENT_NOT_FOUND" as const, details: {} },
    };
  }
  const prepared = await prepareStart(deps.repo, scope, experiment, commit.reviewId);
  if (!prepared.ok) return await responseError(prepared.response);
  const decisionSpec = decisionSpecFromProposal(request.diff.proposed);
  if (!decisionSpec) return malformedProposal("decisionSpec");
  // Re-resolve the caller's intent against the Metrics this apply freezes so
  // the frozen value is what the reviewer approved (plan 2.2).
  const preRegistration = resolveStartPreRegistration(
    request.diff.proposed.preRegistration,
    runMetricIdsFromPrepared(prepared.value),
    commit.reviewId,
    decisionSpec.horizon,
    lockedGoalMetricIdsFromPrepared(prepared.value),
  );
  if (!preRegistration.ok) return await responseError(preRegistration.response);
  const committed = await commitExperimentStart(
    deps,
    deps.configStore,
    scope,
    experiment,
    prepared.value,
    {
      actor: { approval: commit },
      startReason:
        typeof request.diff.proposed.startReason === "string"
          ? request.diff.proposed.startReason
          : null,
      decisionSpec,
      preRegistrationJson: preRegistration.value === null ? null : json(preRegistration.value),
    },
  );
  if (!committed.ok) return startRunFailure(committed.reason, experiment, commit.reviewId);
  return { ok: true as const };
}

/** `prepareStart` validates and reads only; it refuses before `startRun` writes. */
async function responseError(response: Response) {
  const body = (await response.json()) as { code: ErrorCode; details: Record<string, unknown> };
  return {
    ok: false as const,
    targetState: "rolled_back" as const,
    error: { code: body.code, details: body.details },
  };
}

function startRunFailure(
  reason: "experiment_not_found" | "stale_draft" | "identity_reset",
  experiment: { id: string; liveRunId: string | null },
  reviewId: string,
) {
  if (reason === "identity_reset") return responseError(startResetUnavailable(reviewId));
  if (reason === "experiment_not_found") {
    return {
      ok: false as const,
      targetState: "rolled_back" as const,
      error: { code: "EXPERIMENT_NOT_FOUND" as const, details: {} },
    };
  }
  return {
    ok: false as const,
    targetState: "rolled_back" as const,
    error: {
      code: "EXPERIMENT_NO_DRAFT" as const,
      details: {
        experimentId: experiment.id,
        currentRunId: experiment.liveRunId,
        recommendedAction: "EDIT_DRAFT_THEN_START",
      },
    },
  };
}

function malformedProposal(field: string) {
  return {
    ok: false as const,
    targetState: "rolled_back" as const,
    error: {
      code: "VALIDATION_ERROR" as const,
      details: { field, reason: "MALFORMED_APPROVAL_PROPOSAL" },
    },
  };
}
