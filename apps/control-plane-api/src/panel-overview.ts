import {
  type AppOverviewResponse,
  AppOverviewResponseSchema,
  type OverviewExperiments,
} from "@splitch/contracts";
import { appScope, envScope, type Repository } from "@splitch/db";
import { environmentResponse } from "./app-environment-model";
import {
  AnalysisAttentionUnavailableError,
  type RunAttentionReader,
} from "./attention-analysis-reader";
import { ExperimentIntegrityError, missingLiveRun } from "./attention-rollup-errors";
import { classifyOverviewExperiments, type OverviewExperimentReading } from "./overview-attention";
import { flagChangeWindowStart, overviewFlagChanges } from "./overview-flag-changes";
import {
  FLAG_CHANGE_READ_LIMIT,
  FLAG_CHANGE_WINDOW_DAYS,
  OVERVIEW_ANALYSIS_READ_LIMIT,
} from "./overview-thresholds";
import { panelScopeAccess } from "./panel-scope-access";

interface PanelOverviewDeps {
  repo: Repository;
  runAttention: RunAttentionReader;
  now?: () => Date;
}

interface PanelOverviewInput {
  actorId: string;
  appId: string;
  environmentId: string;
}

/**
 * The App Overview read for one Environment.
 *
 * A failed Analysis read degrades the Experiment section alone, to
 * `{status: "unavailable"}`, rather than refusing the whole response: the Flag
 * and Environment cards do not depend on Analysis and blanking them would hide
 * working information behind an unrelated outage. What it must never do is
 * degrade to an empty attention list, which reads as "nothing needs you"
 * (ADR-0036).
 */
export async function panelOverviewRead(
  deps: PanelOverviewDeps,
  input: PanelOverviewInput,
): Promise<Response> {
  const requestId = crypto.randomUUID();
  const access = await panelScopeAccess(deps.repo, input, requestId);
  if (!access.ok) return access.response;

  const now = (deps.now ?? (() => new Date()))();
  const [experiments, scanned] = await Promise.all([
    overviewExperiments(deps, input),
    // One row past the ceiling, so truncation is OBSERVED rather than inferred
    // from a full page. The scan is also cut to the window the card renders, so
    // hitting the ceiling means "more changed here than we will look at" — not
    // merely "this App has a lot of Flags".
    deps.repo.flagChangeEvents.listForApp(appScope(input.appId), {
      from: flagChangeWindowStart(now),
      to: now.toISOString(),
      environmentIds: [input.environmentId],
      includeAppLevel: true,
      order: "desc",
      limit: FLAG_CHANGE_READ_LIMIT + 1,
    }),
  ]);
  const readTruncated = scanned.length > FLAG_CHANGE_READ_LIMIT;
  const events = readTruncated ? scanned.slice(0, FLAG_CHANGE_READ_LIMIT) : scanned;

  const environment = environmentResponse(access.environment);
  const flagChanges = overviewFlagChanges(events, now);
  const response: AppOverviewResponse = {
    appId: input.appId,
    environmentId: input.environmentId,
    experiments,
    flagConfiguration: {
      recentlyChanged: flagChanges.recentlyChanged,
      windowDays: FLAG_CHANGE_WINDOW_DAYS,
      // What the Overview saw, capped by the read bound above it. When
      // `readTruncated` this is `readLimit`, which is a floor and not a total.
      changedCount: flagChanges.changedCount,
      readTruncated,
      readLimit: FLAG_CHANGE_READ_LIMIT,
    },
    environment: {
      id: environment.id,
      key: environment.key,
      name: environment.name,
      policy: environment.policy,
    },
  };
  // We validate our own output: the SDK checks the far end of the wire, so
  // without this a Worker-side shape bug reaches the Panel as a plausible 200.
  return Response.json(AppOverviewResponseSchema.parse(response));
}

async function overviewExperiments(
  deps: PanelOverviewDeps,
  input: PanelOverviewInput,
): Promise<OverviewExperiments> {
  try {
    return await readExperimentAttention(deps, input);
  } catch (cause) {
    // Each refusal carries its own retryability, decided here where the fault is
    // known. Telling an operator to retry a corrupt row or a blown budget would
    // be a refusal that instructs an impossible fix.
    if (cause instanceof ExperimentIntegrityError) {
      return { status: "unavailable", reason: "experiment_integrity", retryable: false };
    }
    if (cause instanceof AnalysisAttentionUnavailableError) {
      return { status: "unavailable", reason: "analysis_unavailable", retryable: true };
    }
    throw cause;
  }
}

async function readExperimentAttention(
  deps: PanelOverviewDeps,
  input: PanelOverviewInput,
): Promise<OverviewExperiments> {
  const scope = envScope(input.appId, input.environmentId);
  // One row past the budget is all it takes to decide it, so the read that
  // enforces the budget is itself bounded. Materializing every running
  // Experiment and THEN counting pays exactly the cost the budget exists to
  // refuse, which is the whole failure mode the ceiling was added for.
  const running = await deps.repo.experiments.listRunningExperiments(scope, {
    limit: OVERVIEW_ANALYSIS_READ_LIMIT + 1,
  });
  // `>` and not `>=`: the budget is what may be read, so landing exactly on it
  // is allowed. Truncation is OBSERVED from the extra row, never inferred from a
  // full page — at any limit those two are the same row count.
  if (running.length > OVERVIEW_ANALYSIS_READ_LIMIT) {
    return { status: "unavailable", reason: "read_budget_exceeded", retryable: false };
  }

  const runs = running.map((experiment) => {
    if (!experiment.liveRunId) throw missingLiveRun(experiment.id);
    return {
      environmentId: input.environmentId,
      experimentId: experiment.id,
      runId: experiment.liveRunId,
    };
  });
  const liveRuns = new Set(
    (
      await deps.repo.experiments.listRunsByIds(
        scope,
        runs.map(({ runId }) => runId),
      )
    ).map((run) => run.id),
  );
  for (const run of runs) {
    if (!liveRuns.has(run.runId)) throw missingLiveRun(run.experimentId);
  }
  const summaries = runs.length
    ? await deps.runAttention.read(input.appId, runs, input.actorId)
    : [];
  const readings = running.map((experiment, index): OverviewExperimentReading => {
    const run = runs[index];
    const summary = summaries[index];
    if (!run || !summary)
      throw new ExperimentIntegrityError("Overview Run attention batch is incomplete");
    return { id: experiment.id, name: experiment.name, runId: run.runId, summary };
  });
  return { status: "ok", ...classifyOverviewExperiments(readings) };
}
