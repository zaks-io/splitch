import { reset } from "cloudflare:test";
import { env, exports as worker } from "cloudflare:workers";
import {
  getRoute,
  RunAttentionBatchResponseSchema,
  type RunAttentionRef,
} from "@splitch/contracts";
import { delegatedRequest } from "@splitch/worker-runtime";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { APP_ID, ENVIRONMENT_ID, EXPERIMENT_ID, RUN_ID } from "../src/results-test-support";
import { NOW, TinybirdFixture } from "./run-attention-fixture";

const route = getRoute("analysis_run_attention_batch");
if (!route) throw new Error("Missing Run attention route");
const attentionRoute = route;

export const RUN = { environmentId: ENVIRONMENT_ID, experimentId: EXPERIMENT_ID, runId: RUN_ID };

export async function read(appId: string, runs: RunAttentionRef[] = [RUN]) {
  const request = delegatedRequest(
    attentionRoute,
    {
      operation: attentionRoute.id,
      actorId: "actor_attention",
      appId,
      orgId: null,
      environmentId: null,
    },
    { params: { appId }, body: { runs } },
  );
  const response = await worker.ControlPlaneEntrypoint.fetch(request);
  expect(response.status).toBe(200);
  return RunAttentionBatchResponseSchema.parse(await response.json()).items;
}

export function stub(appId = APP_ID) {
  return env.APP_RUN_ATTENTION.getByName(appId);
}

export function setupRunAttention() {
  let current: TinybirdFixture;
  beforeEach(() => {
    current = new TinybirdFixture();
    vi.stubGlobal("fetch", current.fetch);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });
  afterEach(async () => {
    await reset();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  return {
    get current() {
      return current;
    },
  };
}
