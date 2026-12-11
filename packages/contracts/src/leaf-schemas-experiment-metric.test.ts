import { describe, expect, it } from "vitest";
import { MetricSchema } from "./leaf-schemas-experiment";

const baseMetric = {
  id: "metric_1",
  appId: "app_1",
  key: "checkout-conversion",
  name: "Checkout Conversion",
  eventDefinitionId: "checkout_completed",
  createdAt: "2024-01-01T00:00:00Z",
};

describe("MetricSchema — count / revenue require eventFieldName", () => {
  it("parses count with eventFieldName", () => {
    const m = MetricSchema.parse({ ...baseMetric, kind: "count", eventFieldName: "items" });
    expect(m.eventFieldName).toBe("items");
  });

  it("parses revenue with eventFieldName", () => {
    const m = MetricSchema.parse({ ...baseMetric, kind: "revenue", eventFieldName: "amount" });
    expect(m.kind).toBe("revenue");
  });

  it("rejects count without eventFieldName", () => {
    expect(MetricSchema.safeParse({ ...baseMetric, kind: "count" }).success).toBe(false);
  });

  it("rejects revenue with a null eventFieldName", () => {
    expect(
      MetricSchema.safeParse({ ...baseMetric, kind: "revenue", eventFieldName: null }).success,
    ).toBe(false);
  });

  it("rejects an eventFieldName on a Binomial Metric", () => {
    expect(
      MetricSchema.safeParse({ ...baseMetric, kind: "binomial", eventFieldName: "amount" }).success,
    ).toBe(false);
  });
});

describe("MetricSchema — ratio requires two operand Metrics", () => {
  it("parses ratio with distinct numerator and denominator MetricRefs", () => {
    const m = MetricSchema.parse({
      ...baseMetric,
      kind: "ratio",
      eventDefinitionId: null,
      numerator: { metricId: "metric_num" },
      denominator: { metricId: "metric_denom" },
    });
    expect(m.denominator?.metricId).toBe("metric_denom");
  });

  it("parses an explicitly incomplete legacy ratio so callers can repair it", () => {
    const m = MetricSchema.parse({
      ...baseMetric,
      kind: "ratio",
      configurationStatus: "needs_configuration",
      denominator: { metricId: "metric_denom" },
    });

    expect(m).toMatchObject({
      eventDefinitionId: "checkout_completed",
      configurationStatus: "needs_configuration",
      denominator: { metricId: "metric_denom" },
    });
  });

  it("parses a legacy ratio that also carries an event field", () => {
    // Ratio writes before operands existed accepted eventFieldName, so rejecting
    // it here would turn a list read into a 500 the caller cannot repair.
    const m = MetricSchema.parse({
      ...baseMetric,
      kind: "ratio",
      configurationStatus: "needs_configuration",
      eventFieldName: "amount",
      denominator: { metricId: "metric_denom" },
    });

    expect(m.eventFieldName).toBe("amount");
  });

  it("rejects a complete ratio that carries an event field", () => {
    expect(
      MetricSchema.safeParse({
        ...baseMetric,
        kind: "ratio",
        eventDefinitionId: null,
        eventFieldName: "amount",
        numerator: { metricId: "metric_num" },
        denominator: { metricId: "metric_denom" },
      }).success,
    ).toBe(false);
  });

  it("rejects ratio without its operands", () => {
    expect(MetricSchema.safeParse({ ...baseMetric, kind: "ratio" }).success).toBe(false);
  });

  it("rejects an incomplete legacy ratio without its explicit status", () => {
    expect(
      MetricSchema.safeParse({
        ...baseMetric,
        kind: "ratio",
        denominator: { metricId: "metric_denom" },
      }).success,
    ).toBe(false);
  });

  it("rejects ratio with a null denominator", () => {
    expect(
      MetricSchema.safeParse({
        ...baseMetric,
        kind: "ratio",
        eventDefinitionId: null,
        numerator: { metricId: "metric_num" },
        denominator: null,
      }).success,
    ).toBe(false);
  });

  it("rejects a denominator that is not a MetricRef", () => {
    expect(
      MetricSchema.safeParse({
        ...baseMetric,
        kind: "ratio",
        eventDefinitionId: null,
        numerator: { metricId: "metric_num" },
        denominator: "metric_denom",
      }).success,
    ).toBe(false);
  });

  it("rejects a direct Event Definition or identical operands", () => {
    const ratio = {
      ...baseMetric,
      kind: "ratio",
      numerator: { metricId: "metric_operand" },
      denominator: { metricId: "metric_operand" },
    };
    expect(MetricSchema.safeParse(ratio).success).toBe(false);
    expect(MetricSchema.safeParse({ ...ratio, eventDefinitionId: null }).success).toBe(false);
  });

  it("rejects Ratio operands on a non-Ratio Metric", () => {
    expect(
      MetricSchema.safeParse({
        ...baseMetric,
        kind: "binomial",
        numerator: { metricId: "metric_num" },
        denominator: { metricId: "metric_denom" },
      }).success,
    ).toBe(false);
  });
});

describe("MetricSchema — retention requires a horizon", () => {
  it("parses with both horizon bounds", () => {
    const metric = MetricSchema.parse({
      ...baseMetric,
      kind: "retention",
      horizonStartMs: 0,
      horizonEndMs: 86_400_000,
    });
    expect(metric.horizonEndMs).toBe(86_400_000);
  });

  it("rejects a missing horizon", () => {
    expect(MetricSchema.safeParse({ ...baseMetric, kind: "retention" }).success).toBe(false);
  });

  it("rejects a horizon on a Binomial Metric", () => {
    expect(
      MetricSchema.safeParse({
        ...baseMetric,
        kind: "binomial",
        horizonStartMs: 0,
        horizonEndMs: 86_400_000,
      }).success,
    ).toBe(false);
  });
});
