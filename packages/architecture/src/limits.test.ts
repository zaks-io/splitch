import { beforeAll, describe, expect, it } from "vitest";
import { type DeployedWorker, loadDeployedWorkers } from "./conformance/wrangler";
import {
  type LimitsSnapshot,
  limitsReachabilityAndCoverageProblems,
  loadLimitsSnapshot,
  overviewRateLimitProblems,
  queueConsumerLimitProblems,
  rateLimiterLimitProblems,
} from "./limits";
import { loadModel, type ModelSnapshot } from "./model";

let workers: DeployedWorker[];
let model: ModelSnapshot;
let limits: LimitsSnapshot;

beforeAll(async () => {
  workers = loadDeployedWorkers();
  [model, limits] = await Promise.all([loadModel(), loadLimitsSnapshot()]);
});

function requireOverview() {
  const overview = limits.views.get("cloudflare-limits");
  if (overview === undefined) throw new Error("missing cloudflare-limits view");
  return overview;
}

describe("Cloudflare limits and bottlenecks views", () => {
  it("matches every production rate-limit binding's limit and period in the model", () => {
    expect(rateLimiterLimitProblems(workers, model)).toEqual([]);
  });

  it("reports a production rate-limit binding whose Wrangler limit drifts from the model", () => {
    const drifted = workers.map((worker) =>
      worker.worker !== "evaluation-api"
        ? worker
        : {
            ...worker,
            bindings: worker.bindings.map((binding) =>
              binding.kind === "rateLimiter" ? { ...binding, limit: 6000 } : binding,
            ),
          },
    );
    expect(rateLimiterLimitProblems(drifted, model)).toEqual([
      "splitch.evaluation-api.rate-limiter: metadata has limit=3000 period=10, production has 6000 per 10s",
    ]);
  });

  it("repeats each production rate limiter in its Worker summary on cloudflare-limits", () => {
    expect(overviewRateLimitProblems(workers, requireOverview())).toEqual([]);
  });

  it("reports a stale Worker summary when a production rate limit changes", () => {
    const overview = requireOverview();
    const drifted = workers.map((worker) =>
      worker.worker !== "control-plane-api"
        ? worker
        : {
            ...worker,
            bindings: worker.bindings.map((binding) =>
              binding.kind === "rateLimiter" ? { ...binding, limit: 1200 } : binding,
            ),
          },
    );
    expect(overviewRateLimitProblems(drifted, overview)).toEqual([
      "cloudflare-limits: splitch.control-plane-api summary must state CONTROL_PLANE_ACTOR_RATE_LIMITER (1200 per 60 seconds)",
    ]);
  });

  it("labels every queue consumer in the limits views with its exact production Wrangler settings", () => {
    expect(queueConsumerLimitProblems(workers, model, limits.views)).toEqual([]);
  });

  it("reports queue consumer setting drift in the limits views", () => {
    const drifted = workers.map((worker) =>
      worker.worker !== "event-ingest-api"
        ? worker
        : {
            ...worker,
            queueConsumers: worker.queueConsumers.map((consumer) =>
              consumer.queue === "splitch-raw-events"
                ? { ...consumer, maxConcurrency: 10 }
                : consumer,
            ),
          },
    );
    expect(queueConsumerLimitProblems(drifted, model, limits.views)).toEqual([
      'cloudflare-limits: splitch.queues.raw-events -> splitch.event-ingest-api says "batches of 100, 1 s wait, 1 concurrent consumer of 250, 7 retries", production Wrangler has "batches of 100, 1 s wait, 10 concurrent consumers of 250, 7 retries"',
      'event-ingest-limits: splitch.queues.raw-events -> splitch.event-ingest-api.queue-consumers says "batches of 100, 1 s wait, 1 concurrent consumer of 250, 7 retries", production Wrangler has "batches of 100, 1 s wait, 10 concurrent consumers of 250, 7 retries"',
    ]);
  });

  it("reaches every limits view from System context, labels every edge, and shows every #bottleneck", () => {
    expect(limitsReachabilityAndCoverageProblems(model, limits)).toEqual([]);
  });

  it("reports a #bottleneck element that appears in no limits view", () => {
    const withUnshown: ModelSnapshot = {
      ...model,
      elements: [
        ...model.elements,
        {
          fqn: "splitch.evaluation-api.phantom-singleton",
          kind: "durableObject",
          metadata: {},
          tags: ["bottleneck"],
        },
      ],
    };
    expect(limitsReachabilityAndCoverageProblems(withUnshown, limits)).toEqual([
      "splitch.evaluation-api.phantom-singleton: tagged #bottleneck but appears in no limits view",
    ]);
  });
});
