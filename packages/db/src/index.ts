export type { AuditContext, AuditEventInput } from "./repo/audit-event-write";
export type { AuditEventRow } from "./repo/audit-events";
/**
 * @splitch/db — the authoritative D1 schema AND the single tenant-isolation
 * data-access seam (ADR-0018).
 *
 * Consumers (control-plane-api, analysis-api, auth-api) get D1 access ONLY
 * through `createRepository`, whose every tenant-scoped method binds
 * `app_id` (+ `environment_id` on per-Environment tables) as a mandatory WHERE.
 * The raw Drizzle client is constructed inside `repo/` and is NEVER exported, so
 * no raw client escapes this layer and a cross-App / app_id-less query is
 * unconstructible by type. The depcruise + Semgrep rules backstop this by
 * forbidding any module outside `repo/` from importing `drizzle-orm/d1`.
 *
 * The table objects are still exported because drizzle-kit (migration codegen)
 * and the schema migration test read them; they are inert column definitions,
 * not a query handle.
 */

// biome-ignore lint/performance/noBarrelFile: package public-API entry (exports "." → index.js); the seam + schema surface is intentionally aggregated here
export {
  type AppDeletionSagaRow,
  appDeletionOrganizationScopeHash,
  appDeletionRetryActorHash,
} from "./repo/app-deletion-sagas";
export type {
  CloudflareInstallationRow,
  CloudflareInstallationWrite,
} from "./repo/cloudflare-integrations";
export {
  type ConvexInstallationRow,
  type ConvexInstallationWrite,
  convexInstallationEnvironmentVersion,
  wasConvexInstallationCreated,
} from "./repo/convex-integrations";
export type { FlagChangeEventRow } from "./repo/flag-change-events";
export type { FlagChangeLogFilter, FlagChangeLogRow } from "./repo/flag-change-log-reads";
export type { ReplaceTargetingRulesResult } from "./repo/flag-config-direct-write";
export type { CreateFlagResult } from "./repo/flag-create";
export type { FlagDeletionCodeRemovalRecord } from "./repo/flag-deletion-code-removal";
export type { FlagDefinitionPatch } from "./repo/flag-lifecycle-reads";
export type { UpdateVariantResult } from "./repo/flag-variant-approval";
export type { RemoveVariantResult, TargetingRuleVariantRef } from "./repo/flag-variant-ops";
export type { VariantFrozenChange, VariantRunFreeze } from "./repo/flag-variant-run-freeze";
export type {
  ApprovalCommit,
  ApprovalDisposition,
  ApprovalFailure,
  ApprovalTargetState,
  Repository,
} from "./repo/index";
// The tenant-isolation seam: the only public way to reach D1. The scope
// constructors come straight from the internal scope module (this root barrel
// is INSIDE packages/db, so reaching repo/* is allowed; outside code cannot).
export { createRepository } from "./repo/index";
export type { ExpectedMetricSnapshot } from "./repo/metric-run-lock";
export {
  PersonalAccessTokenClaimRefused,
  type PersonalAccessTokenStepUpUse,
} from "./repo/personal-access-token-authorization";
export type {
  PersonalAccessTokenPatch,
  PersonalAccessTokenRow,
} from "./repo/personal-access-tokens";
export type { ScheduledDueWork, ScheduledDueWorkResult } from "./repo/scheduled-due-work";
export type { EnvScope, MultiAppScope, TenantScope } from "./repo/scope";
export { appScope, envScope, multiAppScope } from "./repo/scope";
export type { ScopedTable } from "./repo/scoped-table";
export type { SentryInstallationRow, SentryInstallationWrite } from "./repo/sentry-integrations";
export {
  apiKeys,
  appDeletionSagas,
  appMemberships,
  approvalRequests,
  approvalReviews,
  apps,
  clientKeys,
  cloudflareConfigDeliveries,
  cloudflareInstallations,
  conclusionApprovalRequests,
  configWebhookDeliveries,
  controlPlaneAuditEvents,
  convexInstallations,
  deviceRefreshSessions,
  entityDeletions,
  environments,
  eventDefinitions,
  eventDefinitionVersions,
  experimentConclusions,
  experiments,
  flagConfigs,
  flags,
  metrics,
  organizations,
  orgMemberships,
  personalAccessTokens,
  privacyRequests,
  runSrmAlarms,
  runs,
  segments,
  targetingRules,
  trustedIdps,
  variants,
} from "./schema/index";
