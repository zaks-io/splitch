import type { errorCodes, resolutionReasons } from "@splitch/contracts";

/**
 * Recursive JSON value expressed through named interfaces so Cloudflare's
 * `Service<typeof Worker>` RPC type wrapper (`Rpc.Serializable` / `Rpc.Stubify`)
 * accepts object Variants without collapsing `evaluateDetails()` to `never` or
 * hitting TypeScript's instantiation-depth limit.
 */
export type CloudflareJsonValue =
  | null
  | boolean
  | number
  | string
  | CloudflareJsonArray
  | CloudflareJsonObject;

export interface CloudflareJsonArray extends ReadonlyArray<CloudflareJsonValue> {}

export interface CloudflareJsonObject {
  readonly [key: string]: CloudflareJsonValue;
}

export type CloudflareVariantValue = boolean | string | number | CloudflareJsonObject;

export type CloudflareResolutionReason = (typeof resolutionReasons)[number];

export type CloudflareErrorCode = (typeof errorCodes)[number] | "PROVIDER_NOT_READY";

export type CloudflareAttributeValue = boolean | string | number | readonly unknown[];

export interface CloudflareEvaluationContext {
  readonly targetingKey: string;
  readonly idType?: string;
  readonly attributes?: Readonly<Record<string, CloudflareAttributeValue>>;
  readonly defaultValue?: CloudflareVariantValue;
  readonly idempotencyKey: string;
}

export interface CloudflareRuntimeStatus {
  readonly installationId: string;
  readonly state: "not_ready" | "active";
  readonly appId: string | null;
  readonly environmentId: string | null;
  readonly appliedEnvironmentVersion: number | null;
  readonly pendingExposureCount: number;
  readonly terminalExposureCount: number;
}

export interface CloudflareResolutionDetails {
  readonly value: CloudflareVariantValue;
  readonly variantName: string | null;
  readonly reason: CloudflareResolutionReason;
  readonly ruleId?: string;
  readonly errorCode?: CloudflareErrorCode;
  readonly errorMessage?: string;
}

export interface SplitchCloudflareService {
  evaluate(flagKey: string, context: CloudflareEvaluationContext): Promise<CloudflareVariantValue>;
  evaluateDetails(
    flagKey: string,
    context: CloudflareEvaluationContext,
  ): Promise<CloudflareResolutionDetails>;
  status(): Promise<CloudflareRuntimeStatus>;
}
