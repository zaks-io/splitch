import { activationConfigKey, assignmentWriterName } from "@splitch/contracts";
import { describe, expect, it } from "vitest";
import {
  METRIC_APP_ID,
  METRIC_ENVIRONMENT_ID,
  makeMetricEventFixture,
  metricEventBody,
  sendActivation,
} from "./metric-event.test-fixture";
import { activationConfig, errorMessage } from "./metric-event-activation.test-fixture";
import { seedMetricEventAssignment } from "./metric-event-assignment.test-fixture";
import type { Env } from "./types";

const trustedFixture = () => makeMetricEventFixture({}, "api_key");

describe("Activation reads of the Assignment Store instance", () => {
  it("resolves from the Assignment Store instance when the KV mirror is still empty", async () => {
    const fixture = await trustedFixture();
    fixture.config.set(
      activationConfigKey(METRIC_APP_ID, METRIC_ENVIRONMENT_ID),
      activationConfig(),
    );
    await seedMetricEventAssignment(fixture, {
      experimentId: "exp_signup",
      runId: "run_signup",
      variant: "treatment",
      kvMirrorLags: true,
    });
    expect(fixture.assignments.size).toBe(0);

    const response = await sendActivation(fixture, metricEventBody());

    expect(response.status).toBe(202);
    expect([...fixture.claims.values()][0]?.activationRows).toEqual([
      expect.objectContaining({ run_id: "run_signup", variant: "treatment", is_holdover: 0 }),
    ]);
  });

  it("resolves from the instance when the KV mirror holds a stale blob for another Experiment", async () => {
    const fixture = await trustedFixture();
    fixture.config.set(
      activationConfigKey(METRIC_APP_ID, METRIC_ENVIRONMENT_ID),
      activationConfig(),
    );
    await seedMetricEventAssignment(fixture, {
      experimentId: "exp_onboarding",
      runId: "run_onboarding",
      variant: "control",
    });
    await seedMetricEventAssignment(fixture, {
      experimentId: "exp_signup",
      runId: "run_signup",
      variant: "treatment",
      kvMirrorLags: true,
    });
    expect(fixture.assignments.size).toBe(1);

    const response = await sendActivation(fixture, metricEventBody());

    expect(response.status).toBe(202);
    expect([...fixture.claims.values()][0]?.activationRows).toEqual([
      expect.objectContaining({ run_id: "run_signup", variant: "treatment" }),
    ]);
  });

  it.each([true, false])(
    "attributes both bound Runs only when the second winner is confirmed (%s)",
    async (confirmed) => {
      const fixture = await trustedFixture();
      const experiments = ["exp_a", "exp_b"];
      fixture.config.set(
        activationConfigKey(METRIC_APP_ID, METRIC_ENVIRONMENT_ID),
        activationConfig(
          experiments.map((experimentId) => ({
            eventDefinitionId: "ed_signed_up",
            experimentId,
            runId: `${experimentId}-run`,
            idType: "user",
          })),
        ),
      );
      const targetingKeyHash = await seedMetricEventAssignment(fixture, {
        experimentId: "exp_a",
        runId: "exp_a-run",
        variant: "control",
      });
      if (confirmed) {
        fixture.writerAssignments.set(
          assignmentWriterName({ appId: METRIC_APP_ID, idType: "user", targetingKeyHash }),
          JSON.stringify({
            exp_a: { runId: "exp_a-run", variant: "control" },
            exp_b: { runId: "exp_b-run", variant: "treatment" },
          }),
        );
      }
      const response = await sendActivation(fixture, metricEventBody());
      expect(response.status).toBe(202);
      const rows = [...fixture.claims.values()][0]?.activationRows;
      expect(rows?.map((row) => row.run_id).sort()).toEqual(
        confirmed ? ["exp_a-run", "exp_b-run"] : ["exp_a-run"],
      );
    },
  );

  it("reads confirmed winners without accessing the KV mirror on current writers", async () => {
    const fixture = await trustedFixture();
    fixture.config.set(
      activationConfigKey(METRIC_APP_ID, METRIC_ENVIRONMENT_ID),
      activationConfig(),
    );
    await seedMetricEventAssignment(fixture, {
      experimentId: "exp_signup",
      runId: "run_signup",
      variant: "treatment",
    });

    fixture.env.ASSIGNMENTS_KV = undefined;
    const response = await sendActivation(fixture, metricEventBody());

    expect(response.status).toBe(202);
    expect(fixture.writerRequests.length).toBeGreaterThan(0);
    expect(fixture.writerRequests.every(({ path }) => path === "/activation-winners")).toBe(true);
  });
});

