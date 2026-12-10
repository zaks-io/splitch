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
import { extractNumericFields } from "./metric-event-admission";

const MIXED_FIELDS = [
  { name: "converted", type: "boolean", required: true },
  { name: "tier", type: "string", required: true, allowedValues: ["pro", "free"] },
  { name: "items", type: "number", required: true, numberKind: "count", minimum: 0, maximum: 1000 },
  {
    name: "delta",
    type: "number",
    required: true,
    numberKind: "delta",
    minimum: -100,
    maximum: 100,
  },
  {
    name: "revenue_usd",
    type: "number",
    required: false,
    numberKind: "amount",
    minimum: 0,
    maximum: 10000,
  },
  {
    name: "optional_latency_ms",
    type: "number",
    required: false,
    numberKind: "duration",
    minimum: 0,
    maximum: 60000,
  },
  {
    name: "metadata",
    type: "json",
    required: true,
    jsonSchema: {
      type: "object",
      properties: {
        nested_amount: { type: "number", numberKind: "amount", minimum: 0, maximum: 1000 },
        flag: { type: "boolean" },
      },
      required: ["nested_amount", "flag"],
      additionalProperties: false,
    },
  },
  {
    name: "json_number",
    type: "json",
    required: false,
    jsonSchema: { type: "number", numberKind: "measurement", minimum: 0, maximum: 1000 },
  },
] as const;

describe("Metric Event numeric_fields extraction", () => {
  it("populates numeric_fields on the Tinybird row for schema-validated number fields only", async () => {
    const fixture = await makeMetricEventFixture();
    fixture.config.set(
      eventDefinitionConfigKey(METRIC_APP_ID, METRIC_EVENT_NAME),
      hotConfig("edv_1", 1, { fields: MIXED_FIELDS }),
    );

    const response = await sendMetricEvent(
      fixture,
      metricEventBody({
        fields: {
          converted: true,
          tier: "pro",
          items: 0,
          delta: -4.5,
          revenue_usd: 19.95,
          metadata: { nested_amount: 99, flag: false },
          json_number: 42,
        },
      }),
    );

    expect(response.status).toBe(202);
    expect(fixture.claims.size).toBe(1);
    const claim = [...fixture.claims.values()][0];
    expect(claim?.row?.numeric_fields).toEqual({
      items: 0,
      delta: -4.5,
      revenue_usd: 19.95,
    });
    expect(JSON.parse(String(claim?.row?.fields))).toEqual({
      converted: true,
      tier: "pro",
      items: 0,
      delta: -4.5,
      revenue_usd: 19.95,
      metadata: { nested_amount: 99, flag: false },
      json_number: 42,
    });
  });

  it("writes an empty numeric_fields map when no numeric fields exist on the event", async () => {
    const fixture = await makeMetricEventFixture();

    const response = await sendMetricEvent(fixture, metricEventBody());

    expect(response.status).toBe(202);
    const claim = [...fixture.claims.values()][0];
    expect(claim?.row?.numeric_fields).toEqual({});
    expect(claim?.row?.fields).toBe('{"converted":true}');
  });

  it("ignores non-own properties, non-finite values, and normalizes negative zero", () => {
    const fields = Object.assign(Object.create({ inherited: 7 }), {
      zero: -0,
      nan: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
    }) as Record<string, unknown>;

    expect(
      extractNumericFields(fields, [
        { name: "inherited", type: "number", required: false, numberKind: "count" },
        { name: "zero", type: "number", required: false, numberKind: "delta" },
        { name: "nan", type: "number", required: false, numberKind: "measurement" },
        { name: "inf", type: "number", required: false, numberKind: "measurement" },
      ]),
    ).toEqual({ zero: 0 });
  });
});
