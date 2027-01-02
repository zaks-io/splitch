/**
 * The committed Flag Configuration, read without the lag of `flag_config_get`.
 *
 * `flag_config_get` may serve the previous version for up to 62 seconds, and from a
 * different isolate on every call (ADR-0052). It therefore cannot prove that a refusal
 * changed nothing: it can hide a real change, or show an older version than the baseline.
 * An Approval Request records the committed Flag Configuration as `diff.current`, so this
 * proposes a change, reads that and declines it. Nothing is ever applied.
 */

import assert from "node:assert/strict";

import { DEFAULT_VARIANT } from "./constants.mjs";
import {
  getApprovalRequest,
  patchFlagConfig,
  requireOk,
  requireRefused,
  reviewApprovalRequest,
} from "./control-plane.mjs";

/** `label` must be unique within a run: it is the proposal's idempotency key. */
export async function readCommittedFlagConfig(deps, appId, environmentId, flagId, label) {
  const proposal = requireRefused(
    await patchFlagConfig(
      deps,
      appId,
      environmentId,
      flagId,
      { availableVariantNames: [DEFAULT_VARIANT] },
      `committed-${label}`,
    ),
    `${label}: proposal to read the committed Flag Configuration`,
  );
  assert.equal(
    proposal.code,
    "APPROVAL_REVIEW_REQUIRED",
    `${label}: reading the committed Flag Configuration needs a confirm-gated Environment`,
  );
  const approvalRequestId = proposal.details?.approvalRequestId;
  assert.ok(approvalRequestId, `${label}: proposal omitted details.approvalRequestId`);

  const { diff } = await getApprovalRequest(deps, appId, approvalRequestId);
  requireOk(
    await reviewApprovalRequest(deps, appId, approvalRequestId, "decline", `committed-${label}`),
    `${label}: decline of the proposal`,
  );
  assert.ok(
    Number.isInteger(diff?.current?.version),
    `${label}: Approval Request recorded no committed version`,
  );
  return diff.current;
}
