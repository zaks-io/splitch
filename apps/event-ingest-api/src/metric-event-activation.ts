import {
  type ActivationBindingKV,
  ActivationConfigKVSchema,
  type AssignmentStoreEntry,
  type AssignmentStoreValue,
  AssignmentStoreValueSchema,
  activationConfigKey,
  assignmentWriterName,
  kvEnvelope,
  type MetricEventTrackRequest,
} from "@splitch/contracts";
import { keyVersionOf } from "@splitch/privacy";
import type { MetricEventCredentialScope } from "./client-key-auth";
import {
  confirmedLegacyAssignments,
  type RetainedAssignments,
  readAssignmentMirror,
} from "./metric-event-assignment-mirror";
import type { Env } from "./types";

const ActivationConfigEnvelope = kvEnvelope(ActivationConfigKVSchema);

/**
 * A named resolution failure, so the ingest handler can report WHICH step failed
 * instead of collapsing every cause into one opaque "configuration is
 * unavailable". `detail` is operator-only: it names ids the public Client Key
 * response must not carry, and goes to the log, never to the body.
 */
export class ActivationResolutionError extends Error {
  readonly detail: Record<string, unknown>;
  readonly resolution: "not_available" | "not_exposed" | "transient" | "unpublished";

  constructor(
    message: string,
    resolution: "not_available" | "not_exposed" | "transient" | "unpublished",
    detail: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "ActivationResolutionError";
    this.resolution = resolution;
    this.detail = detail;
  }
}

export async function activationRows(
  env: Env,
  credential: MetricEventCredentialScope,
  event: MetricEventTrackRequest,
  identity: {
    targetingKeyHash: string;
    targetingKeyHashes: readonly string[];
    entityFamilyHash: string;
  },
  eventDefinitionId: string,
): Promise<Record<string, unknown>[]> {
  if (!env.CONFIG_STORE) {
    throw new ActivationResolutionError(
      "Activation configuration store is unavailable",
      "transient",
    );
  }
  const raw = await env.CONFIG_STORE.get(
    activationConfigKey(credential.appId, credential.environmentId),
    "text",
  );
  if (raw === null) {
    throw new ActivationResolutionError(
      "Activation configuration has not been published for this Environment",
      "unpublished",
      { appId: credential.appId, environmentId: credential.environmentId },
    );
  }
  const config = ActivationConfigEnvelope.parse(JSON.parse(raw)).data;
  const forDefinition = config.bindings.filter(
    (binding) => binding.eventDefinitionId === eventDefinitionId,
  );
  if (forDefinition.length === 0) {
    throw new ActivationResolutionError(
      "No Experiment Run uses this Event Definition for Activation",
      "not_available",
      {
        eventDefinitionId,
        boundEventDefinitionIds: distinct(config.bindings, "eventDefinitionId"),
      },
    );
  }
  const bindings = forDefinition.filter((binding) => binding.idType === event.idType);
  if (bindings.length === 0) {
    throw new ActivationResolutionError(
      "Activation Entity type does not match any Experiment Run using this Event Definition",
      "not_available",
      { receivedIdType: event.idType, expectedIdTypes: distinct(forDefinition, "idType") },
    );
  }

  /**
   * Attribution is by the Run the Entity was first exposed under, not by the
   * live Run (ADR-0006). A holdover keeps its prior Variant and its rows stay
   * attached to its own Run, so the binding that measures it is the one
   * published for THAT Run — and analysis discards any activation row whose
   * `run_id` is foreign to the Run being analyzed, so stamping the live Run
   * would produce a row nothing can ever join.
   */
  const bindingByRun = new Map(bindings.map((binding) => [binding.runId, binding]));
  const assignments = mergeRetained(
    await readActivationAssignments(
      env,
      credential.appId,
      event.idType,
      identity.targetingKeyHashes,
      bindings,
    ),
  );
  const exposedBindings = Object.entries(assignments).flatMap(([experimentId, entry]) => {
    const binding = bindingByRun.get(entry.assignment.runId);
    return binding?.experimentId === experimentId ? [{ binding, ...entry }] : [];
  });
  if (exposedBindings.length === 0) {
    throw new ActivationResolutionError(
      "No Experiment Run using this Event Definition has an Exposure for this Entity",
      "not_exposed",
      {
        assignedRunIds: Object.values(assignments).map((located) => located.assignment.runId),
        boundRunIds: bindings.map((binding) => binding.runId),
      },
    );
  }
  const sourceId =
    env.SPLITCH_SOURCE_ID ?? (env.SPLITCH_PLATFORM_TARGET === "local" ? "local" : null);
  if (!sourceId) {
    throw new ActivationResolutionError("Activation source identity is unavailable", "transient");
  }
  const serverReceivedAt = new Date().toISOString();
  return Promise.all(
    exposedBindings.map(({ assignment, binding, targetingKeyHash }) =>
      activationRow(
        credential,
        event,
        { entityFamilyHash: identity.entityFamilyHash, targetingKeyHash },
        binding,
        assignment.variant,
        sourceId,
        serverReceivedAt,
      ),
    ),
  );
}

function distinct(bindings: readonly ActivationBindingKV[], field: keyof ActivationBindingKV) {
  return [...new Set(bindings.map((binding) => binding[field]))];
}

