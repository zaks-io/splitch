import {
  type AppEntityRef,
  parseAppEntityRef,
  parseAppEvaluationRef,
  parseEntityIdentityDelivery,
} from "./app-identity-row-input";
import { completeEntityDeliveryPermit } from "./entity-delivery-permit-client";
import { type AppEvaluationCommitRef, entityStub } from "./entity-metric-privacy";
import { evaluationCommitOutbox } from "./evaluation-commit-outbox-client";
import {
  hasDeliveryPermits,
  recordDeliveryPermit,
  releaseDeliveryPermit,
} from "./raw-event-delivery-permit";
import type { Env } from "./types";

export const APP_ENTITY_PREFIX = "privacy:app-entity:";
const APP_EVALUATION_PREFIX = "privacy:app-evaluation:";
const LEGACY_EVALUATION_PAGE_SIZE = 100;
const APP_RESET_SUPPRESSION_KEY = "privacy:app-reset-suppression";
const APP_ACTIVE_VERSION_KEY = "privacy:app-active-version";

interface AppResetSuppression {
  resetId: string;
  blockedVersion: string;
}

export async function registerAppEntity(
  storage: DurableObjectStorage,
  request: Request,
): Promise<Response> {
  const ref = parseAppEntityRef(await request.json());
  if (!(await admitVersion(storage, ref.identityVersion))) return suppressed();
  await storage.put(`${APP_ENTITY_PREFIX}${ref.idType}:${ref.entityFamilyHash}`, ref);
  return Response.json({ suppressed: false });
}

export async function registerAppEvaluation(
  storage: DurableObjectStorage,
  request: Request,
): Promise<Response> {
  const ref = parseAppEvaluationRef(await request.json());
  if (!(await admitVersion(storage, ref.identityVersion))) return suppressed();
  await storage.put(`${APP_EVALUATION_PREFIX}${ref.commitIdentity}`, ref);
  return Response.json({ suppressed: false });
}

/** The admission half, for queue-backed datasources that batch the append themselves. */
export async function admitEntityIdentityRow(
  storage: DurableObjectStorage,
  env: Env,
  request: Request,
): Promise<Response> {
  return forwardEntityIdentityRow(storage, env, request);
}

async function forwardEntityIdentityRow(
  storage: DurableObjectStorage,
  env: Env,
  request: Request,
): Promise<Response> {
  const body = (await request.json()) as Record<string, unknown>;
  const { row, datasource, deliveryId, ref } = parseEntityIdentityDelivery(body);
  if (!(await admitVersion(storage, ref.identityVersion))) {
    if (deliveryId !== undefined) {
      await releaseForwardedPermit(storage, env, ref, deliveryId);
    }
    return suppressed();
  }
  await recordDeliveryPermit(storage, deliveryId);
  await storage.put(`${APP_ENTITY_PREFIX}${ref.idType}:${ref.entityFamilyHash}`, ref);
  try {
    const response = await entityStub(env.ENTITY_METRIC_PRIVACY, ref).fetch(
      "https://entity-privacy.local/admit-row",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ datasource, row, deliveryId }),
      },
    );
    if (!response.ok) throw new Error(`Entity identity delivery returned ${response.status}`);
    const result = (await response.json()) as { suppressed?: unknown };
    if (typeof result.suppressed !== "boolean") {
      throw new Error("Entity identity delivery returned an invalid result");
    }
    if (result.suppressed && deliveryId !== undefined) {
      await releaseForwardedPermit(storage, env, ref, deliveryId);
    }
    return Response.json(result);
  } catch (error) {
    if (deliveryId !== undefined) await releaseForwardedPermit(storage, env, ref, deliveryId);
    throw error;
  }
}

async function releaseForwardedPermit(
  storage: DurableObjectStorage,
  env: Env,
  ref: AppEntityRef,
  deliveryId: string,
): Promise<void> {
  try {
    await completeEntityDeliveryPermit(env.ENTITY_METRIC_PRIVACY, ref, deliveryId);
  } finally {
    await releaseDeliveryPermit(storage, deliveryId);
  }
}

export async function resetAppIdentityDelivery(
  storage: DurableObjectStorage,
  env: Env,
  request: Request,
): Promise<Response> {
  const body = (await request.json()) as Record<string, unknown>;
  if (
    typeof body.appId !== "string" ||
    typeof body.resetId !== "string" ||
    typeof body.currentVersion !== "string"
  ) {
    throw new Error("App identity reset inventory input is invalid");
  }
  const existing = await storage.get<AppResetSuppression>(APP_RESET_SUPPRESSION_KEY);
  if (existing && existing.resetId !== body.resetId) {
    throw new Error("a different App identity reset is already running");
  }
  const activeVersion = await storage.get<string>(APP_ACTIVE_VERSION_KEY);
  if (activeVersion !== undefined && activeVersion !== body.currentVersion) {
    throw new Error("App identity reset current version does not match delivery generation");
  }
  await storage.put(APP_RESET_SUPPRESSION_KEY, {
    resetId: body.resetId,
    blockedVersion: body.currentVersion,
  });
  if (await hasDeliveryPermits(storage)) {
    return new Response("raw event deliveries are pending", { status: 409 });
  }
  const refs = await storage.list<AppEntityRef>({ prefix: APP_ENTITY_PREFIX });
  const commitCount = await purgeEvaluationCommits(storage, env);
  await purgeEntities(storage, env, refs, new Date().toISOString());
  return Response.json({
    proof: `event-delivery:entities=${refs.size};evaluation_commits=${commitCount}`,
  });
}

