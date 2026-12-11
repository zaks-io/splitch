import { type ExposureBatchResult, RETRYABLE_EXPOSURE_REJECTION_CODE } from "@splitch/contracts";
import type { AppIdentityAdmission } from "./app-identity-traffic";
import type { FirstExposureCoordinator } from "./assignment/first-exposure";
import { serializeFault } from "@splitch/observability/worker";
import type { AssembledExposure } from "./evaluate/exposure-assembly";
import type { ExposureTicketPayload } from "./evaluate/exposure-ticket";
import type { ExposureRedemptionClaimStore } from "./exposure-redemption-claim-core";
import {
  logAndRejectClaimStoreFault,
  type RedemptionClaimContext,
  rejected,
  releaseClaimQuietly,
  staleExposure,
} from "./exposures-helpers";

export async function completeReservedExposure(
  exposure: AssembledExposure,
  ticket: ExposureTicketPayload,
  claim: RedemptionClaimContext,
  admission: AppIdentityAdmission,
  deps: {
    firstExposure: FirstExposureCoordinator;
    exposureRedemptionClaims: ExposureRedemptionClaimStore;
    logger?: { error(message: string, detail: unknown): void };
  },
): Promise<ExposureBatchResult> {
  try {
    const result = await deps.firstExposure.commit({
      delivery: { exposure },
      sourceCreatedAtMs: Date.parse(ticket.issued_at),
    });
    if (result.status !== "committed") {
      await releaseClaimQuietly(claim, deps);
      return { exposureId: claim.exposureId, status: "suppressed", code: null };
    }
  } catch (cause) {
    await releaseClaimQuietly(claim, deps);
    deps.logger?.error("first_touch_ticket_delivery_failed", {
      exposureId: claim.exposureId,
      fault: serializeFault(cause),
    });
    return rejected(claim.exposureId, RETRYABLE_EXPOSURE_REJECTION_CODE);
  }
  const stale = await staleExposure(claim.exposureId, admission);
  if (stale !== null) return stale;
  try {
    await deps.exposureRedemptionClaims.markSealed(claim);
    const ack = await deps.exposureRedemptionClaims.acknowledge(claim);
    return (
      (await staleExposure(claim.exposureId, admission)) ?? {
        exposureId: claim.exposureId,
        status: ack.status === "already_accepted" ? "deduplicated" : "accepted",
        code: null,
      }
    );
  } catch (cause) {
    await releaseClaimQuietly(claim, deps);
    return logAndRejectClaimStoreFault(
      "exposure_redemption_confirm_failed",
      claim.exposureId,
      claim,
      cause,
      deps,
    );
  }
}
