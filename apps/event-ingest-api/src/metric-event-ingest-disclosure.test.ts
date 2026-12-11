import { eventDefinitionConfigKey } from "@splitch/contracts";
import { describe, expect, it } from "vitest";
import {
  hotConfig,
  METRIC_APP_ID,
  METRIC_EVENT_NAME,
  makeMetricEventFixture,
  metricEventBody,
  sendMetricEvent,
} from "./metric-event.test-fixture";

describe("Metric Event ingest Client Key disclosure", () => {
  it("omits configured numeric bounds from a schema mismatch", async () => {
    const fixture = await makeMetricEventFixture();
    fixture.config.set(
      eventDefinitionConfigKey(METRIC_APP_ID, METRIC_EVENT_NAME),
      hotConfig("edv_1", 1, boundedAmountVersion()),
    );
    const response = await sendMetricEvent(
      fixture,
      metricEventBody({ fields: { amount: 5 }, dimensions: {} }),
    );
    const body = await response.json();
    const raw = JSON.stringify(body);

    expect(response.status).toBe(400);
    expect(body).toEqual({
      code: "EVENT_SCHEMA_MISMATCH",
      message: "Metric Event does not match the Event Definition Version",
      details: {
        eventName: METRIC_EVENT_NAME,
        issues: [{ path: ["fields", "amount"], message: "number is out of range" }],
      },
    });
    expect(raw).not.toContain("edv_1");
    expect(raw).not.toContain("at least");
    expect(raw).not.toContain("10");
    expect(raw).not.toContain("100");
  });

  it("omits configured allowlist values from a schema mismatch", async () => {
    const fixture = await makeMetricEventFixture();
    const response = await sendMetricEvent(
      fixture,
      metricEventBody({ dimensions: { plan: "enterprise" } }),
    );
    const body = await response.json();
    const raw = JSON.stringify(body);

    expect(response.status).toBe(400);
    expect(body).toEqual({
      code: "EVENT_SCHEMA_MISMATCH",
      message: "Metric Event does not match the Event Definition Version",
      details: {
        eventName: METRIC_EVENT_NAME,
        issues: [{ path: ["dimensions", "plan"], message: "value is not allowed" }],
      },
    });
    expect(raw).not.toContain("edv_1");
    expect(raw).not.toContain("pro");
    expect(raw).not.toContain("free");
  });
});

describe("Metric Event ingest API Key disclosure", () => {
  it("keeps Event Definition diagnostics on the API Key path", async () => {
    const fixture = await makeMetricEventFixture({}, "api_key");
    fixture.config.set(
      eventDefinitionConfigKey(METRIC_APP_ID, METRIC_EVENT_NAME),
      hotConfig("edv_1", 1, boundedAmountVersion()),
    );

    const entity = await sendMetricEvent(fixture, metricEventBody({ idType: "workspace" }));
    expect(await entity.json()).toMatchObject({
      code: "ENTITY_TYPE_MISMATCH",
      details: {
        expectedIdType: "user",
        receivedIdType: "workspace",
        eventDefinitionId: "ed_signed_up",
      },
    });

    const bounds = await sendMetricEvent(
      fixture,
      metricEventBody({ fields: { amount: 5 }, dimensions: {} }),
    );
    expect(await bounds.json()).toMatchObject({
      code: "EVENT_SCHEMA_MISMATCH",
      details: {
        eventName: METRIC_EVENT_NAME,
        eventDefinitionVersionId: "edv_1",
        issues: [{ path: ["fields", "amount"], message: "number must be at least 10" }],
      },
    });

    const accepted = await sendMetricEvent(
      fixture,
      metricEventBody({
        eventId: "123e4567-e89b-42d3-a456-426614174099",
        fields: { amount: 20 },
        dimensions: {},
      }),
    );
    expect(await accepted.json()).toEqual({
      accepted: true,
      duplicate: false,
      eventId: "123e4567-e89b-42d3-a456-426614174099",
      eventDefinitionId: "ed_signed_up",
      eventDefinitionVersionId: "edv_1",
    });

    fixture.config.set(
      eventDefinitionConfigKey(METRIC_APP_ID, METRIC_EVENT_NAME),
      hotConfig("edv_1", 1, {}, { state: "draft", currentPublishedVersionId: null }),
    );
    const unpublished = await sendMetricEvent(
      fixture,
      metricEventBody({ eventId: "123e4567-e89b-42d3-a456-426614174098" }),
    );
    expect(await unpublished.json()).toMatchObject({
      code: "EVENT_DEFINITION_UNPUBLISHED",
      details: { eventDefinitionId: "ed_signed_up", eventName: METRIC_EVENT_NAME },
    });
  });
});

function boundedAmountVersion() {
  return {
    fields: [
      {
        name: "amount",
        type: "number",
        required: true,
        numberKind: "amount",
        minimum: 10,
        maximum: 100,
      },
    ],
    dimensions: [],
  };
}
