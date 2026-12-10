import { describe, expect, it, vi } from "vitest";
import { createTinybirdDeleteTransport } from "./tinybird-delete";

const API_URL = "https://api.us-west-2.aws.tinybird.co";

describe("Tinybird Entity physical deletion conditions", () => {
  it("uses receipt-time cutoffs with legacy epoch fallback on deduped_exposures", async () => {
    const hashA = `v1:${"a".repeat(64)}`;
    const fetchFn = vi.fn<typeof fetch>(async () => Response.json({ status: "done" }));
    const transport = createTinybirdDeleteTransport(
      { TINYBIRD_API_URL: API_URL, TINYBIRD_DELETE_TOKEN: "delete-token" },
      { fetchFn },
    );

    await transport.deleteEntity?.({
      appId: "app_1",
      idType: "user",
      targetingKeyHashes: [hashA],
      entityFamilyHash: hashA,
      deleteBeforeTs: "2026-08-28T12:02:00.000Z",
    });

    const byStore = new Map(
      fetchFn.mock.calls.map(([input, init]) => {
        const store = new URL(String(input)).pathname.split("/")[3] ?? "";
        const condition = new URLSearchParams(String(init?.body)).get("delete_condition") ?? "";
        return [store, condition];
      }),
    );

    const cutoff = "parseDateTime64BestEffort('2026-08-28T12:02:00.000Z')";
    const base = `app_id = 'app_1' AND id_type = 'user' AND entity_family_hash = '${hashA}'`;
    expect(byStore.get("raw_events")).toBe(`${base} AND server_received_at <= ${cutoff}`);
    expect(byStore.get("metric_events")).toBe(`${base} AND server_received_at <= ${cutoff}`);
    expect(byStore.get("deduped_metric_events_state")).toBe(
      `${base} AND server_received_at <= ${cutoff}`,
    );
    expect(byStore.get("deduped_exposures")).toBe(
      `${base} AND if(first_server_received_at > toDateTime64('1970-01-01 00:00:00', 3, 'UTC'), first_server_received_at <= ${cutoff}, first_exposure_ts <= ${cutoff} OR first_ingest_ts <= ${cutoff})`,
    );
  });
});
