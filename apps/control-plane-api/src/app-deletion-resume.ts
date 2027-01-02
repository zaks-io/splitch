import {
  type PersonalAccessTokenPermission,
  personalAccessTokenAuthority,
  personalAccessTokenPermissions,
} from "@splitch/contracts";
import {
  type AppDeletionSagaRow,
  appDeletionOrganizationScopeHash,
  appDeletionRetryActorHash,
  type Repository,
} from "@splitch/db";
import type { AuthResolver, Principal } from "@splitch/worker-runtime";
import { deriveBinding, membershipClaimsInScopes } from "./scope-binding";

type IdentityRepo = Pick<Repository, "identity">;

/** The canonical App a request asks to delete, or null for every other request. */
export function appDeletionTarget(request: Request): string | null {
  if (request.method !== "DELETE") return null;
  return /^\/apps\/(app_[^/]+)$/.exec(new URL(request.url).pathname)?.[1] ?? null;
}

/**
 * The deletion this actor started, once its App and memberships are gone. A
 * deletion that has not crossed that boundary still has live membership to check.
 */
export async function findStartedAppDeletion(
  repo: IdentityRepo,
  actorId: string,
  appId: string,
): Promise<AppDeletionSagaRow | null> {
  const saga = await repo.identity.getAppDeletionSaga(appId);
  if (!saga || saga.phase === "started") return null;
  const actorMatches =
    saga.phase === "complete"
      ? saga.retryActorHash !== null &&
        saga.retryActorHash === (await appDeletionRetryActorHash(appId, actorId))
      : saga.actorId === actorId;
  return actorMatches ? saga : null;
}

/**
 * The Organization a bearer credential may finish this deletion under. The record
 * replaces only the deleted App membership: Organization membership is still live,
 * so removing the actor from the Organization also ends the retry.
 */
export async function resolveAppDeletionResume(
  repo: IdentityRepo,
  actorId: string,
  appId: string,
): Promise<{ organizationId: string } | null> {
  const saga = await findStartedAppDeletion(repo, actorId, appId);
  if (!saga) return null;
  for (const { orgId } of await repo.identity.listOrgMembershipsForUser(actorId)) {
    const matches =
      saga.organizationScopeHash === null
        ? saga.organizationId === orgId
        : saga.organizationScopeHash === (await appDeletionOrganizationScopeHash(orgId));
    if (matches) return { organizationId: orgId };
  }
  return null;
}

/**
 * Credentials that read authority from live membership lose the App with the
 * deletion itself. Restore it for this one route, still clamped by a Personal
 * Access Token's own grants.
 */
export function withAppDeletionResume(resolver: AuthResolver, repo: IdentityRepo): AuthResolver {
  return async (request) => {
    const result = await resolver(request);
    if (!result.ok || !result.principal.liveMembership) return result;
    const { principal } = result;
    const appId = appDeletionTarget(request);
    if (appId === null || namesApp(principal, appId)) return result;
    const access = await resolveAppDeletionResume(repo, principal.id, appId);
    if (!access) return result;
    return { ok: true, principal: withDeletedApp(principal, appId, access.organizationId) };
  };
}

function namesApp(principal: Principal, appId: string): boolean {
  return membershipClaimsInScopes(principal.scopes).some(
    (claim) => claim.axis === "app" && claim.id === appId,
  );
}

function withDeletedApp(principal: Principal, appId: string, organizationId: string): Principal {
  const token = principal.personalAccessToken;
  if (!token) return withScopes(principal, [`app:${appId}:owner`]);
  if (!token.metadata) throw new Error("App deletion retry requires the token's current grants");
  const added = personalAccessTokenAuthority(
    { organizations: [], apps: [{ id: appId, organizationId, role: "owner" }] },
    token.metadata.grants,
  );
  const permissions = { ...token.permissions };
  for (const permission of personalAccessTokenPermissions satisfies readonly PersonalAccessTokenPermission[]) {
    const current = token.permissions[permission];
    permissions[permission] = {
      ...current,
      scopes: [...current.scopes, ...added.permissions[permission].scopes],
    };
  }
  return {
    ...withScopes(principal, added.scopes),
    personalAccessToken: { ...token, permissions },
  };
}

function withScopes(principal: Principal, added: readonly string[]): Principal {
  const scopes = [...principal.scopes, ...added];
  const { orgId, appId } = deriveBinding(scopes);
  return { ...principal, scopes, orgId, appId };
}