describe("Activation fallback for retained Assignments", () => {
  it("checks retained writers when KV misses a historical Assignment", async () => {
    const fixture = await trustedFixture();
    fixture.config.set(
      activationConfigKey(METRIC_APP_ID, METRIC_ENVIRONMENT_ID),
      activationConfig(),
    );
    const targetingKeyHash = await seedMetricEventAssignment(fixture, {
      experimentId: "exp_signup",
      runId: "run_signup",
      variant: "treatment",
      identityEpoch: "oldest",
      kvMirrorLags: true,
    });

    const response = await sendActivation(fixture, metricEventBody());

    expect(response.status).toBe(202);
    expect([...fixture.claims.values()][0]?.activationRows).toEqual([
      expect.objectContaining({ targeting_key_hash: targetingKeyHash, run_id: "run_signup" }),
    ]);
    expect(fixture.writerRequests).toContainEqual({
      method: "POST",
      path: "/activation-winners",
      name: assignmentWriterName({ appId: METRIC_APP_ID, idType: "user", targetingKeyHash }),
    });
    expect(fixture.writerRequests.some(({ path }) => path === "/export")).toBe(false);
  });

  it.each([
    { key: "api_key", published: true, fenced: false, status: 202 },
    { key: "api_key", published: false, fenced: false, status: 503 },
    { key: "client_key", published: false, fenced: false, status: 409 },
    { key: "client_key", published: true, fenced: true, status: 409 },
  ] as const)(
    "checks legacy publication for $key (published $published, fenced $fenced)",
    async ({ key, published, fenced, status }) => {
      const fixture = await makeMetricEventFixture({}, key);
      fixture.config.set(
        activationConfigKey(METRIC_APP_ID, METRIC_ENVIRONMENT_ID),
        activationConfig(),
      );
      await seedMetricEventAssignment(fixture, {
        experimentId: "exp_signup",
        runId: "run_signup",
        variant: "treatment",
      });
      const writers = fixture.env.ASSIGNMENT_STORE_WRITER;
      if (!writers) throw new Error("Expected an Assignment writer fixture");
      fixture.env.ASSIGNMENT_STORE_WRITER = {
        ...writers,
        get: (id) => ({
          fetch: async (request) => {
            if (request.method === "POST") return new Response(null, { status: 404 });
            const result = await writers.get(id).fetch(request);
            if (!fenced) return result;
            const { assignments } = (await result.json()) as { assignments: unknown };
            return Response.json({ assignments, tombstoned: true });
          },
        }),
      };
      if (!published) fixture.assignments.clear();
      const response = await sendActivation(fixture, metricEventBody());
      expect(response.status).toBe(status);
      expect(fixture.claims.size).toBe(status === 202 ? 1 : 0);
      if (key === "client_key") {
        expect(response.headers.get("retry-after")).toBeNull();
        expect(await response.json()).toEqual({
          code: "ACTIVATION_NOT_AVAILABLE",
          message: "Activation is not available for this Metric Event",
          details: {},
        });
      }
      expect(fixture.writerRequests.length).toBeGreaterThan(0);
      expect(fixture.writerRequests.every(({ path }) => path === "/export")).toBe(true);
    },
  );

  it("excludes a stale retained Assignment when its writer exports a cutoff", async () => {
    const fixture = await trustedFixture();
    fixture.config.set(
      activationConfigKey(METRIC_APP_ID, METRIC_ENVIRONMENT_ID),
      activationConfig(),
    );
    const deletedHash = await seedMetricEventAssignment(fixture, {
      experimentId: "exp_signup",
      runId: "run_signup",
      variant: "control",
      identityEpoch: "oldest",
    });
    await seedMetricEventAssignment(fixture, {
      experimentId: "exp_signup",
      runId: "run_signup",
      variant: "treatment",
      kvMirrorLags: true,
    });
    const writerName = assignmentWriterName({
      appId: METRIC_APP_ID,
      idType: "user",
      targetingKeyHash: deletedHash,
    });
    const writers = fixture.env.ASSIGNMENT_STORE_WRITER;
    if (!writers) throw new Error("Expected an Assignment writer fixture");
    fixture.env.ASSIGNMENT_STORE_WRITER = {
      ...writers,
      get: (id) =>
        String(id) === writerName
          ? { fetch: async () => Response.json({ assignments: {}, tombstoned: true }) }
          : writers.get(id),
    };

    const response = await sendActivation(fixture, metricEventBody());
    expect(response.status).toBe(202);
    expect([...fixture.claims.values()][0]?.activationRows).toEqual([
      expect.objectContaining({ run_id: "run_signup", variant: "treatment" }),
    ]);
  });
});

/**
 * `/export` is another Worker's response body, not a local type. If that body
 * ever renames or re-wraps its assignments map, treating the missing field as
 * "no Assignments" would report every Entity permanently unexposed while both
 * stores are healthy — a plausible wrong answer where ADR-0036 requires a loud
 * one.
 */
describe("Activation reads of a drifted Assignment Store export", () => {
  it("fails loudly when the export does not carry a readable assignments map", async () => {
    const fixture = await makeMetricEventFixture(
      { ASSIGNMENT_STORE_WRITER: renamedExportWriter() },
      "api_key",
    );
    fixture.config.set(
      activationConfigKey(METRIC_APP_ID, METRIC_ENVIRONMENT_ID),
      activationConfig(),
    );
    await seedMetricEventAssignment(fixture, {
      experimentId: "exp_signup",
      runId: "run_signup",
      variant: "treatment",
      kvMirrorLags: true,
    });

    const response = await sendActivation(fixture, metricEventBody());

    expect(response.status).toBe(503);
    expect(await errorMessage(response)).toBe("Assignment store returned an unreadable export");
    expect(fixture.claims.size).toBe(0);
  });
});

/** An instance that answers 200 with the map moved under a renamed field. */
function renamedExportWriter(): NonNullable<Env["ASSIGNMENT_STORE_WRITER"]> {
  return {
    idFromName: (name: string) => name as unknown as DurableObjectId,
    get: () => ({
      fetch: async () =>
        Response.json({ winners: { exp_signup: { runId: "run_signup", variant: "treatment" } } }),
    }),
  };
}
