import { isNotNull, isNull, sql } from "drizzle-orm";
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { createdAt, updatedAt, userRef } from "./columns";

/**
 * Identity-domain D1 tables: Organization tier, memberships, Apps, Environments,
 * and the trusted-IdP allow-list.
 * Source of truth: docs/spec/contracts/storage-schemas-d1.md plus the
 * billing-seam / provisional columns in
 * docs/spec/control-plane/organization-and-membership.md and the trusted_idps
 * shape in docs/spec/control-plane/access-control-matrix.md.
 *
 * No table has RLS: `app_id` (tenant) / `org_id` (org) scoping is enforced in the
 * Worker data-access seam (ADR-0018). These columns exist from day one so that
 * seam can always filter on them.
 */

const DEFAULT_ENVIRONMENT_POLICY = JSON.stringify({
  variantAvailability: "allow",
  targetingRolloutValue: "allow",
  enabledState: "allow",
  startExperimentRun: "allow",
});

export const organizations = sqliteTable(
  "organizations",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    // URL handle. Persisted rather than derived from `name`: the Panel routes on
    // it (`/:orgSlug/...`), so deriving meant a rename silently broke every live
    // URL and two same-named Orgs collided at session materialization.
    slug: text("slug").notNull(),
    plan: text("plan").notNull().default("free"),
    // Billing seam: shape exists, live Stripe integration deferred. Nullable.
    stripeCustomerId: text("stripe_customer_id"),
    stripeSubscriptionId: text("stripe_subscription_id"),
    // 0|1. Enterprise SSO wired via WorkOS.
    ssoEnabled: integer("sso_enabled", { mode: "boolean" }).notNull().default(false),
    // Provisional-org reaper: true while created by the anon door, not yet claimed.
    // is_provisional = 1 implies demo_expires_at IS NOT NULL (enforced in the seam).
    isProvisional: integer("is_provisional", { mode: "boolean" }).notNull().default(false),
    demoExpiresAt: text("demo_expires_at"),
    // Set only by the atomic Door B transfer acquisition batch.
    claimAcquiredAt: text("claim_acquired_at"),
    claimAcquisitionToken: text("claim_acquisition_token"),
    // Cleared on completion; identifies same-key losers while the batch is in flight.
    claimAcquisitionKeyHash: text("claim_acquisition_key_hash"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  // Global, not per-Org: the slug is the Panel's URL handle and must resolve to
  // exactly one Organization. This index IS the collision check the create path
  // relies on — a losing INSERT fails here rather than being pre-checked in a
  // read that another request could race.
  (t) => [
    uniqueIndex("organizations_slug_unique").on(t.slug),
    index("organizations_provisional_expiry_idx")
      .on(t.demoExpiresAt)
      .where(sql`${t.isProvisional} = 1 AND ${t.demoExpiresAt} IS NOT NULL`),
  ],
);

export const orgMemberships = sqliteTable(
  "org_memberships",
  {
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id),
    userId: text("user_id").notNull(),
    role: text("role").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.userId] }),
    index("org_memberships_user_id_idx").on(t.userId),
  ],
);

export const apps = sqliteTable(
  "apps",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id),
    name: text("name").notNull(),
    key: text("key").notNull(),
    description: text("description"),
    createIdempotencyKey: text("create_idempotency_key"),
    createRequestHash: text("create_request_hash"),
    createResponse: text("create_response"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: userRef("created_by"),
  },
  (t) => [
    uniqueIndex("apps_org_key_unique").on(t.organizationId, t.key),
    uniqueIndex("apps_create_idempotency_unique").on(
      t.organizationId,
      t.createdBy,
      t.createIdempotencyKey,
    ),
    uniqueIndex("apps_create_idempotency_system_unique")
      .on(t.organizationId, t.createIdempotencyKey)
      .where(sql`${t.createdBy} IS NULL AND ${t.createIdempotencyKey} IS NOT NULL`),
  ],
);

/**
 * Durable recovery record for App deletion. It deliberately has no App foreign
 * key: the record is the authenticated continuation after the App row is gone.
 */
export const appDeletionSagas = sqliteTable(
  "app_deletion_sagas",
  {
    appId: text("app_id").primaryKey(),
    generationId: text("generation_id").notNull(),
    organizationId: text("organization_id"),
    actorId: text("actor_id"),
    deleteBeforeTs: text("delete_before_ts"),
    retryActorHash: text("retry_actor_hash"),
    organizationScopeHash: text("organization_scope_hash"),
    phase: text("phase").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("app_deletion_sagas_unfinished_idx")
      .on(t.updatedAt)
      .where(sql`${t.phase} = 'd1_deleted'`),
  ],
);

export const appMemberships = sqliteTable(
  "app_memberships",
  {
    appId: text("app_id")
      .notNull()
      .references(() => apps.id),
    userId: text("user_id").notNull(),
    role: text("role").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.appId, t.userId] }),
    index("app_memberships_user_id_idx").on(t.userId),
  ],
);

