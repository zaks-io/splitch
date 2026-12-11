import type { EventDefinition, MetricEventTrackRequest } from "@splitch/contracts";
import type { MetricEventCredentialScope } from "./client-key-auth";
import { registerEntityMetricEvent } from "./entity-metric-privacy";
import { renderError, serviceUnavailable } from "./errors";
import {
  type EventDefinitionMismatchSink,
  recordEventDefinitionMismatch,
} from "./event-definition-mismatch-diagnostics";
import { rejectIngestAdmission } from "./ingest-admission";
import { claimMetricEvent, type MetricEventLookup } from "./metric-event-outbox-client";
import { validateMetricEvent } from "./metric-event-validation";
import { publicValidationIssues } from "./public-schema-mismatch";
import type { Env } from "./types";

export async function replayExistingMetricEvent(
  env: Env,
  eventId: string,
  dedupKey: string,
  existing: MetricEventLookup | null,
  fingerprint: string,
  retainedFingerprints: readonly string[] = [],
  disclosure: "public" | "trusted" = "public",
  includeActivatedRuns = false,
): Promise<Response | null> {
  if (existing === null) return null;
  try {
    const matched =
      existing.fingerprint === fingerprint || retainedFingerprints.includes(existing.fingerprint);
    if (!matched) return eventIdConflict(eventId);
    if (includeActivatedRuns && existing.activatedRuns < 1) return eventIdConflict(eventId);
    const replay = await claimMetricEvent(env.METRIC_EVENT_OUTBOX, dedupKey, {
      fingerprint: existing.fingerprint,
      eventDefinitionId: existing.eventDefinitionId,
      eventDefinitionVersionId: existing.eventDefinitionVersionId,
      activatedRuns: existing.activatedRuns,
      row: {},
    });
    return acceptedMetricEvent(eventId, replay, disclosure, includeActivatedRuns);
  } catch {
    return renderError(serviceUnavailable("Metric Event outbox is unavailable"));
  }
}

export async function admitAndClaimMetricEvent(
  env: Env,
  credential: MetricEventCredentialScope,
  parsed: MetricEventTrackRequest,
  identity: {
    targetingKeyHash: string;
    entityFamilyHash: string;
    fingerprint: string;
    dedupKey: string;
    eventDefinitionId: string;
    eventDefinitionVersionId: string;
    numericFields: Readonly<Record<string, number>>;
  },
  activationRows: readonly Record<string, unknown>[] = [],
  includeActivatedRuns = false,
): Promise<Response> {
  const serverReceivedAt = new Date().toISOString();
  const row = {
    dedup_key: identity.dedupKey,
    event_id: parsed.eventId,
    app_id: credential.appId,
    environment_id: credential.environmentId,
    event_definition_id: identity.eventDefinitionId,
    event_definition_version_id: identity.eventDefinitionVersionId,
    event_name: parsed.eventName,
    id_type: parsed.idType,
    targeting_key_hash: identity.targetingKeyHash,
    entity_family_hash: identity.entityFamilyHash,
    fields: canonicalJson(parsed.fields),
    numeric_fields: identity.numericFields,
    dimensions: canonicalJson(parsed.dimensions),
    server_received_at: serverReceivedAt,
  };
  const denied = await chargeNewMetricEvent(env, credential, row);
  if (denied) return denied;
  const activationDenied = await chargeActivationRows(env, credential, activationRows);
  if (activationDenied) return activationDenied;
  try {
    const suppressed = await registerEntityMetricEvent(
      env.ENTITY_METRIC_PRIVACY,
      {
        appId: credential.appId,
        idType: parsed.idType,
        entityFamilyHash: identity.entityFamilyHash,
      },
      {
        dedupKey: identity.dedupKey,
        fingerprint: identity.fingerprint,
        eventDefinitionId: identity.eventDefinitionId,
        eventDefinitionVersionId: identity.eventDefinitionVersionId,
        targetingKeyHash: identity.targetingKeyHash,
        serverReceivedAt,
      },
      env.SPLITCH_PLATFORM_TARGET,
    );
    if (suppressed) {
      return acceptedMetricEvent(
        parsed.eventId,
        {
          eventDefinitionId: identity.eventDefinitionId,
          eventDefinitionVersionId: identity.eventDefinitionVersionId,
          outcome: "duplicate",
          activatedRuns: activationRows.length,
        },
        credential.credentialKind === "api_key" ? "trusted" : "public",
        includeActivatedRuns,
      );
    }
    const claim = await claimMetricEvent(env.METRIC_EVENT_OUTBOX, identity.dedupKey, {
      fingerprint: identity.fingerprint,
      eventDefinitionId: identity.eventDefinitionId,
      eventDefinitionVersionId: identity.eventDefinitionVersionId,
      row,
      activationRows,
      activatedRuns: activationRows.length,
    });
    if (claim.outcome === "conflict") return eventIdConflict(parsed.eventId);
    return acceptedMetricEvent(
      parsed.eventId,
      claim,
      credential.credentialKind === "api_key" ? "trusted" : "public",
      includeActivatedRuns,
    );
  } catch {
    return renderError(serviceUnavailable("Metric Event outbox is unavailable"));
  }
}

