import type { CloudflareConfigSnapshot } from "@splitch/contracts";
import { type EvaluateResult, resolutionReasonFor } from "@splitch/evaluation-core";
import type { CloudflareResolutionDetails, CloudflareVariantValue } from "./public-types";

export function detailsFor(
  snapshot: CloudflareConfigSnapshot,
  flagKey: string,
  result: EvaluateResult,
  defaultValue: CloudflareVariantValue,
): CloudflareResolutionDetails {
  if (result.kind === "error")
    return {
      value: defaultValue,
      variantName: null,
      reason: result.reason,
      errorCode: result.errorCode,
      errorMessage: result.errorMessage,
    };
  if (result.variant === null) return internalError(defaultValue, "Evaluation returned no Variant");
  const flag = snapshot.flags.find((candidate) => candidate.key === flagKey);
  const variant = flag?.variants.find((candidate) => candidate.name === result.variant);
  if (!variant)
    return internalError(
      defaultValue,
      `Resolved Variant "${result.variant}" is absent from Flag "${flagKey}"`,
    );
  const reason = resolutionReasonFor(result.kind);
  return {
    value: variant.value as CloudflareVariantValue,
    variantName: variant.name,
    reason,
    ...(reason === "TARGETING_MATCH" &&
    typeof result.reason === "object" &&
    result.reason.type === "rule_matched"
      ? { ruleId: result.reason.ruleId }
      : {}),
  };
}

export function failureDetails(
  defaultValue: CloudflareVariantValue,
  reason: "ERROR" | "STALE",
  errorCode: "PROVIDER_NOT_READY" | "INTERNAL_SERVER_ERROR",
  errorMessage: string,
): CloudflareResolutionDetails {
  return { value: defaultValue, variantName: null, reason, errorCode, errorMessage };
}

function internalError(
  defaultValue: CloudflareVariantValue,
  errorMessage: string,
): CloudflareResolutionDetails {
  return failureDetails(defaultValue, "ERROR", "INTERNAL_SERVER_ERROR", errorMessage);
}
