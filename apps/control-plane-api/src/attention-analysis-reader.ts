import {
  getRoute,
  RunAttentionBatchResponseSchema,
  type RunAttentionRef,
  type RunAttentionSummary,
  runAttentionKey,
} from "@splitch/contracts";
import type { PerformanceSpanRecorder } from "@splitch/observability/performance-spans";
import { delegatedRequest } from "@splitch/worker-runtime";
import { fetchAnalysis } from "./analysis-binding";
import { ExperimentIntegrityError } from "./attention-rollup-errors";

export interface RunAttentionReader {
  /** Summary order matches request order. An unavailable Run fails the batch. */
  read(
    appId: string,
    runs: readonly RunAttentionRef[],
    actorId: string,
  ): Promise<RunAttentionSummary[]>;
}

export const unavailableRunAttention: RunAttentionReader = {
  async read() {
    throw new AnalysisAttentionUnavailableError("Run attention binding is unavailable");
  },
};

interface AppIdentityTrafficGate {
  assertAppIdentityTrafficAllowed(appId: string): Promise<void>;
}

const ANALYSIS_READ_TIMEOUT_MS = 10_000;
const route = getRoute("analysis_run_attention_batch");
if (!route) throw new Error("Run attention batch route is not registered");
const batchRoute = route;

export function createRunAttentionReader(
  fetcher: Pick<Fetcher, "fetch">,
  timeoutMs: number = ANALYSIS_READ_TIMEOUT_MS,
  trafficGate?: AppIdentityTrafficGate,
  spanRecorder?: PerformanceSpanRecorder,
): RunAttentionReader {
  return {
    async read(appId, runs, actorId) {
      if (runs.length === 0) return [];
      let payload: unknown;
      try {
        await trafficGate?.assertAppIdentityTrafficAllowed(appId);
        const request = delegatedRequest(
          batchRoute,
          {
            operation: batchRoute.id,
            actorId,
            orgId: null,
            appId,
            environmentId: null,
          },
          {
            params: { appId },
            body: { runs },
          },
        );
        const response = await fetchAnalysis(
          fetcher,
          new Request(request, { signal: AbortSignal.timeout(timeoutMs) }),
          "run_attention_read",
          spanRecorder,
        );
        if (!response.ok) throw new AnalysisAttentionUnavailableError(response.status);
        payload = await response.json();
      } catch (cause) {
        throw new AnalysisAttentionUnavailableError(cause);
      }
      return decodeRunAttention(appId, runs, payload);
    },
  };
}

function decodeRunAttention(
  appId: string,
  runs: readonly RunAttentionRef[],
  payload: unknown,
): RunAttentionSummary[] {
  const parsed = RunAttentionBatchResponseSchema.safeParse(payload);
  if (!parsed.success) throw new AnalysisAttentionUnavailableError(parsed.error);
  const batch = parsed.data;
  const expected = runs.map(runAttentionKey);
  if (
    batch.appId !== appId ||
    batch.items.length !== runs.length ||
    batch.items.some(({ run }, index) => runAttentionKey(run) !== expected[index])
  ) {
    throw new ExperimentIntegrityError(
      "Analysis returned Run attention outside the requested batch",
    );
  }
  return batch.items.map(({ reading }) => {
    if (reading.state === "unavailable")
      throw new AnalysisAttentionUnavailableError(reading.reason);
    return reading;
  });
}

export class AnalysisAttentionUnavailableError extends Error {
  constructor(readonly detail: unknown) {
    super("analysis Run attention unavailable");
    this.name = "AnalysisAttentionUnavailableError";
  }
}
