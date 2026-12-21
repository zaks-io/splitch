import { type AppOverviewResponse, AppOverviewResponseSchema } from "@splitch/contracts";
import type { Repository } from "@splitch/db";
import type { RunAttentionReader } from "./attention-analysis-reader";
import { AnalysisAttentionUnavailableError } from "./attention-analysis-reader";
import { readySummary, repository, USER_ID } from "./attention-rollup-fixture";
import { ids, NOW } from "./config-store-fixture-data";
import { panelOverviewRead } from "./panel-overview";

export const SIGNIFICANT = readySummary({ significanceReached: true });
export const FAILING = readySummary({ srm: true, multipleAssignment: true });
export const CALM = readySummary();

export function readerFor(
  summaries: Record<string, ReturnType<typeof readySummary>>,
): RunAttentionReader {
  return {
    async read(_appId, runs) {
      return runs.map((run) => summaries[run.runId] ?? { state: "no_data" });
    },
  };
}

export const deadReader: RunAttentionReader = {
  async read() {
    throw new AnalysisAttentionUnavailableError("analysis is down");
  },
};

export async function overview(
  runAttention: RunAttentionReader,
  input: {
    actorId?: string;
    appId?: string;
    environmentId?: string;
    /** Injectable so a test can observe which D1 reads the Overview issues. */
    repo?: Repository;
  } = {},
): Promise<Response> {
  return panelOverviewRead(
    { repo: input.repo ?? repository(), runAttention, now: () => new Date(NOW) },
    {
      actorId: input.actorId ?? USER_ID,
      appId: input.appId ?? ids.appId,
      environmentId: input.environmentId ?? ids.environmentId,
    },
  );
}

export async function body(response: Response): Promise<AppOverviewResponse> {
  return AppOverviewResponseSchema.parse(await response.json());
}