async function readActivationAssignments(
  env: Env,
  appId: string,
  idType: string,
  hashes: readonly string[],
  bindings: readonly ActivationBindingKV[],
): Promise<RetainedAssignments[]> {
  const writers = env.ASSIGNMENT_STORE_WRITER;
  if (!writers) throw new ActivationResolutionError("Assignment store is unavailable", "transient");

  const experimentIds = [...new Set(bindings.map((binding) => binding.experimentId))];
  const reads = await Promise.all(
    hashes.map(async (targetingKeyHash) => {
      const writer = writers.get(
        writers.idFromName(assignmentWriterName({ appId, idType, targetingKeyHash })),
      );
      const response = await writer.fetch(
        new Request("https://assignment-store.local/activation-winners", {
          method: "POST",
          body: JSON.stringify({ experimentIds, identityVersion: keyVersionOf(targetingKeyHash) }),
        }),
      );
      if (response.status === 404) return { targetingKeyHash, writer } as const;
      const { assignments } = await readExport(response);
      return { targetingKeyHash, assignments } as const;
    }),
  );
  const legacyHashes = reads.flatMap((read) => (read.writer ? [read.targetingKeyHash] : []));
  const mirrors = new Map<string, AssignmentStoreValue>();
  if (legacyHashes.length) {
    if (!env.ASSIGNMENTS_KV)
      throw new ActivationResolutionError("Assignment store is unavailable", "transient");
    for (const entry of await readAssignmentMirror(
      env.ASSIGNMENTS_KV,
      appId,
      idType,
      legacyHashes,
    )) {
      mirrors.set(entry.targetingKeyHash, entry.assignments);
    }
  }
  return Promise.all(
    reads.map(async (read) => {
      if (!read.writer) return read;
      const assignments = mirrors.get(read.targetingKeyHash);
      if (!assignments) throw new Error("Missing retained Assignment mirror");
      const exported = await readExport(
        await read.writer.fetch(new Request("https://assignment-store.local/export")),
      );
      const confirmed = confirmedLegacyAssignments(assignments, exported, bindings);
      if (confirmed === null) {
        throw new ActivationResolutionError(
          "Waiting for confirmed Activation winners from the Assignment Store",
          "not_exposed",
        );
      }
      return { targetingKeyHash: read.targetingKeyHash, assignments: confirmed };
    }),
  );
}

async function readExport(response: Response) {
  if (!response.ok) {
    throw new ActivationResolutionError("Assignment store is unavailable", "transient", {
      status: response.status,
    });
  }
  return exportedAssignments(await response.json());
}

/**
 * The writer response crosses a Worker boundary, so its body is input, not a type. An
 * absent or misshapen `assignments` field means the callee's contract moved,
 * and defaulting it would report every Entity unexposed — a permanent, silent
 * wrong answer where ADR-0036 requires a loud one. A tombstone also
 * means an older KV replica cannot supply missing winners.
 */
function exportedAssignments(body: unknown): {
  assignments: AssignmentStoreValue;
  tombstoned: boolean;
} {
  const value = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const parsed = AssignmentStoreValueSchema.safeParse(value.assignments);
  if (!parsed.success || typeof value.tombstoned !== "boolean") {
    throw new ActivationResolutionError(
      "Assignment store returned an unreadable export",
      "transient",
    );
  }
  return { assignments: parsed.data, tombstoned: value.tombstoned };
}

function mergeRetained(values: readonly RetainedAssignments[]): Record<string, LocatedAssignment> {
  const merged: Record<string, LocatedAssignment> = {};
  for (const value of values) {
    for (const [experimentId, assignment] of Object.entries(value.assignments)) {
      const existing = merged[experimentId];
      if (
        existing !== undefined &&
        (existing.assignment.runId !== assignment.runId ||
          existing.assignment.variant !== assignment.variant)
      ) {
        throw new ActivationResolutionError(
          "Conflicting Assignment values across retained Entity identities",
          "transient",
          { experimentId },
        );
      }
      merged[experimentId] = { assignment, targetingKeyHash: value.targetingKeyHash };
    }
  }
  return merged;
}

interface LocatedAssignment {
  readonly assignment: AssignmentStoreEntry;
  readonly targetingKeyHash: string;
}

async function activationRow(
  credential: MetricEventCredentialScope,
  event: MetricEventTrackRequest,
  identity: { targetingKeyHash: string; entityFamilyHash: string },
  binding: ActivationBindingKV,
  variant: string,
  sourceId: string,
  serverReceivedAt: string,
): Promise<Record<string, unknown>> {
  return {
    dedup_key: await activationDedupKey(credential.appId, binding, event.eventId, sourceId),
    app_id: credential.appId,
    environment_id: credential.environmentId,
    experiment_id: binding.experimentId,
    run_id: binding.runId,
    id_type: binding.idType,
    targeting_key_hash: identity.targetingKeyHash,
    entity_family_hash: identity.entityFamilyHash,
    variant,
    type: "activation",
    event_id: event.eventId,
    counterfactual: 0,
    source_id: sourceId,
    client_timestamp: null,
    exposure_at: serverReceivedAt,
    server_received_at: serverReceivedAt,
    activation_ts: serverReceivedAt,
    // Exposure-only signal: it reports whether the SDK replayed a stored Variant
    // instead of calling assign(). Activation rows are always 0.
    is_holdover: 0,
    sdk_version: null,
  };
}

async function activationDedupKey(
  appId: string,
  binding: ActivationBindingKV,
  eventId: string,
  sourceId: string,
): Promise<string> {
  const material = [
    "activation",
    appId,
    binding.experimentId,
    binding.runId,
    binding.idType,
    sourceId,
    eventId,
  ].join(":");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(material));
  return `sha256:${[...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")}`;
}
