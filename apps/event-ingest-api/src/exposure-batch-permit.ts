import { APP_ENTITY_PREFIX, admitVersion } from "./app-identity-event-inventory";
import { parseEntityIdentityDelivery } from "./app-identity-row-input";
import {
  deliveryPermitId,
  recordDeliveryPermit,
  releaseDeliveryPermit,
} from "./raw-event-delivery-permit";

const MEMBER_PREFIX = "privacy:exposure-batch-member:";
const BATCH_PREFIX = "privacy:exposure-batch:";

export async function admitExposureBatchAtAuthority(
  storage: DurableObjectStorage,
  request: Request,
): Promise<Response> {
  const body = (await request.json()) as { appId: string; items: Record<string, unknown>[] };
  const items = body.items.map((input) => {
    const { datasource, ref, deliveryId } = parseEntityIdentityDelivery(input);
    if (datasource !== "raw_events" || ref.appId !== body.appId || !deliveryId) {
      throw new Error("Exposure batch scope is invalid");
    }
    return { ref, deliveryId };
  });
  const batchId = `exposure-batch:${crypto.randomUUID()}`;
  const admitted = await storage.transaction(async (txn) => {
    const admittedIds: string[] = [];
    const allowedVersions = await admittedExposureVersions(
      txn,
      new Set(items.map(({ ref }) => ref.identityVersion)),
    );
    let newMembers = 0;
    for (const { deliveryId, ref } of items) {
      if (!allowedVersions.has(ref.identityVersion)) continue;
      admittedIds.push(deliveryId);
      await txn.put(`${APP_ENTITY_PREFIX}${ref.idType}:${ref.entityFamilyHash}`, ref);
      newMembers += await registerBatchMember(txn, batchId, deliveryId);
    }
    if (newMembers > 0) {
      await txn.put(BATCH_PREFIX + batchId, newMembers);
      await recordDeliveryPermit(txn, batchId);
    }
    return admittedIds;
  });
  return Response.json({ admitted });
}

async function admittedExposureVersions(
  txn: DurableObjectTransaction,
  versions: ReadonlySet<string>,
) {
  const allowed = new Set<string>();
  for (const version of versions) {
    if (await admitVersion(txn, version)) allowed.add(version);
  }
  return allowed;
}

async function registerBatchMember(
  txn: DurableObjectTransaction,
  batchId: string,
  deliveryId: string,
): Promise<number> {
  const key = MEMBER_PREFIX + deliveryId;
  if ((await txn.get<string>(key)) !== undefined) return 0;
  await txn.put(key, batchId);
  return 1;
}

export async function completeExposureBatchAtAuthority(
  storage: DurableObjectStorage,
  request: Request,
): Promise<Response> {
  const body = (await request.json()) as { deliveryIds: unknown[] };
  const ids = body.deliveryIds.map((deliveryId) => {
    const id = deliveryPermitId({ deliveryId });
    if (!id) throw new Error("Exposure batch delivery ID is unavailable");
    return id;
  });
  await storage.transaction(async (txn) => {
    const completedByBatch = await removeMemberships(txn, ids);
    for (const [batchId, completed] of completedByBatch) {
      await settleBatchMembership(txn, batchId, completed);
    }
  });
  return Response.json({ completed: true });
}

async function removeMemberships(txn: DurableObjectTransaction, ids: readonly string[]) {
  // A redelivery can have a different batch composition. Resolve each stable
  // Queue message ID back to the permit that originally admitted it.
  const completedByBatch = new Map<string, number>();
  for (const id of new Set(ids)) {
    const key = MEMBER_PREFIX + id;
    const batchId = await txn.get<string>(key);
    if (batchId === undefined) continue;
    await txn.delete(key);
    completedByBatch.set(batchId, (completedByBatch.get(batchId) ?? 0) + 1);
  }
  return completedByBatch;
}

async function settleBatchMembership(
  txn: DurableObjectTransaction,
  batchId: string,
  count: number,
) {
  const key = BATCH_PREFIX + batchId;
  const before = await txn.get<number>(key);
  if (before === undefined || before < count) {
    throw new Error("Exposure batch permit membership is inconsistent");
  }
  if (before === count) {
    await txn.delete(key);
    await releaseDeliveryPermit(txn, batchId);
  } else {
    await txn.put(key, before - count);
  }
}
