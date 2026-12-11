import {
  type ExposureBatchItem,
  type ExposureBatchResult,
  exposureFingerprint,
  RETRYABLE_EXPOSURE_REJECTION_CODE,
} from "@splitch/contracts";
import { serializeFault } from "@splitch/observability/worker";
import type { AppIdentityAdmission } from "./app-identity-traffic";
import type { FirstExposureCoordinator } from "./assignment/first-exposure";
import { assembleExposureFromTicket } from "./evaluate/exposure-assembly";
import type { ExposureTicketPayload } from "./evaluate/exposure-ticket";
import { rejected, staleExposure } from "./exposures-helpers";

export async function completeReservedExposure(
  item: ExposureBatchItem,
  ticket: ExposureTicketPayload,
  admission: AppIdentityAdmission,
  deps: {
    firstExposure: FirstExposureCoordinator;
    sourceId: () => string;
    now?: () => Date;
    logger?: { error(message: string, detail: unknown): void };
  },
): Promise<ExposureBatchResult> {
  const { exposureId } = item;
  try {
    const eventId = await exposureFingerprint(item.exposureTicket);
    const sealed = await assembleExposureFromTicket({
      ticket,
      appId: admission.appId,
      environmentId: ticket.environment_id,
      exposureId: eventId,
      clientTimestamp: item.clientTimestamp,
      sourceId: deps.sourceId(),
      now: deps.now,
    });
    const result = await deps.firstExposure.commit({
      delivery: {
        exposure: { ...sealed, dedupKey: `sha256:${eventId}` },
        queueSourceAt: ticket.issued_at,
      },
      sourceCreatedAtMs: Date.parse(ticket.issued_at),
    });
    return (
      (await staleExposure(exposureId, admission)) ?? {
        exposureId,
        status: result.status === "committed" ? "accepted" : "suppressed",
        code: null,
      }
    );
  } catch (cause) {
    deps.logger?.error("first_touch_ticket_delivery_failed", {
      exposureId,
      fault: serializeFault(cause),
    });
    return rejected(exposureId, RETRYABLE_EXPOSURE_REJECTION_CODE);
  }
}
