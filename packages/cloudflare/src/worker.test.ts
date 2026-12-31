import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SplitchState } from "./state";
import { baseSnapshot, configurationPushFixture } from "./worker-test-fixtures";

const { push, signedHeaders } = configurationPushFixture(env.SPLITCH_PUSH_SECRET, SELF.fetch);

const experimentSnapshot = {
  ...baseSnapshot,
  environmentVersion: 2,
  flags: [{ ...baseSnapshot.flags[0], experimentId: "exp_1" }],
  experiments: [
    {
      id: "exp_1",
      environmentId: "env_1",
      flagId: "flag_1",
      targetingKey: "userId",
      targetingKeyType: "user",
      status: "running" as const,
      liveRunId: "run_1",
    },
  ],
  runs: [
    {
      id: "run_1",
      experimentId: "exp_1",
      salt: "stable-salt",
      allocation: { control: 50, treatment: 50 },
      variantSet: baseSnapshot.flags[0].variants,
      targetingRules: [],
      configHash: "sha256:run-1",
      startedAt: "2026-08-25T00:00:00.000Z",
    },
  ],
};

describe("Splitch Cloudflare Worker", () => {
  beforeEach(() => vi.useRealTimers());
  afterEach(() => vi.unstubAllGlobals());

  it("stamps the Worker baseline on configuration-push success and rejection responses", async () => {
    const missing = await SELF.fetch("https://worker.test/not-configuration");
    const accepted = await push(baseSnapshot, "00000000-0000-4000-8000-000000000014");
    const unauthorized = await SELF.fetch(
      `https://worker.test/integrations/splitch/configuration`,
      {
        method: "POST",
        headers: await signedHeaders("{}", "00000000-0000-4000-8000-000000000015", "invalid"),
        body: "{}",
      },
    );

    expect(missing.status).toBe(404);
    expectBaseline(missing);
    expect(accepted.status).toBe(204);
    expectBaseline(accepted);
    expect(unauthorized.status).toBe(401);
    expectBaseline(unauthorized);
  });

  // `splitch cloudflare setup` waits for exactly this answer before registering the installation.
  it("answers an unsigned, bodiless configuration POST with its own 401", async () => {
    const probe = await SELF.fetch("https://worker.test/integrations/splitch/configuration", {
      method: "POST",
    });

    expect(probe.status).toBe(401);
    await expect(probe.json()).resolves.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("accepts signed monotonic snapshots and evaluates Flags and Experiments locally", async () => {
    await expect(push(baseSnapshot, "00000000-0000-4000-8000-000000000001")).resolves.toMatchObject(
      {
        status: 204,
      },
    );
    const state = env.SPLITCH_STATE.getByName(env.SPLITCH_INSTALLATION_ID);
    await expect(
      state.evaluateDetails("checkout", {
        targetingKey: "person_1",
        idempotencyKey: "ordinary-flag",
      }),
    ).resolves.toMatchObject({ value: false, variantName: "control" });

    await expect(
      push(experimentSnapshot, "00000000-0000-4000-8000-000000000002"),
    ).resolves.toMatchObject({ status: 204 });
    const details = await state.evaluateDetails("checkout", {
      targetingKey: "person_1",
      idempotencyKey: "live-experiment",
    });
    expect(details).toMatchObject({ reason: "SPLIT" });
    await expect(state.status()).resolves.toMatchObject({
      appliedEnvironmentVersion: 2,
      pendingExposureCount: 1,
    });
  });

  it("rejects invalid signatures and cross-scope snapshots", async () => {
    const invalid = await SELF.fetch(`https://worker.test/integrations/splitch/configuration`, {
      method: "POST",
      headers: await signedHeaders("{}", "00000000-0000-4000-8000-000000000003", "invalid"),
      body: "{}",
    });
    expect(invalid.status).toBe(401);

    await push(baseSnapshot, "00000000-0000-4000-8000-000000000004");
    const crossed = await push(
      {
        ...baseSnapshot,
        environmentVersion: 2,
        environmentId: "env_other",
        flags: [{ ...baseSnapshot.flags[0], environmentId: "env_other" }],
      },
      "00000000-0000-4000-8000-000000000005",
    );
    expect(crossed.status).toBe(403);
  });

  it("rejects malformed snapshots and ignores duplicate or stale versions", async () => {
    await push(experimentSnapshot, "00000000-0000-4000-8000-000000000006");
    const malformedBody = "{";
    const malformed = await SELF.fetch(`https://worker.test/integrations/splitch/configuration`, {
      method: "POST",
      headers: await signedHeaders(malformedBody, "00000000-0000-4000-8000-000000000007"),
      body: malformedBody,
    });
    expect(malformed.status).toBe(400);

    const dangling = await push(
      {
        ...baseSnapshot,
        environmentVersion: 3,
        flags: [{ ...baseSnapshot.flags[0], experimentId: "exp_missing" }],
      },
      "00000000-0000-4000-8000-000000000012",
    );
    expect(dangling.status).toBe(400);

    await expect(push(baseSnapshot, "00000000-0000-4000-8000-000000000008")).resolves.toMatchObject(
      { status: 204 },
    );
    await expect(
      push(experimentSnapshot, "00000000-0000-4000-8000-000000000006"),
    ).resolves.toMatchObject({ status: 204 });
    await expect(
      env.SPLITCH_STATE.getByName(env.SPLITCH_INSTALLATION_ID).status(),
    ).resolves.toMatchObject({ appliedEnvironmentVersion: 2 });
  });
});

describe("Splitch Cloudflare Worker failure behavior", () => {
  beforeEach(() => vi.useRealTimers());
  afterEach(() => vi.unstubAllGlobals());

  it("replays identical evaluations and fails loud on idempotency conflicts", async () => {
    await push(experimentSnapshot, "00000000-0000-4000-8000-000000000009");
    const state = env.SPLITCH_STATE.getByName(env.SPLITCH_INSTALLATION_ID);
    const context = { targetingKey: "person_1", idempotencyKey: "stable-evaluation" };
    const first = await state.evaluateDetails("checkout", context);

    await push(
      { ...experimentSnapshot, environmentVersion: 3 },
      "00000000-0000-4000-8000-000000000011",
    );
    await expect(state.evaluateDetails("checkout", context)).resolves.toEqual(first);
    const conflict = await runInDurableObject(state, async (instance) => {
      try {
        await instance.evaluateDetails("checkout", { ...context, targetingKey: "person_2" });
        return null;
      } catch (cause) {
        return String(cause);
      }
    });
    expect(conflict).toMatch(/IDEMPOTENCY_KEY_CONFLICT/);
    await expect(state.status()).resolves.toMatchObject({ pendingExposureCount: 1 });
  });

  it("retains retryable Exposures until an alarm delivery is accepted", async () => {
    await push(experimentSnapshot, "00000000-0000-4000-8000-000000000010");
    const state = env.SPLITCH_STATE.getByName(env.SPLITCH_INSTALLATION_ID);
    await evaluateWithParkedAlarm(state, {
      targetingKey: "person_1",
      idempotencyKey: "retryable-exposure",
    });
    const delivery = vi.fn<typeof fetch>();
    delivery.mockResolvedValueOnce(new Response("not json", { status: 202 }));
    delivery.mockImplementationOnce(async (_request, init) => {
      const body = JSON.parse(String(init?.body)) as { exposures: Array<{ exposureId: string }> };
      return Response.json({
        results: [{ exposureId: body.exposures[0]?.exposureId, status: "accepted" }],
      });
    });
    vi.stubGlobal("fetch", delivery);

    await makePendingExposuresDue(state);
    await expect(runDurableObjectAlarm(state)).resolves.toBe(true);
    expect(delivery).toHaveBeenCalledTimes(1);
    await expect(state.status()).resolves.toMatchObject({ pendingExposureCount: 1 });
    await makePendingExposuresDue(state);
    await expect(runDurableObjectAlarm(state)).resolves.toBe(true);
    expect(delivery).toHaveBeenCalledTimes(2);
    await expect(state.status()).resolves.toMatchObject({ pendingExposureCount: 0 });
  });
});

describe("Splitch Cloudflare Worker retention", () => {
  it("prunes 30-day claims and terminal metadata without deleting pending Exposures", async () => {
    await push(baseSnapshot, "00000000-0000-4000-8000-000000000013");
    const state = env.SPLITCH_STATE.getByName(env.SPLITCH_INSTALLATION_ID);
    await state.evaluateDetails("checkout", {
      targetingKey: "person_1",
      idempotencyKey: "old-evaluation",
    });
    const counts = await runInDurableObject(state, async (_instance, durableState) => {
      const oldIso = "2026-01-01T00:00:00.000Z";
      const oldMs = Date.parse(oldIso);
      durableState.storage.sql.exec("UPDATE evaluation_claims SET created_at = ?", oldIso);
      durableState.storage.sql.exec("UPDATE push_claims SET applied_at = ?", oldIso);
      for (const [exposureId, stateName] of [
        ["terminal-old", "terminal"],
        ["pending-old", "pending"],
      ] as const) {
        durableState.storage.sql.exec(
          `INSERT INTO exposure_outbox (
            exposure_id, installation_id, flag_key, experiment_id, run_id, run_config_hash,
            context_json, variant_name, exposed_at, state, attempt_count, next_attempt_at, created_at
          ) VALUES (?, ?, 'checkout', 'exp_1', 'run_1', 'sha256:run-1', ?, 'treatment', ?, ?, 0, ?, ?)`,
          exposureId,
          env.SPLITCH_INSTALLATION_ID,
          stateName === "pending" ? "{}" : null,
          oldIso,
          stateName,
          Date.now() + 60_000,
          oldMs,
        );
      }
      return null;
    });
    expect(counts).toBeNull();

    await runInDurableObject(state, (instance) => instance.alarm());
    const retained = await runInDurableObject(state, (_instance, durableState) => ({
      evaluations: durableState.storage.sql
        .exec<{ count: number }>("SELECT COUNT(*) AS count FROM evaluation_claims")
        .one().count,
      pushes: durableState.storage.sql
        .exec<{ count: number }>("SELECT COUNT(*) AS count FROM push_claims")
        .one().count,
      exposures: durableState.storage.sql
        .exec<{ exposureId: string; state: string }>(
          "SELECT exposure_id AS exposureId, state FROM exposure_outbox ORDER BY exposure_id",
        )
        .toArray(),
    }));
    expect(retained).toEqual({
      evaluations: 0,
      pushes: 0,
      exposures: [{ exposureId: "pending-old", state: "pending" }],
    });
  });
});

function expectBaseline(response: Response): void {
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
}

/**
 * An evaluation schedules its delivery alarm for now, so the runtime can deliver before the test
 * does. Blocking concurrency until the alarm is parked leaves runDurableObjectAlarm in control.
 */
async function evaluateWithParkedAlarm(
  state: DurableObjectStub<SplitchState>,
  context: { targetingKey: string; idempotencyKey: string },
): Promise<void> {
  await runInDurableObject(state, (instance, durableState) =>
    durableState.blockConcurrencyWhile(async () => {
      await instance.evaluateDetails("checkout", context);
      expect(await durableState.storage.getAlarm()).not.toBeNull();
      await durableState.storage.setAlarm(Date.now() + 3_600_000);
    }),
  );
}

async function makePendingExposuresDue(state: DurableObjectStub): Promise<void> {
  await runInDurableObject(state, (_instance, durableState) => {
    durableState.storage.sql.exec(
      "UPDATE exposure_outbox SET next_attempt_at = 0 WHERE state = 'pending'",
    );
  });
}
