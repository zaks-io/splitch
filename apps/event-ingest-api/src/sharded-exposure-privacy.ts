import { completeEntityDeliveryPermit } from "./entity-delivery-permit-client";
import {
  appIdentityPrivacyInventoryStub,
  entityStub,
  identityVersionForRow,
  rowIdentity,
} from "./entity-metric-privacy";
import type { RawEventDelivery } from "./raw-event-queue-envelope";
import type { Env } from "./types";

export async function admitExposureBatch(
  env: Env,
  appId: string,
  items: readonly RawEventDelivery[],
): Promise<ReadonlySet<string>> {
  const response = await appIdentityPrivacyInventoryStub(env.ENTITY_METRIC_PRIVACY, appId).fetch(
    "https://entity-privacy.local/admit-exposure-batch",
    post({
      appId,
      items: items.map(({ datasource, row, deliveryId }) => ({
        ...rowIdentity(row),
        identityVersion: identityVersionForRow(row),
        datasource,
        row,
        deliveryId,
      })),
    }),
  );
  if (!response.ok) throw new Error(`Exposure batch admission returned HTTP ${response.status}`);
  const { admitted } = (await response.json()) as { admitted: unknown };
  if (!Array.isArray(admitted) || admitted.some((id) => typeof id !== "string")) {
    throw new Error("Exposure batch admission returned an invalid result");
  }
  return new Set(admitted);
}

export async function completeExposureBatch(
  env: Env,
  appId: string,
  items: readonly RawEventDelivery[],
): Promise<void> {
  const response = await appIdentityPrivacyInventoryStub(env.ENTITY_METRIC_PRIVACY, appId).fetch(
    "https://entity-privacy.local/complete-exposure-batch",
    post({ deliveryIds: items.map(({ deliveryId }) => deliveryId) }),
  );
  if (!response.ok) throw new Error(`Exposure batch completion returned HTTP ${response.status}`);
}

export async function admitShardedExposureEntity(
  env: Env,
  item: RawEventDelivery,
): Promise<boolean> {
  if (!item.exposure) throw new Error("Sharded Exposure metadata is unavailable");
  const { row, datasource, deliveryId } = item;
  const response = await entityStub(env.ENTITY_METRIC_PRIVACY, rowIdentity(row)).fetch(
    "https://entity-privacy.local/admit-row",
    post({ row, datasource, deliveryId, privacyCutoffAt: item.exposure.privacyCutoffAt }),
  );
  if (!response.ok) throw new Error(`Exposure Entity admission returned HTTP ${response.status}`);
  const { suppressed } = (await response.json()) as { suppressed: unknown };
  if (typeof suppressed !== "boolean") throw new Error("Exposure Entity admission is invalid");
  return suppressed;
}

export function completeShardedExposureEntity(env: Env, item: RawEventDelivery): Promise<void> {
  return completeEntityDeliveryPermit(
    env.ENTITY_METRIC_PRIVACY,
    rowIdentity(item.row),
    item.deliveryId,
  );
}

function post(body: object): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

export function groupExposuresByApp(
  items: readonly RawEventDelivery[],
): Map<string, RawEventDelivery[]> {
  const grouped = new Map<string, RawEventDelivery[]>();
  for (const item of items) {
    const { appId } = rowIdentity(item.row);
    const group = grouped.get(appId) ?? [];
    group.push(item);
    grouped.set(appId, group);
  }
  return grouped;
}
