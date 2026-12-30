import { type ApprovalRequest, canonicalHash, canonicalJson } from "@splitch/contracts";
import { appScope, type Repository } from "@splitch/db";
import { ApprovalArchiveFailure, ArchiveCheckError } from "./approval-archive-failure";
import { type RequestRow, type ReviewRow, storedApprovalRequestProjection } from "./approval-model";

export const APPROVAL_ARCHIVE_VERSION = 1;
const APPROVAL_ARCHIVE_RETENTION_DAYS = 90;
/**
 * Production audit_log flushes have landed 12 seconds apart after acknowledged
 * writes. Back off for up to 15.75 seconds, retrying only the read.
 */
const ARCHIVE_READ_BACK_DELAYS_MS: readonly number[] = [250, 500, 1_000, 2_000, 4_000, 8_000];
/**
 * One run's allowance for those waits. A sweep of 100 fresh candidates against a
 * slow Tinybird must still finish and report inside the cron invocation's
 * 15 minutes; past the allowance a fresh append gets one immediate read-back.
 */
const ARCHIVE_READ_BACK_BUDGET_MS = 120_000;

interface ReadBackPolicy {
  delaysMs: readonly number[];
  deadlineMs: number;
}

interface ApprovalArchivePayload {
  archiveVersion: typeof APPROVAL_ARCHIVE_VERSION;
  request: RequestRow;
  reviews: ReviewRow[];
}

export interface ApprovalArchiveEvent {
  audit_id: string;
  dedup_key: string;
  app_id: string;
  user_id: string;
  auth_method: string;
  action: "approval_request.archive";
  resource_type: "approval_request";
  resource_id: string;
  changes: string;
  timestamp: string;
  archive_version: typeof APPROVAL_ARCHIVE_VERSION;
  archived_d1_row_count: number;
  archive_checksum: string;
  request_status: "applied" | "declined" | "stale";
  target_type: string;
  proposed_at: string;
  resolved_at: string;
  policy_contexts: string;
}

export interface ApprovalArchiveQuery {
  appId: string;
  requestId?: string;
  status?: string;
  targetType?: string;
  environmentId?: string;
  after?: { proposedAt: string; id: string };
  limit: number;
}

export interface ApprovalArchiveStore {
  append(event: ApprovalArchiveEvent): Promise<void>;
  get(
    appId: string,
    requestId: string,
    archiveVersion: number,
  ): Promise<ApprovalArchiveEvent | null>;
  list(query: ApprovalArchiveQuery): Promise<ApprovalArchiveEvent[]>;
}

export async function runApprovalRequestArchival(input: {
  repo: Repository;
  store: ApprovalArchiveStore;
  now?: Date;
  limit?: number;
  readBackDelaysMs?: readonly number[];
  readBackBudgetMs?: number;
}): Promise<number> {
  const now = input.now ?? new Date();
  const readBack: ReadBackPolicy = {
    delaysMs: input.readBackDelaysMs ?? ARCHIVE_READ_BACK_DELAYS_MS,
    deadlineMs: Date.now() + (input.readBackBudgetMs ?? ARCHIVE_READ_BACK_BUDGET_MS),
  };
  const resolvedBefore = new Date(
    now.getTime() - APPROVAL_ARCHIVE_RETENTION_DAYS * 24 * 60 * 60 * 1_000,
  ).toISOString();
  const candidates = await input.repo.approvals.listArchiveCandidates(
    resolvedBefore,
    input.limit ?? 100,
  );
  let archived = 0;
  const failures: Array<{ requestId: string; error: unknown }> = [];
  for (const request of candidates) {
    try {
      await archiveCandidate(input.repo, input.store, request, now.toISOString(), readBack);
      archived += 1;
    } catch (error) {
      failures.push({ requestId: request.id, error });
    }
  }
  if (failures.length > 0) throw new ApprovalArchiveFailure(failures);
  return archived;
}

async function archiveCandidate(
  repo: Repository,
  store: ApprovalArchiveStore,
  request: RequestRow,
  archivedAt: string,
  readBack: ReadBackPolicy,
): Promise<void> {
  const status = terminalStatus(request.status);
  const resolvedAt = requiredResolvedAt(request);
  const reviews = await repo.approvals.listReviews(appScope(request.appId), request.id);
  const event = await approvalArchiveEvent(request, reviews, archivedAt);
  const existing = await store.get(request.appId, request.id, APPROVAL_ARCHIVE_VERSION);
  const stored = existing ?? (await appendAndReadBack(store, event, readBack));
  if (!stored) {
    throw new ArchiveCheckError(
      "read_back_miss",
      `Approval Request ${request.id} archive verification returned no row`,
    );
  }
  await verifiedArchivePayload(stored, request.appId, request.id);
  assertVerifiedEvent(stored, event);
  await repo.approvals.finalizeArchive(
    appScope(request.appId),
    {
      requestId: request.id,
      resolvedAt,
      reviewCount: reviews.length,
    },
    status,
  );
}

async function appendAndReadBack(
  store: ApprovalArchiveStore,
  event: ApprovalArchiveEvent,
  readBack: ReadBackPolicy,
): Promise<ApprovalArchiveEvent | null> {
  await store.append(event);
  for (const delayMs of readBack.delaysMs) {
    const withinBudget = Date.now() + delayMs <= readBack.deadlineMs;
    if (withinBudget) await new Promise((resolve) => setTimeout(resolve, delayMs));
    const stored = await store.get(event.app_id, event.resource_id, event.archive_version);
    if (stored || !withinBudget) return stored;
  }
  return null;
}

