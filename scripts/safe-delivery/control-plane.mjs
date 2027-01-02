/**
 * Control Plane HTTP helpers for the safe-delivery tracer.
 * Only normal product operations: no direct D1/KV/Tinybird writes.
 */

import { CONFIG_READ_INTERVAL_MS, CONFIG_READ_WINDOW_MS } from "./constants.mjs";

async function controlPlaneCall(deps, method, path, body, idempotencyKey) {
  const headers = {
    authorization: `Bearer ${deps.accessToken}`,
    "content-type": "application/json",
    accept: "application/json",
  };
  if (idempotencyKey) headers["idempotency-key"] = idempotencyKey;
  const response = await deps.fetch(`${deps.controlPlaneBaseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: response.status, body: json, ok: response.ok };
}

export function requireOk(result, label) {
  if (!result.ok) {
    throw new Error(`${label} failed with HTTP ${result.status}: ${JSON.stringify(result.body)}`);
  }
  return result.body;
}

/**
 * A refusal must be a deliberate 4xx carrying a contract error code. Accepting
 * any non-2xx would let a 5xx crash masquerade as a proven guard, which is the
 * exact false green this tracer exists to rule out.
 */
export function requireRefused(result, label) {
  if (result.ok) {
    throw new Error(`${label}: expected a refusal, got HTTP ${result.status}`);
  }
  if (result.status < 400 || result.status >= 500) {
    throw new Error(
      `${label}: expected a 4xx refusal, got HTTP ${result.status}: ${JSON.stringify(result.body)}`,
    );
  }
  if (typeof result.body?.code !== "string") {
    throw new Error(
      `${label}: refusal carried no contract error code: ${JSON.stringify(result.body)}`,
    );
  }
  return result.body;
}

export async function createFlag(deps, appId, flagKey, variants, purpose) {
  const idempotencyKey = `safe-delivery-flag-create-${flagKey}`;
  return requireOk(
    await controlPlaneCall(
      deps,
      "POST",
      `/apps/${appId}/flags`,
      {
        appId,
        key: flagKey,
        name: flagKey,
        schema: { type: "string" },
        variants,
        description: `Transient safe-delivery tracer Flag (SPL-151): ${purpose}.`,
        // Transient tracer Flag: a release that its own run deletes, due within a day.
        lifecycleClass: "release",
        owner: "safe-delivery-journey",
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        idempotency_key: idempotencyKey,
      },
      idempotencyKey,
    ),
    "flags_create",
  );
}

export async function getFlagConfig(deps, appId, environmentId, flagId) {
  return requireOk(
    await controlPlaneCall(
      deps,
      "GET",
      `/apps/${appId}/envs/${environmentId}/flags/${flagId}/config`,
    ),
    "flag_config_get",
  );
}

/**
 * Read a Flag Configuration back after a write, once the read has caught up with it.
 * `written` is the write's own response. Only the version is awaited, so the caller
 * still has to prove that the contents are right.
 */
export async function getWrittenFlagConfig(deps, appId, environmentId, flagId, written) {
  if (!Number.isInteger(written?.version)) {
    throw new Error("Flag Configuration write returned no version to read back");
  }
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  // The write has already returned, so a read that starts at the deadline must be current.
  const deadline = now() + CONFIG_READ_WINDOW_MS;
  let config = await getFlagConfig(deps, appId, environmentId, flagId);
  while (config.version < written.version) {
    const remaining = deadline - now();
    if (remaining <= 0) {
      throw new Error(
        `flag_config_get still returned version ${config.version} ${CONFIG_READ_WINDOW_MS}ms after version ${written.version} was written`,
      );
    }
    await sleep(Math.min(CONFIG_READ_INTERVAL_MS, remaining));
    config = await getFlagConfig(deps, appId, environmentId, flagId);
  }
  return config;
}

/**
 * Raw PATCH so callers can inspect `approvalRequest` themselves. The kill-switch
 * proof depends on seeing `approvalRequest: null` under a `confirm` Environment,
 * so this helper must never swallow that field.
 */
export async function patchFlagConfig(deps, appId, environmentId, flagId, patch, label) {
  const idempotencyKey = `safe-delivery-flag-config-${label}-${deps.runId}`;
  return controlPlaneCall(
    deps,
    "PATCH",
    `/apps/${appId}/envs/${environmentId}/flags/${flagId}/config`,
    { ...patch, idempotency_key: idempotencyKey },
    idempotencyKey,
  );
}

export async function replaceTargetingRules(
  deps,
  appId,
  environmentId,
  flagId,
  targetingRules,
  label,
) {
  const idempotencyKey = `safe-delivery-targeting-rules-${label}-${deps.runId}`;
  return controlPlaneCall(
    deps,
    "PUT",
    `/apps/${appId}/envs/${environmentId}/flags/${flagId}/targeting-rules`,
    { targetingRules, idempotency_key: idempotencyKey },
    idempotencyKey,
  );
}

/**
 * Promote selected field groups from `fromEnvironmentId` into the target
 * Environment. `review` is the accepted inline confirm gate; omitting it against
 * a gated Environment yields 409 APPROVAL_REVIEW_REQUIRED plus an Approval
 * Request id, which is the operator's diff-inspection surface.
 */
export async function promoteFlagConfig(deps, input) {
  const idempotencyKey =
    input.idempotencyKey ?? `safe-delivery-promote-${input.label}-${deps.runId}`;
  const body = {
    fromEnvironmentId: input.fromEnvironmentId,
    select: input.select,
    idempotency_key: idempotencyKey,
  };
  if (input.review) body.review = input.review;
  return controlPlaneCall(
    deps,
    "POST",
    `/apps/${input.appId}/envs/${input.targetEnvironmentId}/flags/${input.flagId}/promote`,
    body,
    idempotencyKey,
  );
}

export async function getApprovalRequest(deps, appId, approvalRequestId) {
  return requireOk(
    await controlPlaneCall(deps, "GET", `/apps/${appId}/approval-requests/${approvalRequestId}`),
    "approval_requests_get",
  );
}

export async function listApprovalRequests(deps, appId, status) {
  const query = status ? `?status=${encodeURIComponent(status)}` : "";
  return requireOk(
    await controlPlaneCall(deps, "GET", `/apps/${appId}/approval-requests${query}`),
    "approval_requests_list",
  );
}

export async function reviewApprovalRequest(deps, appId, approvalRequestId, action, label) {
  const idempotencyKey = `safe-delivery-review-${label}-${deps.runId}`;
  return controlPlaneCall(
    deps,
    "POST",
    `/apps/${appId}/approval-requests/${approvalRequestId}/reviews`,
    { action, idempotency_key: idempotencyKey },
    idempotencyKey,
  );
}

/**
 * flags_list is bounded and reports its own truncation. Cleanup proves a
 * NEGATIVE ("no transient Flag survived"), and absence read off a truncated page
 * is indistinguishable from absence off a complete one, so a truncated read is a
 * failed proof rather than a passing one.
 */
export async function listFlags(deps, appId) {
  const flags = requireOk(
    await controlPlaneCall(deps, "GET", `/apps/${appId}/flags`),
    "flags_list",
  );
  if (flags.readTruncated) {
    throw new Error(
      `flags_list truncated at readLimit ${flags.readLimit}: cannot prove Flag absence from a partial page`,
    );
  }
  return flags;
}

export async function createSegment(deps, appId, name, conditions) {
  const idempotencyKey = `safe-delivery-segment-create-${name}`;
  return requireOk(
    await controlPlaneCall(
      deps,
      "POST",
      `/apps/${appId}/segments`,
      {
        name,
        description: "Transient safe-delivery tracer Segment (SPL-151).",
        conditions,
        idempotency_key: idempotencyKey,
      },
      idempotencyKey,
    ),
    "segments_create",
  );
}

export async function deleteSegment(deps, appId, segmentId) {
  return controlPlaneCall(
    deps,
    "DELETE",
    `/apps/${appId}/segments/${segmentId}`,
    undefined,
    `safe-delivery-segment-delete-${segmentId}-${deps.runId}`,
  );
}

/** Approval-aware delete: a gated Environment refuses first, then we confirm. */
export async function deleteFlag(deps, appId, flagId, label) {
  const deleteKey = `safe-delivery-flag-delete-${label}-${deps.runId}`;
  const deletion = await controlPlaneCall(
    deps,
    "DELETE",
    `/apps/${appId}/flags/${flagId}`,
    undefined,
    deleteKey,
  );
  if (deletion.ok) return deletion.body;
  if (deletion.body?.code !== "APPROVAL_REVIEW_REQUIRED") {
    return requireOk(deletion, "flags_delete");
  }
  const approvalRequestId = deletion.body.details?.approvalRequestId;
  if (!approvalRequestId) {
    throw new Error("flags_delete approval response omitted details.approvalRequestId");
  }
  return requireOk(
    await reviewApprovalRequest(
      deps,
      appId,
      approvalRequestId,
      "approve_and_apply",
      `delete-${label}`,
    ),
    "approval_request_reviews_create",
  );
}
