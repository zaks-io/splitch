import type { ClosedJson } from "@splitch/contracts";
import { describe, expect, it } from "vitest";
import { METRIC_EVENT_NAME } from "./metric-event.test-fixture";
import {
  expectNoDefinitionIds,
  ingestPrototypeMetricEvent,
  mismatchIssues,
  ownJson,
  PROTOTYPE_NAMES,
} from "./metric-event-prototype-helpers";

function rootRequired(name: string) {
  return { fields: [{ name, type: "boolean" as const, required: true }], dimensions: [] };
}

function nestedJsonSchema(name: string): ClosedJson {
  return {
    type: "object",
    properties: ownJson(name, { type: "boolean" }) as Record<string, ClosedJson>,
    required: [name],
    additionalProperties: false,
  };
}

function nestedRequired(name: string) {
  return {
    fields: [
      {
        name: "profile",
        type: "json" as const,
        required: true,
        jsonSchema: nestedJsonSchema(name),
      },
    ],
    dimensions: [],
  };
}

const CLOSED_EMPTY_OBJECT = {
  fields: [
    {
      name: "profile",
      type: "json" as const,
      required: true,
      jsonSchema: {
        type: "object" as const,
        properties: {},
        additionalProperties: false as const,
      },
    },
  ],
  dimensions: [],
};

describe("metric event own-property HTTP validation", () => {
  it.each(PROTOTYPE_NAMES)(
    "HTTP trusted: absent root %s is missing, not expected boolean",
    async (name) => {
      const { response, parsed } = await ingestPrototypeMetricEvent(rootRequired(name), {
        fields: {},
        dimensions: {},
      });
      expect(response.status).not.toBe(202);
      expect(mismatchIssues(parsed)).toContainEqual({
        path: ["fields", name],
        message: "required value is missing",
      });
      expect(JSON.stringify(parsed)).not.toContain("expected boolean");
    },
  );

  it.each(PROTOTYPE_NAMES)("HTTP trusted: absent nested %s is missing", async (name) => {
    const { response, parsed } = await ingestPrototypeMetricEvent(nestedRequired(name), {
      fields: { profile: {} },
      dimensions: {},
    });
    expect(response.status).not.toBe(202);
    if (name === "__proto__") {
      expect(parsed).toEqual({
        code: "INTERNAL_SERVER_ERROR",
        message: "Event Definition config is invalid",
        details: {},
      });
      return;
    }
    expect(mismatchIssues(parsed)).toContainEqual({
      path: ["fields", "profile", name],
      message: "required JSON key is missing",
    });
    expect(JSON.stringify(parsed)).not.toContain("expected boolean");
  });

  it.each(PROTOTYPE_NAMES)(
    "HTTP trusted: own nested %s is not admitted against properties: {}",
    async (name) => {
      const { response, parsed } = await ingestPrototypeMetricEvent(CLOSED_EMPTY_OBJECT, {
        fields: { profile: ownJson(name, true) },
        dimensions: {},
      });
      expect(response.status).not.toBe(202);
      if (name === "__proto__") {
        expect(parsed.code).toBe("VALIDATION_ERROR");
        return;
      }
      expect(mismatchIssues(parsed)).toContainEqual({
        path: ["fields", "profile", name],
        message: "JSON key is not declared",
      });
    },
  );

  it.each(PROTOTYPE_NAMES)(
    "Client Key does not leak an absent configured %s name or type",
    async (name) => {
      const { response, parsed } = await ingestPrototypeMetricEvent(
        rootRequired(name),
        { fields: {}, dimensions: {} },
        "client_key",
      );
      expect(response.status).toBe(400);
      expect(parsed).toEqual({
        code: "EVENT_SCHEMA_MISMATCH",
        message: "Metric Event does not match the Event Definition Version",
        details: {
          eventName: METRIC_EVENT_NAME,
          issues: [{ path: ["fields"], message: "invalid value" }],
        },
      });
      expect(JSON.stringify(parsed)).not.toContain(name);
      expect(JSON.stringify(parsed)).not.toContain("expected ");
      expectNoDefinitionIds(parsed);
    },
  );

  it.each(PROTOTYPE_NAMES)(
    "Client Key rejects own nested %s against a closed schema without IDs",
    async (name) => {
      const { response, parsed } = await ingestPrototypeMetricEvent(
        CLOSED_EMPTY_OBJECT,
        { fields: { profile: ownJson(name, true) }, dimensions: {} },
        "client_key",
      );
      expect(response.status).toBe(400);
      expect(response.status).not.toBe(202);
      if (name === "__proto__") {
        expect(parsed.code).toBe("VALIDATION_ERROR");
        expectNoDefinitionIds(parsed);
        return;
      }
      expect(parsed).toEqual({
        code: "EVENT_SCHEMA_MISMATCH",
        message: "Metric Event does not match the Event Definition Version",
        details: {
          eventName: METRIC_EVENT_NAME,
          issues: [{ path: ["fields", "profile", name], message: "JSON key is not declared" }],
        },
      });
      expectNoDefinitionIds(parsed);
    },
  );
});
