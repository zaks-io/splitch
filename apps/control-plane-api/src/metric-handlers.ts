import { appScope } from "@splitch/db";
import type { HandlerArgs } from "@splitch/worker-runtime";
import { nowIso } from "./app-environment-model";
import { randomHex } from "./credential-cache";
import { runningExperimentError, validationError } from "./flag-definition-errors";
import { objectBody, pathParam } from "./handler-input";
import { listMetrics } from "./metric-list-handler";
import {
  decisionLockedError,
  type MetricSegmentDeps,
  metricFromPath,
  metricNotFound,
  metricResponse,
  metricWriteConflict,
  requireWritableApp,
  runningMetricReference,
} from "./metric-segment-shared";
import { metricPatch, prepareMetricWrite } from "./metric-write";

const MAX_METRIC_WRITE_ATTEMPTS = 3;

export function makeMetricHandlers(deps: MetricSegmentDeps) {
  return {
    listMetrics: (args: HandlerArgs<unknown>) => listMetrics(deps, args),
    createMetric: (args: HandlerArgs<unknown>) => createMetric(deps, args),
    getMetric: (args: HandlerArgs<unknown>) => getMetric(deps, args),
    updateMetric: (args: HandlerArgs<unknown>) => updateMetric(deps, args),
    deleteMetric: (args: HandlerArgs<unknown>) => deleteMetric(deps, args),
  };
}

async function createMetric(
  deps: MetricSegmentDeps,
  { input, principal, requestId }: HandlerArgs<unknown>,
): Promise<Response> {
  const appId = pathParam(input, "appId");
  const body = objectBody(input);
  const writeError = await requireWritableApp(deps, appId, principal, requestId);
  if (writeError) return writeError;
  if (body.appId !== appId) {
    return validationError(requestId, [["body", "appId"], "appId must match path appId"]);
  }

  const scope = appScope(appId);
  const prepared = await prepareMetricWrite(deps, scope, null, body, requestId);
  if (!prepared.ok) return prepared.response;

  const row = await deps.repo.experiments.metrics.insert(scope, {
    id: `metric_${randomHex(12)}`,
    appId,
    key: body.key as string,
    name: body.name as string,
    ...(body.description ? { description: body.description as string } : {}),
    kind: prepared.value.kind,
    eventDefinitionId: prepared.value.eventDefinitionId,
    eventFieldName: prepared.value.eventFieldName,
    numeratorMetricId: prepared.value.numeratorMetricId,
    denominatorMetricId: prepared.value.denominatorMetricId,
    horizonStartMs: prepared.value.horizonStartMs,
    horizonEndMs: prepared.value.horizonEndMs,
    ...prepared.value.analysis,
    createdAt: nowIso(deps),
    createdBy: principal.id,
  });
  return Response.json(metricResponse(row));
}

async function getMetric(
  deps: MetricSegmentDeps,
  { input, requestId }: HandlerArgs<unknown>,
): Promise<Response> {
  const metric = await metricFromPath(deps, input);
  if (!metric) return metricNotFound(requestId);
  return Response.json(metricResponse(metric));
}

async function updateMetric(
  deps: MetricSegmentDeps,
  args: HandlerArgs<unknown>,
): Promise<Response> {
  const appId = pathParam(args.input, "appId");
  const body = objectBody(args.input);
  for (let attempt = 0; attempt < MAX_METRIC_WRITE_ATTEMPTS; attempt += 1) {
    const response = await attemptUpdateMetric(deps, appId, body, args, attempt === 0);
    if (response) return response;
  }
  return metricWriteConflict("update", args.requestId);
}

async function attemptUpdateMetric(
  deps: MetricSegmentDeps,
  appId: string,
  body: Record<string, unknown>,
  args: HandlerArgs<unknown>,
  checkAuth: boolean,
): Promise<Response | null> {
  const metric = await metricFromPath(deps, args.input);
  if (!metric) return metricNotFound(args.requestId);

  if (checkAuth) {
    const writeError = await requireWritableApp(deps, appId, args.principal, args.requestId);
    if (writeError) return writeError;
  }

  const blocker = await runningMetricReference(deps, appId, metric.id);
  if (blocker) return decisionLockedError(blocker, Object.keys(body), args.requestId);

  const scope = appScope(appId);
  const prepared = await prepareMetricWrite(deps, scope, metric, body, args.requestId);
  if (!prepared.ok) return prepared.response;

  const patch = metricPatch(body, prepared.value, metric);
  const updated =
    Object.keys(patch).length === 0
      ? metric
      : await deps.repo.experiments.updateMetric(scope, metric.id, patch);
  if (updated) return Response.json(metricResponse(updated));

  const racedBlocker = await runningMetricReference(deps, appId, metric.id);
  if (racedBlocker) return decisionLockedError(racedBlocker, Object.keys(body), args.requestId);
  return null;
}

async function deleteMetric(
  deps: MetricSegmentDeps,
  args: HandlerArgs<unknown>,
): Promise<Response> {
  const appId = pathParam(args.input, "appId");
  for (let attempt = 0; attempt < MAX_METRIC_WRITE_ATTEMPTS; attempt += 1) {
    const response = await attemptDeleteMetric(deps, appId, args, attempt === 0);
    if (response) return response;
  }
  return metricWriteConflict("delete", args.requestId);
}

async function attemptDeleteMetric(
  deps: MetricSegmentDeps,
  appId: string,
  args: HandlerArgs<unknown>,
  firstAttempt: boolean,
): Promise<Response | null> {
  const metric = await metricFromPath(deps, args.input);
  if (!metric) {
    return firstAttempt ? metricNotFound(args.requestId) : Response.json({ deleted: true });
  }

  if (firstAttempt) {
    const writeError = await requireWritableApp(deps, appId, args.principal, args.requestId);
    if (writeError) return writeError;
  }

  const blocker = await runningMetricReference(deps, appId, metric.id);
  if (blocker) return runningExperimentError(blocker, "DELETE_METRIC", args.requestId);

  const removed = await deps.repo.experiments.removeMetric(appScope(appId), metric.id);
  if (removed > 0) return Response.json({ deleted: true });

  const racedBlocker = await runningMetricReference(deps, appId, metric.id);
  if (racedBlocker) return runningExperimentError(racedBlocker, "DELETE_METRIC", args.requestId);
  return null;
}
