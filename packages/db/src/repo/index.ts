import { makeApprovalRepo } from "./approvals";
import { makeAuditEventRepo } from "./audit-events";
import { makeClaimStateRepo } from "./claim-state";
import { createDb } from "./client";
import { makeCloudflareIntegrationRepo } from "./cloudflare-integrations";
import { makeConvexIntegrationRepo } from "./convex-integrations";
import { makeCredentialRepo } from "./credentials";
import { makeEnvironmentSnapshotDeletionRepo } from "./environment-snapshot-deletions";
import { makeEnvironmentSnapshotPublicationRepo } from "./environment-snapshot-publications";
import { makeEventDefinitionRepo } from "./event-definitions";
import { makeExperimentConclusionRepo } from "./experiment-conclusions";
import { makeExperimentRepo } from "./experiments";
import { makeFlagChangeEventRepo } from "./flag-change-events";
import { makeFlagEvaluationReads } from "./flag-evaluation-reads";
import { makeFlagHealthReads } from "./flag-health-reads";
import { makeFlagRepo } from "./flags";
import { makeIdentityRepo } from "./identity";
import { makeIntegrationDeliveryScheduleRepo } from "./integration-delivery-schedule";
import type { OnDeliveryWork } from "./integration-delivery-writes";
import { makePersonalAccessTokenRepo } from "./personal-access-tokens";
import { makePrivacyRepo } from "./privacy";
import { makeRunSnapshotDeliveryRepo } from "./run-snapshot-deliveries";
import { makeRunSrmAlarmRepo } from "./run-srm-alarms";
import { probeScheduledDueWork, type ScheduledDueWorkInput } from "./scheduled-due-work";
import { makeSentryIntegrationRepo } from "./sentry-integrations";

/**
 * The single tenant-isolation seam (ADR-0018).
 *
 * `createRepository` is the ONLY public entry into D1 access. It binds the raw
 * Drizzle client internally (never returning it) and hands back a `Repository`
 * whose every tenant-scoped method demands a scope value object built by
 * `appScope` / `envScope`. There is no public method that returns the raw
 * client or runs an arbitrary query, so a cross-App or app_id-less read is
 * unconstructible by signature — the structural property SPL-11 is built around.
 *
 * This is also the designated migration boundary: a later move to Postgres+RLS
 * swaps the client and the scope-bound builders here; callers, which only ever
 * see this `Repository` shape, are unaffected.
 */
export function createRepository(d1: D1Database, onDeliveryWork?: OnDeliveryWork) {
  const db = createDb(d1, onDeliveryWork);
  return {
    scheduledDueWork: (input: ScheduledDueWorkInput) => probeScheduledDueWork(db, input),
    auditEvents: makeAuditEventRepo(db, d1),
    flags: makeFlagRepo(db),
    flagEvaluation: makeFlagEvaluationReads(db),
    flagHealth: makeFlagHealthReads(db),
    experiments: makeExperimentRepo(db),
    experimentConclusions: makeExperimentConclusionRepo(db, d1),
    eventDefinitions: makeEventDefinitionRepo(db, d1),
    credentials: makeCredentialRepo(db),
    environmentSnapshotDeletions: makeEnvironmentSnapshotDeletionRepo(db),
    environmentSnapshotPublications: makeEnvironmentSnapshotPublicationRepo(db),
    integrationDeliverySchedule: makeIntegrationDeliveryScheduleRepo(db),
    convex: makeConvexIntegrationRepo(d1, onDeliveryWork),
    cloudflare: makeCloudflareIntegrationRepo(d1, onDeliveryWork),
    sentry: makeSentryIntegrationRepo(d1),
    flagChangeEvents: makeFlagChangeEventRepo(d1, db),
    claim: makeClaimStateRepo(d1),
    identity: makeIdentityRepo(db, d1),
    personalAccessTokens: makePersonalAccessTokenRepo(db, d1),
    privacy: makePrivacyRepo(db, d1),
    runSnapshotDeliveries: makeRunSnapshotDeliveryRepo(db),
    approvals: makeApprovalRepo(db, d1),
    runSrmAlarms: makeRunSrmAlarmRepo(db, d1),
  };
}

export type Repository = ReturnType<typeof createRepository>;
export type {
  ApprovalCommit,
  ApprovalDisposition,
  ApprovalFailure,
  ApprovalTargetState,
} from "./approval-types";