function assertVerifiedEvent(stored: ApprovalArchiveEvent, expected: ApprovalArchiveEvent): void {
  const message = `Approval Request ${expected.resource_id} archive verification mismatch`;
  if (stored.archive_version !== expected.archive_version) {
    throw new ArchiveCheckError("version_mismatch", message);
  }
  if (stored.archived_d1_row_count !== expected.archived_d1_row_count) {
    throw new ArchiveCheckError("row_count_mismatch", message);
  }
  if (stored.archive_checksum !== expected.archive_checksum) {
    throw new ArchiveCheckError("checksum_mismatch", message);
  }
}

export async function approvalArchiveEvent(
  request: RequestRow,
  reviews: ReviewRow[],
  archivedAt: string,
): Promise<ApprovalArchiveEvent> {
  const status = terminalStatus(request.status);
  const resolvedAt = requiredResolvedAt(request);
  assertOrderedReviews(reviews);
  const payload: ApprovalArchivePayload = {
    archiveVersion: APPROVAL_ARCHIVE_VERSION,
    request: { ...request },
    reviews: reviews.map((review) => ({ ...review })),
  };
  const changes = canonicalJson(payload);
  const checksum = await canonicalHash(payload);
  return {
    audit_id: crypto.randomUUID(),
    dedup_key: `${request.id}:${APPROVAL_ARCHIVE_VERSION}`,
    app_id: request.appId,
    user_id: request.proposedBy,
    auth_method: request.proposedVia,
    action: "approval_request.archive",
    resource_type: "approval_request",
    resource_id: request.id,
    changes,
    timestamp: archivedAt,
    archive_version: APPROVAL_ARCHIVE_VERSION,
    archived_d1_row_count: 1 + reviews.length,
    archive_checksum: checksum,
    request_status: status,
    target_type: request.targetType,
    proposed_at: request.proposedAt,
    resolved_at: resolvedAt,
    policy_contexts: canonicalJson(JSON.parse(request.policyContexts)),
  };
}

function assertArchiveIdentity(
  event: ApprovalArchiveEvent,
  appId: string,
  requestId: string,
): void {
  if (event.app_id !== appId || event.resource_id !== requestId) {
    throw new ArchiveCheckError(
      event.app_id !== appId ? "app_scope_mismatch" : "identity_mismatch",
      "Approval Request archive crossed its App scope",
    );
  }
  if (
    event.action !== "approval_request.archive" ||
    event.resource_type !== "approval_request" ||
    event.dedup_key !== `${requestId}:${event.archive_version}`
  ) {
    throw new ArchiveCheckError(
      "identity_mismatch",
      `Approval Request ${requestId} archive identity mismatch`,
    );
  }
}

async function verifiedArchivePayload(
  event: ApprovalArchiveEvent,
  appId: string,
  requestId: string,
): Promise<ApprovalArchivePayload> {
  assertArchiveIdentity(event, appId, requestId);
  const payload = parsePayload(event.changes);
  if (payload.archiveVersion !== event.archive_version) {
    throw new ArchiveCheckError(
      "version_mismatch",
      `Approval Request ${requestId} archive version mismatch`,
    );
  }
  if (1 + payload.reviews.length !== event.archived_d1_row_count) {
    throw new ArchiveCheckError(
      "row_count_mismatch",
      `Approval Request ${requestId} archive row-count mismatch`,
    );
  }
  if ((await canonicalHash(payload)) !== event.archive_checksum) {
    throw new ArchiveCheckError(
      "checksum_mismatch",
      `Approval Request ${requestId} archive checksum mismatch`,
    );
  }
  if (payload.request.appId !== appId || payload.request.id !== requestId) {
    throw new ArchiveCheckError(
      payload.request.appId !== appId ? "app_scope_mismatch" : "identity_mismatch",
      "Approval Request archive payload crossed its App scope",
    );
  }
  assertOrderedReviews(payload.reviews);
  return payload;
}

export async function archivedApprovalRequest(
  event: ApprovalArchiveEvent,
  appId: string,
): Promise<ApprovalRequest> {
  const payload = await verifiedArchivePayload(event, appId, event.resource_id);
  return storedApprovalRequestProjection(payload.request, payload.reviews.at(-1) ?? null);
}

function parsePayload(changes: string): ApprovalArchivePayload {
  let value: unknown;
  try {
    value = JSON.parse(changes);
  } catch (cause) {
    throw new Error("Approval Request archive payload is not JSON", { cause });
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Approval Request archive payload is malformed");
  }
  const record = value as Partial<ApprovalArchivePayload>;
  if (
    typeof record.archiveVersion !== "number" ||
    !Number.isSafeInteger(record.archiveVersion) ||
    !record.request ||
    typeof record.request !== "object" ||
    !Array.isArray(record.reviews)
  ) {
    throw new Error("Approval Request archive payload is malformed");
  }
  return record as ApprovalArchivePayload;
}

function assertOrderedReviews(reviews: ReviewRow[]): void {
  for (let index = 1; index < reviews.length; index += 1) {
    const previous = reviews[index - 1];
    const current = reviews[index];
    if (!previous || !current) throw new Error("Approval Request archive Review is missing");
    if (
      previous.reviewedAt > current.reviewedAt ||
      (previous.reviewedAt === current.reviewedAt && previous.id >= current.id)
    ) {
      throw new Error("Approval Request archive Reviews are not in canonical order");
    }
  }
}

function requiredResolvedAt(request: RequestRow): string {
  if (!request.resolvedAt) {
    throw new ArchiveCheckError(
      "missing_resolved_at",
      `Terminal Approval Request ${request.id} is missing resolved_at`,
    );
  }
  return request.resolvedAt;
}

function terminalStatus(value: string): "applied" | "declined" | "stale" {
  if (value === "applied" || value === "declined" || value === "stale") return value;
  throw new Error(`Approval Request archival refused non-terminal status ${value}`);
}
