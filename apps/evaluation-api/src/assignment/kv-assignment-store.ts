import {
  AssignmentStoreEntrySchema,
  AssignmentStoreValueSchema,
  assignmentWriterName,
} from "@splitch/contracts";
import { type AssignmentWinnerInput, EvaluatePathError } from "@splitch/evaluation-core";
import { keyVersionOf, type SaltStore } from "@splitch/privacy";
import {
  type AssignmentIdentity,
  type AssignmentKv,
  type AssignmentPutInput,
  type AssignmentStore,
  type AssignmentStoreEntry,
  AssignmentStoreError,
  type AssignmentStoreLogger,
  type AssignmentStorePutResult,
  type AssignmentStoreValue,
  assignmentValueToMap,
  hashedAssignmentIdentity,
  mergeRetainedAssignmentValues,
  readAssignmentValue,
  retainedAssignmentIdentities,
} from "./assignment-store";
import {
  type FirstExposureCoordinator,
  type FirstExposureInput,
  type FirstExposureReservation,
  type FirstExposureResult,
  firstExposureAssignment,
  parseFirstExposureReservation,
} from "./first-exposure";
import type { HoldoverWriteAppInventoryNamespace } from "./holdover-write-app-inventory";
import { DurableHoldoverWriteAppInventoryClient } from "./holdover-write-app-inventory-client";

export interface AssignmentWriterNamespace {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): AssignmentWriterStub;
}

interface AssignmentWriterStub {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export class KvAssignmentStore implements AssignmentStore, FirstExposureCoordinator {
  constructor(
    private readonly kv: AssignmentKv,
    private readonly writerNamespace: AssignmentWriterNamespace,
    private readonly saltStore: SaltStore,
    private readonly logger?: AssignmentStoreLogger,
    private readonly appInventory?: HoldoverWriteAppInventoryNamespace,
  ) {}

  async getAll(input: AssignmentIdentity): Promise<Map<string, AssignmentStoreEntry>> {
    const identities = await retainedAssignmentIdentities(this.saltStore, input);
    const values = [];
    for (const { entityKey } of identities) {
      values.push(await readAssignmentValue(this.kv, entityKey, this.logger));
    }
    return assignmentValueToMap(mergeRetainedAssignmentValues(values));
  }

  async getWinners(input: AssignmentWinnerInput) {
    const identities = await retainedAssignmentIdentities(this.saltStore, input);
    // A remote first touch checks the active epoch when it reserves the winner.
    const candidates = input.retainedEpochsOnly
      ? identities.filter(
          ({ targetingKeyHash }) => keyVersionOf(targetingKeyHash) !== input.identityVersion,
        )
      : identities;
    try {
      const winners = await Promise.all(
        candidates.map(async ({ targetingKeyHash }) => {
          const response = await this.writerStub({ ...input, targetingKeyHash }).fetch(
            "https://assignment-store.local/winners",
            {
              method: "POST",
              body: JSON.stringify({
                experimentIds: input.experimentIds,
                includePending: true,
                identityVersion: keyVersionOf(targetingKeyHash),
              }),
            },
          );
          if (!response.ok) throw new Error(`Assignment winner read returned ${response.status}`);
          return readWinnerSnapshot(await response.json());
        }),
      );
      return {
        get(experimentId: string) {
          if (winners.some((epoch) => epoch.pendingExperimentIds.has(experimentId))) {
            throw new EvaluatePathError(
              "First Exposure delivery is pending",
              "SERVICE_UNAVAILABLE",
            );
          }
          const scoped = winners.map((epoch) => {
            const entry = epoch.winners[experimentId];
            return entry ? { [experimentId]: entry } : {};
          });
          return mergeRetainedAssignmentValues(scoped)[experimentId];
        },
      };
    } catch (cause) {
      throw new EvaluatePathError(
        "Assignment winner is temporarily unavailable",
        "SERVICE_UNAVAILABLE",
        { cause },
      );
    }
  }

  async commit(input: FirstExposureInput): Promise<FirstExposureResult> {
    if (this.appInventory === undefined) throw new Error("Assignment inventory is required");
    const assignment = firstExposureAssignment(input);
    const inventory = new DurableHoldoverWriteAppInventoryClient(this.appInventory);
    const reservation = parseFirstExposureReservation(
      await inventory.reserveAssignment(assignment.appId, input),
    );
    if (reservation.status === "suppressed") return reservation;
    if (reservation.pending && !(await this.confirmDelivery(assignment, reservation))) {
      return { status: "suppressed" };
    }
    return {
      status: reservation.owned ? "committed" : "replayed",
      assignment: reservation.assignment,
    };
  }