export function schemaMismatch(
  parsed: MetricEventTrackRequest,
  hot: { eventDefinition: EventDefinition; version: Parameters<typeof validateMetricEvent>[1] },
  disclosure: "public" | "trusted" = "public",
  sink: EventDefinitionMismatchSink = recordEventDefinitionMismatch,
): Response | null {
  const issues = validateMetricEvent(parsed, hot.version);
  if (issues.length === 0) return null;
  sink({
    eventName: parsed.eventName,
    eventDefinitionId: hot.eventDefinition.id,
    eventDefinitionVersionId: hot.version.id,
    eventDefinition: hot.eventDefinition,
    version: hot.version,
    originalIssues: issues,
  });
  if (issues.length === 1 && issues[0]?.path[0] === "idType") {
    return renderError({
      code: "ENTITY_TYPE_MISMATCH",
      message: "Metric Event Entity type does not match the Event Definition Version",
      details:
        disclosure === "trusted"
          ? {
              expectedIdType: hot.version.entityType,
              receivedIdType: parsed.idType,
              eventDefinitionId: hot.eventDefinition.id,
            }
          : { receivedIdType: parsed.idType },
    });
  }
  return renderError({
    code: "EVENT_SCHEMA_MISMATCH",
    message: "Metric Event does not match the Event Definition Version",
    details: {
      eventName: parsed.eventName,
      ...(disclosure === "trusted" ? { eventDefinitionVersionId: hot.version.id } : {}),
      issues: disclosure === "trusted" ? issues : publicValidationIssues(issues, parsed),
    },
  });
}

/**
 * Extract every own top-level finite JSON number from validated `fields`,
 * matching ClickHouse's `JSONType(fields, k) IN ('Int64', 'UInt64', 'Double')`
 * `DEFAULT` and `FORWARD_QUERY` semantics so queued pre-deploy events,
 * migrated rows, and new producer writes emit identical `numeric_fields` maps.
 */
export function extractNumericFields(fields: Record<string, unknown>): Record<string, number> {
  const numeric: Record<string, number> = {};
  for (const [key, rawValue] of Object.entries(fields)) {
    const value = finiteNumericValue(rawValue);
    if (value !== undefined) {
      Object.defineProperty(numeric, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  return numeric;
}

function finiteNumericValue(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Object.is(value, -0) ? 0 : value;
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

async function chargeNewMetricEvent(
  env: Env,
  credential: MetricEventCredentialScope,
  row: Record<string, unknown>,
): Promise<Response | null> {
  return rejectIngestAdmission(
    env.INGEST_ADMISSION_GATE,
    {
      appId: credential.appId,
      environmentId: credential.environmentId,
      ingestStream: "metric_events",
    },
    [row],
    "Metric Event ingest admission capacity exceeded",
  );
}

async function chargeActivationRows(
  env: Env,
  credential: MetricEventCredentialScope,
  rows: readonly Record<string, unknown>[],
): Promise<Response | null> {
  if (rows.length === 0) return null;
  return rejectIngestAdmission(
    env.INGEST_ADMISSION_GATE,
    {
      appId: credential.appId,
      environmentId: credential.environmentId,
      ingestStream: "raw_events",
    },
    rows,
    "Activation ingest admission capacity exceeded",
  );
}

function eventIdConflict(eventId: string): Response {
  return renderError({
    code: "EVENT_ID_CONFLICT",
    message: "eventId was already used for different Metric Event content",
    details: { eventId },
  });
}

function acceptedMetricEvent(
  eventId: string,
  claim: {
    eventDefinitionId: string;
    eventDefinitionVersionId: string;
    outcome: string;
    activatedRuns: number;
  },
  disclosure: "public" | "trusted",
  includeActivatedRuns: boolean,
): Response {
  return Response.json(
    {
      accepted: true,
      duplicate: claim.outcome === "duplicate",
      eventId,
      ...(includeActivatedRuns ? { activatedRuns: claim.activatedRuns } : {}),
      ...(disclosure === "trusted"
        ? {
            eventDefinitionId: claim.eventDefinitionId,
            eventDefinitionVersionId: claim.eventDefinitionVersionId,
          }
        : {}),
    },
    { status: 202 },
  );
}
