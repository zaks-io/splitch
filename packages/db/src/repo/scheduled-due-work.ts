import { exists, sql } from "drizzle-orm";
import { controlPlaneAuditEvents } from "../schema/control-plane-audit-events";
import {
  environmentSnapshotDeletions,
  environmentSnapshotPublications,
} from "../schema/environment-snapshots";
import { environments } from "../schema/identity";
import { runSnapshotDeliveries } from "../schema/run-snapshot-deliveries";
import { buildPendingAuditEventsPredicate } from "./audit-events";
import type { Db } from "./client";
import { dueEnvironmentSnapshotPublications } from "./environment-snapshot-publications";
import {
  buildIntegrationDeliveryLagQuery,
  type IntegrationDeliveryLag,
} from "./integration-delivery-lag";
import { buildDueDeliveryEnvironmentsQuery } from "./integration-delivery-schedule";
import { dueRunSnapshotDeliveries } from "./run-snapshot-deliveries";
import {
  buildDueSentryInstallationsPredicate,
  buildExpiredPersonalAccessTokenRotationsPredicate,
  buildExpiredPersonalAccessTokenStepUpUsesPredicate,
  buildExpiredPrivacyArtifactsPredicate,
  buildPendingPersonalAccessTokenRotationsPredicate,
  buildPrivacyJobsReconciliationPredicate,
  buildUnfinishedAppDeletionsPredicate,
  personalAccessTokenRetentionCutoff,
} from "./scheduled-due-predicates";
import { buildExpiredTemporaryEnvironmentsPredicate } from "./temporary-environments";

export interface ScheduledDueWork {
  privacyReconciliation: boolean;
  appDeletionCompletion: boolean;
  privacyArtifactPurge: boolean;
  personalAccessTokenRetention: boolean;
  temporaryEnvironmentTeardown: boolean;
  auditEventForwarding: boolean;
  runSnapshotDelivery: boolean;
  sentryWebhookDispatch: boolean;
  environmentSnapshotDeletion: boolean;
  environmentSnapshotPublication: boolean;
}

export interface ScheduledDueWorkInput {
  now: string;
  privacyUpdatedBefore: string;
  rotationUpdatedBefore: string;
  appDeletionUpdatedBefore: string;
  includeMinuteReads?: boolean;
}

export interface ScheduledDueWorkResult extends ScheduledDueWork {
  delivery?: {
    scopes: Array<{ appId: string; environmentId: string }>;
    lag: Record<"convex" | "cloudflare", IntegrationDeliveryLag[]>;
  };
}

/** System sweep; job claims retain their existing scopes. */
export async function probeScheduledDueWork(
  db: Db,
  input: ScheduledDueWorkInput,
): Promise<ScheduledDueWorkResult> {
  const { now } = input;
  const cutoff = personalAccessTokenRetentionCutoff(now);
  const reconciliation = buildPrivacyJobsReconciliationPredicate({
    now,
    updatedBefore: input.privacyUpdatedBefore,
  });
  const artifacts = buildExpiredPrivacyArtifactsPredicate(now);
  const rotations = buildPendingPersonalAccessTokenRotationsPredicate(input.rotationUpdatedBefore);
  const expiredRotations = buildExpiredPersonalAccessTokenRotationsPredicate(cutoff);
  const expiredUses = buildExpiredPersonalAccessTokenStepUpUsesPredicate(cutoff);
  const sentry = buildDueSentryInstallationsPredicate(now);
  const deletions = db.select({ due: sql`1` }).from(environmentSnapshotDeletions);
  const publications = db
    .select({ due: sql`1` })
    .from(environmentSnapshotPublications)
    .where(dueEnvironmentSnapshotPublications(Math.floor(Date.parse(now) / 1_000)));
  const snapshotWork = db
    .select({
      deletes: exists(deletions).mapWith(Number),
      publications: exists(publications).mapWith(Number),
    })
    .from(sql`(SELECT 1)`);
  const statements = [
    db.select({ due: sql`1` }).from(sql`privacy_jobs`).where(reconciliation).limit(1),
    db.select({ due: sql`1` }).from(sql`privacy_jobs`).where(artifacts).limit(1),
    db.select({ due: sql`1` }).from(sql`personal_access_token_rotations`).where(rotations).limit(1),
    db
      .select({ due: sql`1` })
      .from(sql`personal_access_token_rotations`)
      .where(expiredRotations)
      .limit(1),
    db
      .select({ due: sql`1` })
      .from(sql`personal_access_token_step_up_uses u`)
      .where(expiredUses)
      .limit(1),
    db
      .select({ due: sql`1` })
      .from(environments)
      .where(buildExpiredTemporaryEnvironmentsPredicate(now))
      .limit(1),
    db
      .select({ due: sql`1` })
      .from(controlPlaneAuditEvents)
      .where(buildPendingAuditEventsPredicate())
      .limit(1),
    db.select({ due: sql`1` }).from(sql`sentry_installations`).where(sentry).limit(1),
    snapshotWork,
  ] as const;
  const unfinishedAppDeletions = () =>
    db
      .select({ due: sql`1` })
      .from(sql`app_deletion_sagas`)
      .where(buildUnfinishedAppDeletionsPredicate(input.appDeletionUpdatedBefore))
      .limit(1);
  const runSnapshots = () =>
    db
      .select({ due: sql`1` })
      .from(runSnapshotDeliveries)
      .where(dueRunSnapshotDeliveries(now))
      .limit(1);
  let results: readonly unknown[][];
  let delivery: ScheduledDueWorkResult["delivery"];
  let runSnapshotDelivery = false;
  let appDeletionCompletion = false;
  let snapshots: Awaited<typeof snapshotWork>[number] | undefined;
  if (input.includeMinuteReads) {
    const rows = await db.batch([
      ...statements,
      buildDueDeliveryEnvironmentsQuery(db, { now }),
      buildIntegrationDeliveryLagQuery(db, "convex", now),
      buildIntegrationDeliveryLagQuery(db, "cloudflare", now),
      runSnapshots(),
      unfinishedAppDeletions(),
    ]);
    assertCompleteBatch(rows, 14);
    results = rows;
    delivery = { scopes: rows[9], lag: { convex: rows[10], cloudflare: rows[11] } };
    runSnapshotDelivery = rows[12].length > 0;
    appDeletionCompletion = rows[13].length > 0;
    snapshots = rows[8][0];
  } else {
    const rows = await db.batch(statements);
    assertCompleteBatch(rows, 9);
    results = rows;
    snapshots = rows[8][0];
  }
  const due = (index: number) => {
    const result = results[index];
    if (!result) throw new Error("scheduled due-work probe: missing D1 result");
    return result.length > 0;
  };
  if (!snapshots) throw new Error("scheduled due-work probe: missing snapshot D1 result");
  return {
    ...(delivery ? { delivery } : {}),
    privacyReconciliation: due(0),
    appDeletionCompletion,
    privacyArtifactPurge: due(1),
    personalAccessTokenRetention: due(2) || due(3) || due(4),
    temporaryEnvironmentTeardown: due(5),
    auditEventForwarding: due(6),
    runSnapshotDelivery,
    sentryWebhookDispatch: due(7),
    environmentSnapshotDeletion: snapshots.deletes === 1,
    environmentSnapshotPublication: snapshots.publications === 1,
  };
}

function assertCompleteBatch(rows: readonly unknown[], expected: number): void {
  if (rows.length !== expected) throw new Error("scheduled due-work probe: incomplete D1 batch");
}
