import { mintInitialAppIdentityRecord } from "@splitch/privacy";
import { afterEach, expect, it, vi } from "vitest";
import {
  productionAppIdentityResetPurgers,
  productionAppIdentityResetReleasers,
} from "../src/app-identity-reset-runtime";
import type { ControlPlaneApiEnv } from "../src/env";
import {
  createExperimentDraft,
  experimentFixture,
  makeExperimentRunHarness,
  startExperiment,
} from "../src/experiment-run-test-fixture";
import { makePoolBindings } from "./pool-bindings";

afterEach(() => vi.restoreAllMocks());

it.each(["direct", "approval"])(
  "fences a prepared %s Start across reset and admits a new Start after release",
  async (door) => {
    const ctx = await makeExperimentRunHarness(makePoolBindings);
    try {
      const fx = await experimentFixture(ctx, door === "direct" ? "dev" : "prod");
      const experiment = await createExperimentDraft(ctx, fx, {
        key: "reset-fence",
        allocation: { control: 50, treatment: 50 },
      });
      const db = ctx.h.bindings.d1;
      const resetEnv = {
        DB: db,
        CREDENTIAL_STORE: ctx.h.bindings.credentialKv,
        CREDENTIAL_CACHE_WRITER: { getByName: () => ({ put: async () => {} }) },
        EVENT_INGEST_API: { completeAppIdentityReset: async () => {} },
      } as unknown as ControlPlaneApiEnv;
      const prepared = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const startRun = ctx.repo.experiments.startRun;
      const startSpy = vi
        .spyOn(ctx.repo.experiments, "startRun")
        .mockImplementationOnce(async (...args) => {
          prepared.resolve();
          await resume.promise;
          return startRun(...args);
        });
      const start = (key: string) =>
        startExperiment(ctx, fx, experiment.id, {
          idempotency_key: key,
          ...(door === "approval" ? { review: { action: "approve_and_apply" } } : {}),
        });
      const beforeReset = start("prepared-before-reset");
      try {
        await prepared.promise;
        await productionAppIdentityResetPurgers(resetEnv, "reset-start-test").runs_and_credentials({
          appId: fx.appId,
          currentVersion: "v1",
          destroyedVersions: ["v1"],
        });
        const blocked = await start("during-reset");
        expect(blocked.status).toBe(503);
        expect(startSpy).toHaveBeenCalledTimes(1);
        await productionAppIdentityResetReleasers(
          resetEnv,
          fx.appId,
          "reset-start-test",
        ).event_ingest(mintInitialAppIdentityRecord(new Uint8Array(32)));
      } finally {
        resume.resolve();
      }
      const stale = await beforeReset;
      const retryable = { code: "SERVICE_UNAVAILABLE", details: { retryAfterMs: 1_000 } };
      if (door === "direct") {
        expect(stale.status).toBe(503);
        expect(await stale.json()).toMatchObject(retryable);
      } else {
        expect(stale.status).toBe(409);
        expect(await stale.json()).toMatchObject({
          code: "APPROVAL_APPLICATION_FAILED",
          details: { applicationError: retryable, recommendedAction: "RETRY_REVIEW" },
        });
      }
      for (const table of ["runs", "run_snapshot_deliveries"]) {
        expect(
          await db
            .prepare(`SELECT count(*) AS n FROM ${table} WHERE app_id = ?`)
            .bind(fx.appId)
            .first("n"),
        ).toBe(0);
      }
      expect((await start("after-reset")).status).toBe(200);
      expect(
        await db
          .prepare("SELECT count(*) AS n FROM run_snapshot_deliveries WHERE app_id = ?")
          .bind(fx.appId)
          .first("n"),
      ).toBe(1);
    } finally {
      await ctx.h.bindings.dispose();
    }
  },
);
