export const EXPOSURE_QUEUE_SHARD_COUNT = 16;
export const RAW_EVENT_QUEUE_MAX_MESSAGE_BYTES = 64_000;

export function exposureFingerprint(value: string): Promise<string> {
  return crypto.subtle
    .digest("SHA-256", new TextEncoder().encode(value))
    .then((digest) =>
      Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(""),
    );
}

export function evaluationExposureId(scope: {
  appId: string;
  environmentId: string;
  identityVersion: string;
  requestIdentity: string;
  flagKey: string;
}): Promise<string> {
  return exposureFingerprint(
    JSON.stringify([
      scope.appId,
      scope.environmentId,
      scope.identityVersion,
      scope.requestIdentity,
      scope.flagKey,
    ]),
  );
}

export function exposureQueueShard(eventId: string): number {
  if (!/^[a-f0-9]{64}$/u.test(eventId)) throw new Error("Exposure event ID is invalid");
  return Number.parseInt(eventId.charAt(0), 16);
}

export function exposureQueueBinding(shard: number): `RAW_EVENTS_QUEUE_${number}` {
  return `RAW_EVENTS_QUEUE_${shard}`;
}

export function exposureQueueName(
  target: "local" | "shared-preview" | "production",
  shard: number,
) {
  const suffix = target === "production" ? "" : `-${target}`;
  return `splitch-raw-events${suffix}-${shard.toString().padStart(2, "0")}`;
}

export function isShardedExposureQueue(name: string): boolean {
  return /^splitch-raw-events(?:-local|-shared-preview)?-(?:0[0-9]|1[0-5])$/u.test(name);
}

export interface ShardedExposureEnvelope extends Record<string, unknown> {
  readonly kind: "raw-event-delivery-v1";
  readonly datasource: "raw_events";
  readonly row: Record<string, unknown>;
  readonly privacyCutoffAt: string;
}

export function shardedExposureEnvelope(
  row: Record<string, unknown>,
  privacyCutoffAt: string,
): ShardedExposureEnvelope {
  const envelope = {
    kind: "raw-event-delivery-v1",
    datasource: "raw_events",
    row,
    privacyCutoffAt,
  } as const;
  if (!Number.isFinite(Date.parse(privacyCutoffAt))) {
    throw new Error("Exposure source timestamp is invalid");
  }
  if (
    new TextEncoder().encode(JSON.stringify(envelope)).byteLength >
    RAW_EVENT_QUEUE_MAX_MESSAGE_BYTES
  ) {
    throw new Error("Exposure queue envelope exceeds its size limit");
  }
  return envelope;
}
