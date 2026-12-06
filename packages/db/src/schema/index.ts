/**
 * The authoritative Drizzle D1 schema for the whole splitch corpus, split by
 * domain so no single file passes the 300-line guard. drizzle-kit reads this
 * barrel (see drizzle.config.ts) to generate the migration set; consumers import
 * the named tables from here.
 */

// biome-ignore lint/performance/noBarrelFile: package schema entry — drizzle-kit reads it and consumers import named tables from one place
export { approvalRequests, approvalReviews } from "./approvals";
export { controlPlaneAuditEvents } from "./control-plane-audit-events";
export { apiKeys, clientKeys } from "./credentials";
export {
  environmentSnapshotDeletions,
  environmentSnapshotFlagSizes,
  environmentSnapshotPublications,
  environmentSnapshotTotals,
} from "./environment-snapshots";
export { eventDefinitions, eventDefinitionVersions } from "./event-definitions";
export { conclusionApprovalRequests, experimentConclusions } from "./experiment-conclusions";
export { experiments, metrics, runSrmAlarms, runs } from "./experiments";
export { flagChangeEvents } from "./flag-change-events";
export { flagConfigs, flags, segments, targetingRules, variants } from "./flags";
export {
  appDeletionSagas,
  appMemberships,
  apps,
  claimConsentAttempts,
  claimIdempotency,
  claimVerifications,
  deviceRefreshSessions,
  environments,
  organizations,
  orgMemberships,
  trustedIdps,
} from "./identity";
export {
  cloudflareConfigDeliveries,
  cloudflareInstallations,
  configWebhookDeliveries,
  convexInstallations,
  sentryInstallations,
} from "./integrations";
export {
  personalAccessTokenRotations,
  personalAccessTokenStepUpUses,
} from "./personal-access-token-step-up";
export { personalAccessTokens } from "./personal-access-tokens";
export { entityDeletions, privacyJobs, privacyRequests } from "./privacy";
export { runSnapshotDeliveries, runStartResets } from "./run-snapshot-deliveries";