export const environments = sqliteTable(
  "environments",
  {
    id: text("id").primaryKey(),
    appId: text("app_id")
      .notNull()
      .references(() => apps.id),
    key: text("key").notNull(),
    name: text("name").notNull(),
    policy: text("policy").notNull().default(DEFAULT_ENVIRONMENT_POLICY),
    configVersion: integer("config_version").notNull().default(0),
    expiresAt: text("expires_at"),
    syncedFromEnvironmentId: text("synced_from_environment_id"),
    syncedAt: text("synced_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: userRef("created_by"),
  },
  (t) => [
    uniqueIndex("environments_app_key_unique").on(t.appId, t.key),
    index("environments_expires_at_idx").on(t.expiresAt).where(isNotNull(t.expiresAt)),
  ],
);

export const deviceRefreshSessions = sqliteTable("device_refresh_sessions", {
  refreshTokenHash: text("refresh_token_hash").primaryKey(),
  providerSessionId: text("provider_session_id").notNull(),
  userId: text("user_id").notNull(),
  providerOrganizationId: text("provider_organization_id").notNull(),
  selectedAppScope: text("selected_app_scope").notNull(),
  createdAt: createdAt(),
});

/**
 * Bounded Door B workflow state. Identifiers are SHA-256 digests, never raw
 * email addresses, WorkOS user ids, OTPs, or session tokens.
 */
export const claimVerifications = sqliteTable(
  "claim_verifications",
  {
    id: text("id").primaryKey(),
    provisionalUserHash: text("provisional_user_hash").notNull(),
    emailHash: text("email_hash").notNull(),
    selectedResource: text("selected_resource"),
    expiresAt: text("expires_at").notNull(),
    attempts: integer("attempts").notNull().default(0),
    verifiedAt: text("verified_at"),
    consumedAt: text("consumed_at"),
    createdAt: createdAt(),
  },
  (t) => [
    index("claim_verifications_subject_email_idx").on(t.provisionalUserHash, t.emailHash),
    index("claim_verifications_expires_at_idx").on(t.expiresAt),
  ],
);

export const claimConsentAttempts = sqliteTable(
  "claim_consent_attempts",
  {
    id: text("id").primaryKey(),
    verificationId: text("verification_id")
      .notNull()
      .references(() => claimVerifications.id),
    existingUserHash: text("existing_user_hash").notNull(),
    expiresAt: text("expires_at").notNull(),
    approvedAt: text("approved_at"),
    consumedAt: text("consumed_at"),
    createdAt: createdAt(),
  },
  (t) => [index("claim_consent_attempts_verification_idx").on(t.verificationId)],
);

export const claimIdempotency = sqliteTable(
  "claim_idempotency",
  {
    keyHash: text("key_hash").notNull(),
    verificationId: text("verification_id")
      .notNull()
      .references(() => claimVerifications.id),
    provisionalUserHash: text("provisional_user_hash").notNull(),
    emailHash: text("email_hash").notNull(),
    organizationHash: text("organization_hash").notNull(),
    appHash: text("app_hash").notNull(),
    verifiedUserHash: text("verified_user_hash").notNull(),
    selectedResource: text("selected_resource"),
    // NULL owns an in-flight ceremony; a timestamp makes its retry replayable.
    completedAt: text("completed_at"),
    // Set before the one-use provider confirmation so a retry can reconcile an
    // interrupted response from WorkOS without guessing that the OTP failed.
    providerConfirmationStartedAt: text("provider_confirmation_started_at"),
    expiresAt: text("expires_at").notNull(),
  },
  (t) => [
    primaryKey({
      columns: [
        t.keyHash,
        t.provisionalUserHash,
        t.emailHash,
        t.organizationHash,
        t.appHash,
        t.verifiedUserHash,
      ],
    }),
    index("claim_idempotency_expires_at_idx").on(t.expiresAt),
    index("claim_idempotency_verification_id_idx").on(t.verificationId),
  ],
);

/**
 * Trusted IdP allow-list for ID-JAG validation (access-control-matrix.md). Org
 * owner CRUD only; unknown `issuer` fails loud as `unknown_issuer`. `enabled = 0`
 * IdPs are rejected, never silently skipped.
 *
 * `org_id` is the tenancy boundary (access-control-matrix.md:53-55):
 *  - NULL  → a splitch-INTERNAL GLOBAL seed (Anthropic/OpenAI/Cursor), trusted
 *    platform-wide, seeded at deploy, NOT user-mutable through the CRUD path.
 *  - non-NULL → a TENANT's OWN IdP, owned by exactly that Org. A tenant may only
 *    list/delete its own rows; it can never see, mutate, or delete a global seed
 *    or another tenant's IdP.
 *
 * Collapsing both into one flat global table is the cross-tenant impersonation
 * vector this column closes: a tenant-registered issuer must never be honored for
 * a victim in a different tenant. Issuer is unique PER scope (one tenant's custom
 * issuer cannot shadow another's or a global seed), so the uniqueness index keys
 * on (org_id, issuer), not issuer alone.
 */
export const trustedIdps = sqliteTable(
  "trusted_idps",
  {
    idpId: text("idp_id").primaryKey(),
    // NULL = splitch-internal global seed; non-NULL = this tenant's own IdP.
    orgId: text("org_id"),
    issuer: text("issuer").notNull(),
    jwksUri: text("jwks_uri").notNull(),
    // JSON string array of expected `aud` values (client IDs for this IdP).
    clientIds: text("client_ids").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("trusted_idps_org_issuer_unique").on(t.orgId, t.issuer),
    uniqueIndex("trusted_idps_global_issuer_unique").on(t.issuer).where(isNull(t.orgId)),
  ],
);
