import {
  type ApprovalOperation,
  ApprovalOperationSchema,
  type ApprovalPolicyContext,
  ApprovalPolicyContextSchema,
  type ApprovalRequest,
} from "@splitch/contracts";
import { type ApprovalCommit, appScope } from "@splitch/db";
import { requireAppAdmin } from "./app-authz";
import { approvalReviewId } from "./approval-canonical";
import { flagConfigurationApplication } from "./approval-flag-configuration-proposal";
import { approvalRequestProjection } from "./approval-model";
import { isFlagConfigurationOperation, resultingVersionFor } from "./approval-resulting-version";
import {
  approvalNotFound,
  materializeStale,
  projectedResult,
  recordApplicationFailure,
  requiredAuthDoor,
  resolvedError,
  resolveUnapplicable,
  reviewForbidden,
} from "./approval-review-outcomes";
import { rowTargetVersion } from "./approval-row-target";
import type {
  ApplicationOutcome,
  ApplicationTargetState,
  ApprovalRequestRow,
  ApprovalResult,
  ApprovalServiceDeps,
  ReviewApprovalInput,
} from "./approval-service-types";
import { currentPolicyProjection } from "./approval-target";
import { auditContext } from "./audit-context";
import { isSnapshotSizeRefusal, snapshotSizeError } from "./config-store-snapshot-size";
import { mapApprovedFlagConfigFailure } from "./map-approved-flag-config-failure";

export async function prepareAndApplyApproval(
  deps: ApprovalServiceDeps,
  row: ApprovalRequestRow,
  input: ReviewApprovalInput,
  requestHash: string,
  now: string,
  contexts: ApprovalPolicyContext[],
  policyGuards: ApprovalPolicyContext[],
): Promise<ApprovalResult> {
  const operation = ApprovalOperationSchema.parse(row.operation);
  const resource = resultingResource(row, operation);
  const resultingVersion = await resultingVersionFor(
    deps.repo,
    row,
    operation,
    contexts,
    resource.id,
  );
  if (!resultingVersion) {
    return { ok: false, response: approvalNotFound(input.requestId) };
  }
  const commit: ApprovalCommit = {
    audit: auditContext(input.principal, input.requestId, now),
    requestId: row.id,
    reviewId: approvalReviewId(new Date(now).getTime()),
    action: "approve_and_apply",
    reviewedBy: input.principal.id,
    reviewedVia: requiredAuthDoor(input.principal),
    reviewedAt: now,
    reason: input.reason,
    idempotencyKey: input.idempotencyKey,
    requestHash,
    resultingTargetVersion: resultingVersion,
    resultingResourceType: resource.type,
    resultingResourceId: resource.id,
    policyContexts: policyGuards,
  };
  return applyAndProject(deps, row, commit, input);
}

async function applyAndProject(
  deps: ApprovalServiceDeps,
  row: ApprovalRequestRow,
  commit: ApprovalCommit,
  input: ReviewApprovalInput,
): Promise<ApprovalResult> {
  const attempted = await attemptApplication(deps, row, commit, input);
  if (attempted) return attempted;

  const current = await deps.repo.approvals.getRequest(appScope(row.appId), row.id);
  if (current?.status === "applied") {
    return projectedResult(deps, row.appId, row.id, input.requestId);
  }
  if (current?.status && current.status !== "pending") {
    return { ok: false, response: await resolvedError(deps, current, input.requestId) };
  }
  return staleAfterLostApply(deps, row, commit, input);
}

/**
 * Run the proposal against its target and answer only when the attempt itself
 * decides the Review. `null` means "no verdict here" — a lost guard or a
 * `notApplied` outcome, both of which the caller settles by re-reading the
 * stored status rather than by trusting what this attempt observed.
 */
async function attemptApplication(
  deps: ApprovalServiceDeps,
  row: ApprovalRequestRow,
  commit: ApprovalCommit,
  input: ReviewApprovalInput,
): Promise<ApprovalResult | null> {
  const internalFailure = (targetState: ApplicationTargetState) =>
    recordApplicationFailure(
      deps,
      row,
      commit,
      { code: "INTERNAL_SERVER_ERROR" as const, details: {} },
      targetState,
      input.requestId,
    );
  let application: ApplicationOutcome | undefined;
  try {
    const request = await approvalRequestProjection(deps.repo, row);
    application = isFlagConfigurationOperation(request.operation)
      ? await applyFlagConfiguration(deps, request, commit)
      : await deps.applyOther?.(request, commit);
  } catch (cause) {
    const current = await deps.repo.approvals.getRequest(appScope(row.appId), row.id);
    if (current?.status === "applied") throw cause;
    if (isSnapshotSizeRefusal(cause)) {
      return recordApplicationFailure(
        deps,
        row,
        commit,
        snapshotSizeError(),
        "rolled_back",
        input.requestId,
      );
    }
    // An exception can land on either side of the target write, and nothing
    // here observed which. Guessing "rolled back" would tell an operator there
    // is nothing to clean up when there may be.
    return internalFailure("unknown");
  }
  // No applier is bound for this operation, so nothing ran against the target.
  if (!application) return internalFailure("rolled_back");
  if (application.ok) return null;
  if ("unapplicable" in application) {
    return resolveUnapplicable(deps, row, commit, input.requestId, application.unapplicable);
  }
  // A `notApplied` outcome falls through to the caller's reconciliation, which
  // reads the stored status and answers applied / resolved / stale.
  if ("notApplied" in application) return null;
  return recordApplicationFailure(
    deps,
    row,
    commit,
    application.error,
    application.targetState,
    input.requestId,
  );
}

