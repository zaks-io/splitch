import { shardedExposureEnvelope } from "@splitch/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  deliverRawEventMessages as deliver,
  type RawEventTestMessage,
  rawEventPrivacyNamespace as privacyNamespace,
} from "./raw-event-queue-test-fixture";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function shardedExposureMessage(id: string): RawEventTestMessage {
  const eventId = id.padStart(64, "0");
  const timestamp = "2026-08-30T00:00:00.000Z";
  return {
    id,
    timestamp: new Date(timestamp),
    attempts: 1,
    body: shardedExposureEnvelope(
      {
        app_id: "app_1",
        environment_id: "env_1",
        id_type: "user",
        targeting_key_hash: "app-v1:target",
        entity_family_hash: "app-v1:family",
        type: "exposure",
        event_id: eventId,
        dedup_key: `sha256:${eventId}`,
        server_received_at: timestamp,
        exposure_at: timestamp,
      },
      timestamp,
    ),
    ack: vi.fn(),
    retry: vi.fn(),
  } satisfies Message<Record<string, unknown>>;
}

describe("sharded Exposure queue permit release", () => {
  it("clears App batch permits after every lost /admit-exposure-batch response", async () => {
    const append = vi.fn();
    vi.stubGlobal("fetch", append);
    const privacy = privacyNamespace("/admit-exposure-batch", 8);
    const queued = shardedExposureMessage("1");
    const overrides = {
      SPLITCH_PLATFORM_TARGET: "production" as const,
      ENTITY_METRIC_PRIVACY: privacy.namespace,
    };

    for (let attempt = 1; attempt <= 8; attempt += 1) {
      queued.attempts = attempt;
      await deliver("splitch-raw-events-00", [queued], overrides);
    }

    expect(queued.retry).toHaveBeenCalledTimes(8);
    expect(append).not.toHaveBeenCalled();
    const reset = await privacy.fetch("app_1:app-identity-inventory", "/reset-app", {
      appId: "app_1",
      resetId: "reset_lost_sharded_batch_admission",
      currentVersion: "app-v1",
    });
    expect(reset.status).toBe(200);
  });

  it("releases the App batch permit when /complete-row loses its response after Entity release", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ successful_rows: 1, quarantined_rows: 0 })),
    );
    const privacy = privacyNamespace("/complete-row", 8);
    const queued = shardedExposureMessage("2");
    const overrides = {
      SPLITCH_PLATFORM_TARGET: "production" as const,
      ENTITY_METRIC_PRIVACY: privacy.namespace,
    };

    for (let attempt = 1; attempt <= 8; attempt += 1) {
      queued.attempts = attempt;
      await deliver("splitch-raw-events-00", [queued], overrides);
    }

    expect(queued.retry).toHaveBeenCalledTimes(8);
    expect(queued.ack).not.toHaveBeenCalled();
    const reset = await privacy.fetch("app_1:app-identity-inventory", "/reset-app", {
      appId: "app_1",
      resetId: "reset_lost_entity_complete_response",
      currentVersion: "app-v1",
    });
    expect(reset.status).toBe(200);
  });
});