export async function completeAppIdentityDeliveryReset(
  storage: DurableObjectStorage,
  request: Request,
): Promise<Response> {
  const body = (await request.json()) as Record<string, unknown>;
  const existing = await storage.get<AppResetSuppression>(APP_RESET_SUPPRESSION_KEY);
  const activeVersion = await storage.get<string>(APP_ACTIVE_VERSION_KEY);
  if (
    existing === undefined &&
    typeof body.nextVersion === "string" &&
    activeVersion === body.nextVersion
  ) {
    return Response.json({ completed: true });
  }
  if (
    !existing ||
    body.resetId !== existing.resetId ||
    typeof body.nextVersion !== "string" ||
    body.nextVersion === existing.blockedVersion
  ) {
    throw new Error("App identity reset completion does not match suppression");
  }
  const [entities, commits] = await Promise.all([
    storage.list({ prefix: APP_ENTITY_PREFIX }),
    storage.list({ prefix: APP_EVALUATION_PREFIX, limit: 1 }),
  ]);
  if (entities.size > 0 || commits.size > 0) {
    throw new Error("App identity reset delivery inventory is not empty");
  }
  await storage.put(APP_ACTIVE_VERSION_KEY, body.nextVersion);
  await storage.delete(APP_RESET_SUPPRESSION_KEY);
  return Response.json({ completed: true });
}

export async function admitVersion(
  storage: DurableObjectStorage | DurableObjectTransaction,
  identityVersion: string,
): Promise<boolean> {
  if ((await storage.get(APP_RESET_SUPPRESSION_KEY)) !== undefined) return false;
  const active = await storage.get<string>(APP_ACTIVE_VERSION_KEY);
  if (active === undefined) {
    await storage.put(APP_ACTIVE_VERSION_KEY, identityVersion);
    return true;
  }
  return active === identityVersion;
}

/** Old Workers may still register these during a compatible rollout. */
async function purgeEvaluationCommits(storage: DurableObjectStorage, env: Env): Promise<number> {
  let purged = 0;
  for (;;) {
    const commits = await legacyEvaluationPage(storage);
    if (commits.size === 0) return purged;
    const outbox = requireEvaluationCommitOutbox(env);
    for (const [key, ref] of commits) {
      const proof = await outbox.privacyDeleteAll(ref.commitIdentity);
      if (proof !== "evaluation-commit-outbox-purged-v1") {
        throw new Error("App identity reset Evaluation commit purge returned an invalid proof");
      }
      await storage.delete(key);
      purged += 1;
    }
  }
}

/** Exercise bounded retirement on quiesced local state before any production drain is authorized. */
export async function drainLocalLegacyEvaluationPage(
  storage: DurableObjectStorage,
  env: Env,
  request: Request,
): Promise<Response> {
  if (env.SPLITCH_PLATFORM_TARGET !== "local") return new Response(null, { status: 404 });
  const { after } = (await request.json()) as Record<string, unknown>;
  if (
    after !== undefined &&
    (typeof after !== "string" || !after.startsWith(APP_EVALUATION_PREFIX))
  ) {
    throw new Error("Legacy Evaluation inventory cursor is invalid");
  }
  const commits = await legacyEvaluationPage(storage, after);
  const outbox = requireEvaluationCommitOutbox(env);
  let nextAfter: string | null = null;
  let removed = 0;
  for (const [key, ref] of commits) {
    nextAfter = key;
    if (await outbox.pruneExpired(ref.commitIdentity)) {
      await storage.delete(key);
      removed += 1;
    }
  }
  return Response.json({
    scanned: commits.size,
    removed,
    nextAfter: commits.size === LEGACY_EVALUATION_PAGE_SIZE ? nextAfter : null,
  });
}

function legacyEvaluationPage(storage: DurableObjectStorage, startAfter?: string) {
  return storage.list<AppEvaluationCommitRef>({
    prefix: APP_EVALUATION_PREFIX,
    startAfter,
    limit: LEGACY_EVALUATION_PAGE_SIZE,
  });
}

function requireEvaluationCommitOutbox(env: Env) {
  const outbox = evaluationCommitOutbox(env.EVALUATION_COMMIT_OUTBOX);
  if (!outbox) throw new Error("EVALUATION_COMMIT_OUTBOX binding is unavailable");
  return outbox;
}

async function purgeEntities(
  storage: DurableObjectStorage,
  env: Env,
  refs: Map<string, AppEntityRef>,
  cutoff: string,
): Promise<void> {
  for (const [key, ref] of refs) {
    const stub = entityStub(env.ENTITY_METRIC_PRIVACY, ref);
    const suppressResponse = await stub.fetch("https://entity-privacy.local/suppress", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deleteBeforeTs: cutoff }),
    });
    if (!suppressResponse.ok) {
      throw new Error(`App identity reset suppression returned ${suppressResponse.status}`);
    }
    const deleteResponse = await stub.fetch("https://entity-privacy.local/delete", {
      method: "POST",
    });
    if (!deleteResponse.ok) {
      throw new Error(`App identity reset deletion returned ${deleteResponse.status}`);
    }
    await storage.delete(key);
  }
}

function suppressed(): Response {
  return Response.json({ suppressed: true });
}