async function staleAfterLostApply(
  deps: ApprovalServiceDeps,
  row: ApprovalRequestRow,
  commit: ApprovalCommit,
  input: ReviewApprovalInput,
): Promise<ApprovalResult> {
  const roleError = await requireAppAdmin(deps, row.appId, input.principal, input.requestId);
  if (roleError) {
    return {
      ok: false,
      response: reviewForbidden(row.id, input.action, "ROLE_NOT_ALLOWED", input.requestId),
    };
  }
  const contexts = ApprovalPolicyContextSchema.array().parse(JSON.parse(row.policyContexts));
  const currentPolicy = await currentPolicyProjection(deps.repo, row.appId, contexts);
  if (
    input.principal.id === row.proposedBy &&
    currentPolicy.some((context) => context.level === "approve")
  ) {
    return {
      ok: false,
      response: reviewForbidden(row.id, input.action, "SELF_REVIEW_NOT_ALLOWED", input.requestId),
    };
  }
  const currentVersion = await rowTargetVersion(deps.repo, row, contexts, row.diff);
  if (currentVersion === row.targetVersion) {
    return recordApplicationFailure(
      deps,
      row,
      commit,
      // A Start can lose its Metric-definition guard while the draft still
      // names the same Metric IDs. A fresh review can prepare those definitions again.
      row.operation === "experiments_start"
        ? { code: "SERVICE_UNAVAILABLE", details: { retryAfterMs: 0 } }
        : { code: "INTERNAL_SERVER_ERROR", details: {} },
      // Not an inference: the target version was just re-read and still equals
      // the version the proposal was minted against, so the target did not move.
      "rolled_back",
      input.requestId,
    );
  }
  return materializeStale(
    deps,
    row,
    {
      ...input,
      appId: row.appId,
      approvalRequestId: row.id,
    },
    commit.requestHash,
    currentVersion,
  );
}

async function applyFlagConfiguration(
  deps: ApprovalServiceDeps,
  request: ApprovalRequest,
  commit: ApprovalCommit,
): Promise<ApplicationOutcome> {
  if (!deps.configStore) {
    return {
      ok: false as const,
      targetState: "rolled_back" as const,
      error: { code: "SERVICE_UNAVAILABLE" as const, details: { retryAfterMs: 1000 } },
    };
  }
  const environmentId = request.policyContexts[0]?.environmentId;
  const { proposed, diffEntries } = flagConfigurationApplication(request);
  if (!environmentId) {
    return {
      ok: false as const,
      targetState: "rolled_back" as const,
      error: { code: "INTERNAL_SERVER_ERROR" as const, details: {} },
    };
  }
  const result = await deps.configStore
    .writerFor(request.appId, environmentId)
    .applyApprovedFlagConfig({
      // The reviewer owns an approved change, not whoever proposed it: the
      // proposal was inert until this Review landed.
      actor: { ref: commit.reviewedBy, via: "approval" },
      appId: request.appId,
      environmentId,
      flagId: proposed.flagId,
      proposed,
      diffEntries,
      approval: commit,
    });
  if (result.ok) return { ok: true as const };
  return mapApprovedFlagConfigFailure(result, proposed.flagId, environmentId, request.operation);
}

function resultingResource(
  row: ApprovalRequestRow,
  operation: ApprovalOperation,
): {
  type: "flag" | "flag_configuration" | "flag_variant" | "segment" | "experiment_run";
  id: string;
} {
  if (isFlagConfigurationOperation(operation)) {
    return { type: "flag_configuration", id: row.targetId };
  }
  if (operation === "flags_delete") return { type: "flag", id: row.targetId };
  if (operation === "segments_update") return { type: "segment", id: row.targetId };
  return operation === "experiments_start"
    ? { type: "experiment_run", id: `run_${row.id.slice(4)}` }
    : { type: "flag_variant", id: row.targetId };
}
