import { appScope, envScope } from "@splitch/db";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createExperimentDraft,
  type ExperimentRunHarness,
  experimentFixture,
  makeExperimentRunHarness,
  patchExperiment,
  startExperiment,
} from "../src/experiment-run-test-fixture";
import { errorBody, NOW_ISO, request } from "../src/flag-definition-test-harness";
import { ensureMetricEventDefinition } from "./metric-event-definition-fixture";
import { makePoolBindings } from "./pool-bindings";

let ctx: ExperimentRunHarness;

beforeEach(async () => {
  ctx = await makeExperimentRunHarness(makePoolBindings);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await ctx.h.bindings.dispose();
});

it.each(["Metric definition", "Experiment draft"] as const)(
  "reconciles the pending Approval Request if a %s changes during Start application",
  async (change) => {
    const fx = await experimentFixture(ctx, "prod");
    const experiment = await createExperimentDraft(ctx, fx, {
      key: "approval-start-race",
      allocation: { control: 50, treatment: 50 },
    });
    const proposal = await startExperiment(ctx, fx, experiment.id);
    expect(proposal.status).toBe(409);
    const pending = await errorBody(proposal);
    expect(pending.code).toBe("APPROVAL_REVIEW_REQUIRED");
    const requestId = pending.details.approvalRequestId as string;
    const review = (key: string) =>
      request(ctx.h, "POST", `/apps/${fx.appId}/approval-requests/${requestId}/reviews`, fx.jwt, {
        action: "approve_and_apply",
        idempotency_key: key,
      });

    const eventDefinitionId = await ensureMetricEventDefinition(
      ctx.h.bindings.d1,
      fx.appId,
      "alt",
      NOW_ISO,
    );
    const start = ctx.repo.experiments.startRun;
    let editStatus: number | undefined;
    vi.spyOn(ctx.repo.experiments, "startRun").mockImplementationOnce(async (...args) => {
      const edited =
        change === "Experiment draft"
          ? await patchExperiment(ctx, fx, experiment.id, { confidenceLevel: 0.99 })
          : await request(ctx.h, "PATCH", `/apps/${fx.appId}/metrics/${fx.metricId}`, fx.jwt, {
              eventDefinitionId,
            });
      editStatus = edited.status;
      return start(...args);
    });
    const firstReview = await review("review-race");
    expect(editStatus).toBe(200);
    expect(firstReview.status).toBe(409);
    const outcome = await errorBody(firstReview);
    const scope = envScope(fx.appId, fx.environmentId);
    expect(await ctx.repo.experiments.listRunsForExperiment(scope, experiment.id)).toEqual([]);
    const approval = await ctx.repo.approvals.getRequest(appScope(fx.appId), requestId);
    if (change === "Experiment draft") {
      expect(outcome).toMatchObject({
        code: "APPROVAL_REQUEST_STALE",
        details: { recommendedAction: "REFRESH_AND_REPROPOSE" },
      });
      expect(approval?.status).toBe("stale");
      return;
    }
    expect(outcome).toMatchObject({
      code: "APPROVAL_APPLICATION_FAILED",
      details: {
        applicationError: { code: "SERVICE_UNAVAILABLE", details: { retryAfterMs: 0 } },
        recommendedAction: "RETRY_REVIEW",
      },
    });
    expect(approval?.status).toBe("pending");
    expect((await review("review-retry")).status).toBe(200);
    expect((await ctx.repo.approvals.getRequest(appScope(fx.appId), requestId))?.status).toBe(
      "applied",
    );
    expect(await ctx.repo.experiments.listRunsForExperiment(scope, experiment.id)).toHaveLength(1);
  },
);
