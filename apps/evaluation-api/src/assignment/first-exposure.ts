import { AssignmentStoreEntrySchema, ExposureEventSchema } from "@splitch/contracts";
import { keyVersionOf } from "@splitch/privacy";
import type { AssembledExposure } from "../evaluate/exposure-assembly";
import type { EvaluationUsageEvent } from "../evaluation-usage-sink";
import type { AssignmentStoreEntry, HashedAssignmentPutInput } from "./assignment-store";

export interface FirstExposureDelivery {
  readonly exposure: AssembledExposure;
  readonly usage?: EvaluationUsageEvent;
}

export interface FirstExposureInput {
  readonly delivery: FirstExposureDelivery;
  /** Ticket freshness uses issue time, even when the event fires later. */
  readonly sourceCreatedAtMs: number;
}

export type FirstExposureResult =
  | { readonly status: "committed" | "replayed"; readonly assignment: AssignmentStoreEntry }
  | { readonly status: "suppressed" };

export interface FirstExposureCoordinator {
  commit(input: FirstExposureInput): Promise<FirstExposureResult>;
}

export type FirstExposureReservation =
  | {
      readonly status: "reserved";
      readonly assignment: AssignmentStoreEntry;
      readonly owned: boolean;
      readonly pending: boolean;
      readonly receipt: string | null;
    }
  | { readonly status: "suppressed" };

export function firstExposureAssignment(input: FirstExposureInput): HashedAssignmentPutInput & {
  readonly identityVersion: string;
} {
  const { exposure } = input.delivery;
  return {
    appId: exposure.appId,
    experimentId: exposure.experimentId,
    idType: exposure.idType,
    targetingKeyHash: exposure.targetingKeyHash,
    identityVersion: keyVersionOf(exposure.targetingKeyHash),
    runId: exposure.runId,
    variant: exposure.variantName,
    sourceCreatedAtMs: input.sourceCreatedAtMs,
  };
}

export async function firstExposureReceipt(delivery: FirstExposureDelivery): Promise<string> {
  const { exposure, usage } = delivery;
  const identity = JSON.stringify([
    exposure.environmentId,
    usage === undefined ? "ticket" : "evaluation",
    usage?.idempotencyKey ?? exposure.eventId,
  ]);
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function parseFirstExposureInput(value: unknown): FirstExposureInput {
  if (
    !isRecord(value) ||
    !isRecord(value.delivery) ||
    typeof value.sourceCreatedAtMs !== "number" ||
    !Number.isFinite(value.sourceCreatedAtMs)
  ) {
    throw new TypeError("Assignment reservation requires an Exposure and a source timestamp");
  }
  const exposure = ExposureEventSchema.parse(value.delivery.exposure);
  if (exposure.type !== "exposure" || exposure.counterfactual) {
    throw new TypeError("Assignment reservation requires a first-touch Exposure");
  }
  return {
    sourceCreatedAtMs: value.sourceCreatedAtMs,
    delivery: {
      exposure: { ...exposure, isHoldover: false },
      usage: parseUsage(value.delivery.usage, exposure),
    },
  };
}

function parseUsage(
  value: unknown,
  exposure: ReturnType<typeof ExposureEventSchema.parse>,
): EvaluationUsageEvent | undefined {
  if (value === undefined) return undefined;
  if (
    !isRecord(value) ||
    value.appId !== exposure.appId ||
    value.environmentId !== exposure.environmentId ||
    value.identityVersion !== keyVersionOf(exposure.targetingKeyHash)
  ) {
    throw new TypeError("Assignment reservation Evaluation scope does not match its Exposure");
  }
  return {
    appId: exposure.appId,
    environmentId: exposure.environmentId,
    identityVersion: value.identityVersion as string,
    idempotencyKey: readString(value.idempotencyKey),
    organizationId: readString(value.organizationId),
    flagKey: readString(value.flagKey),
    sdkRuntime: readString(value.sdkRuntime),
    evaluationCount: 1,
    hasExposure: true,
    isCached: false,
    isBatch: false,
  };
}

export function parseFirstExposureReservation(value: unknown): FirstExposureReservation {
  if (isRecord(value) && value.status === "suppressed") return { status: "suppressed" };
  if (
    !isRecord(value) ||
    value.status !== "reserved" ||
    typeof value.owned !== "boolean" ||
    typeof value.pending !== "boolean" ||
    (typeof value.receipt !== "string" && value.receipt !== null)
  ) {
    throw new Error("Assignment reservation returned an invalid response");
  }
  return {
    status: "reserved",
    assignment: AssignmentStoreEntrySchema.parse(value.assignment),
    owned: value.owned,
    pending: value.pending,
    receipt: value.receipt,
  };
}

function readString(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError("Missing first-touch Evaluation usage field");
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