  private async confirmDelivery(
    assignment: ReturnType<typeof firstExposureAssignment>,
    reservation: Extract<FirstExposureReservation, { status: "reserved" }>,
  ): Promise<boolean> {
    if (reservation.receipt === null) throw new Error("Pending Exposure receipt is required");
    const response = await this.writerStub(assignment).fetch(
      "https://assignment-store.local/deliver",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          experimentId: assignment.experimentId,
          receipt: reservation.receipt,
        }),
      },
    );
    if (!response.ok) throw new Error(`First Exposure delivery returned HTTP ${response.status}`);
    const delivered = AssignmentStoreEntrySchema.nullable().parse(await response.json());
    return (
      delivered?.runId === reservation.assignment.runId &&
      delivered.variant === reservation.assignment.variant
    );
  }

  async put(input: AssignmentPutInput): Promise<AssignmentStorePutResult> {
    const existing = (await this.getAll(input)).get(input.experimentId);
    if (existing !== undefined) {
      return { status: "existing", assignment: existing };
    }
    const { targetingKeyHash } = await hashedAssignmentIdentity(this.saltStore, input);
    return this.putHashed({
      appId: input.appId,
      experimentId: input.experimentId,
      idType: input.idType,
      targetingKeyHash,
      identityVersion: input.identityVersion,
      runId: input.runId,
      sourceCreatedAtMs: input.sourceCreatedAtMs,
      variant: input.variant,
    });
  }

  async putHashed(
    input: Parameters<AssignmentStore["putHashed"]>[0],
  ): Promise<AssignmentStorePutResult> {
    if (input.sourceCreatedAtMs === undefined || !Number.isFinite(input.sourceCreatedAtMs)) {
      throw new AssignmentStoreError("Assignment sourceCreatedAtMs is required");
    }
    if (this.appInventory) {
      if (input.identityVersion === undefined) {
        throw new AssignmentStoreError("Assignment identityVersion is required");
      }
      return new DurableHoldoverWriteAppInventoryClient(this.appInventory).putAssignment({
        ...input,
        identityVersion: input.identityVersion,
      });
    }
    const stub = this.writerStub(input);

    const response = await stub.fetch("https://assignment-store.local/put", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        appId: input.appId,
        experimentId: input.experimentId,
        idType: input.idType,
        targetingKeyHash: input.targetingKeyHash,
        identityVersion: input.identityVersion ?? keyVersionOf(input.targetingKeyHash),
        runId: input.runId,
        sourceCreatedAtMs: input.sourceCreatedAtMs,
        variant: input.variant,
      }),
    });

    if (!response.ok) {
      throw new AssignmentStoreError(`Assignment writer DO returned ${response.status}`);
    }

    return parsePutResult(await response.json());
  }

  private writerStub(input: Parameters<typeof assignmentWriterName>[0]): AssignmentWriterStub {
    return this.writerNamespace.get(this.writerNamespace.idFromName(assignmentWriterName(input)));
  }
}

function parsePutResult(value: unknown): AssignmentStorePutResult {
  if (
    typeof value !== "object" ||
    value === null ||
    !("status" in value) ||
    !("assignment" in value)
  ) {
    throw new AssignmentStoreError("Assignment writer DO returned a malformed response");
  }

  const { status, assignment } = value as {
    status: unknown;
    assignment: { runId?: unknown; variant?: unknown };
  };
  if (status !== "stored" && status !== "existing") {
    throw new AssignmentStoreError("Assignment writer DO returned an unknown status");
  }
  if (
    typeof assignment !== "object" ||
    assignment === null ||
    typeof assignment.runId !== "string" ||
    typeof assignment.variant !== "string"
  ) {
    throw new AssignmentStoreError("Assignment writer DO returned a malformed assignment");
  }

  return { status, assignment: { runId: assignment.runId, variant: assignment.variant } };
}

function readWinnerSnapshot(value: unknown): {
  winners: AssignmentStoreValue;
  pendingExperimentIds: ReadonlySet<string>;
} {
  if (
    typeof value === "object" &&
    value !== null &&
    "kind" in value &&
    value.kind === "assignment-winners-v2"
  ) {
    const { winners, pendingExperimentIds } = value as Record<string, unknown>;
    if (
      !Array.isArray(pendingExperimentIds) ||
      pendingExperimentIds.some((id) => typeof id !== "string")
    ) {
      throw new Error("Assignment winner snapshot has invalid pending Experiment IDs");
    }
    return {
      winners: AssignmentStoreValueSchema.parse(winners),
      pendingExperimentIds: new Set(pendingExperimentIds),
    };
  }
  return { winners: AssignmentStoreValueSchema.parse(value), pendingExperimentIds: new Set() };
}
