import type { RawEventDatasource } from "./raw-event-queue-envelope";
import type { Env } from "./types";

export interface RawEventFailureSource {
  readonly message: Message<Record<string, unknown>>;
  readonly deliveryId: string;
}

interface RawEventFailureEnvelope extends Record<string, unknown> {
  readonly kind: "raw-event-delivery-failure-v1";
  readonly classification: "indeterminate" | "poison";
  readonly reason: string;
  readonly sourceMessageId: string;
  readonly sourceAttempts: number;
  readonly original: Record<string, unknown>;
}

interface RawFailureEntry<T> {
  readonly item: T;
  readonly envelope: RawEventFailureEnvelope;
  readonly bytes: number;
}

const MAX_MESSAGES = 100;
const MAX_BATCH_BYTES = 240_000;
const MAX_MESSAGE_BYTES = 120_000;

export function rawFailureChunks<T extends RawEventFailureSource>(
  items: readonly T[],
  outcome: { readonly classification: "indeterminate" | "poison"; readonly reason: string },
): RawFailureEntry<T>[][] {
  const chunks: RawFailureEntry<T>[][] = [];
  let current: RawFailureEntry<T>[] = [];
  let bytes = 0;
  for (const item of items) {
    const envelope: RawEventFailureEnvelope = {
      kind: "raw-event-delivery-failure-v1",
      classification: outcome.classification,
      reason: outcome.reason,
      sourceMessageId: item.message.id,
      sourceAttempts: item.message.attempts,
      original: item.message.body,
    };
    const entry = { item, envelope, bytes: byteLength(JSON.stringify(envelope)) };
    if (entry.bytes > MAX_MESSAGE_BYTES) {
      throw new Error(`Raw event failure envelope exceeds ${String(MAX_MESSAGE_BYTES)} bytes`);
    }
    if (
      current.length > 0 &&
      (current.length >= MAX_MESSAGES || bytes + entry.bytes > MAX_BATCH_BYTES)
    ) {
      chunks.push(current);
      current = [];
      bytes = 0;
    }
    current.push(entry);
    bytes += entry.bytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

export function requiredRawEventDeadLetterQueue(
  env: Env,
  datasource: RawEventDatasource,
  exposureShard?: number,
): Queue<Record<string, unknown>> {
  const queue =
    exposureShard !== undefined
      ? env[`RAW_EVENTS_DLQ_${exposureShard}`]
      : datasource === "raw_events"
        ? env.RAW_EVENTS_DLQ
        : env.RAW_EVALUATIONS_DLQ;
  if (!queue) throw new Error(`${datasource} dead-letter queue binding is unavailable`);
  return queue;
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}
