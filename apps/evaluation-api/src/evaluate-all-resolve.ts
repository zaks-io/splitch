import type { ErrorResponse, EvaluateAllEntry, EvaluateAllRequest } from "@splitch/contracts";
import { memoizeGetAll } from "./assignment/memoize-get-all";
import { evaluateAllFlag } from "./evaluate/accessor-paths";
import type { EvaluatePathDeps, EvaluatePathInput } from "./evaluate/evaluate-path-types";
import {
  exposureTicketRefreshWindow,
  type MintExposureTicketDeps,
} from "./evaluate/exposure-ticket";
import { entryFor } from "./evaluate-all-entry";
import { errorResponse } from "./evaluation-error-response";
import type { EvaluationUsageScope } from "./evaluation-usage";
import { CapturingProvider } from "./provider/capturing-provider";

export interface EvaluateAllResolveDeps extends EvaluatePathDeps {
  readonly exposureTicket: MintExposureTicketDeps;
}

export async function resolveAllEvaluations(
  body: EvaluateAllRequest,
  scope: EvaluationUsageScope,
  deps: EvaluateAllResolveDeps,
): Promise<
  | {
      ok: true;
      evaluations: Record<string, EvaluateAllEntry>;
      ticketRefreshWindow: number | null;
    }
  | { ok: false; error: ErrorResponse }
> {
  let flags: readonly { key: string; experimentId: string | null }[];
  try {
    flags = deps.provider.getFlagInventory
      ? await deps.provider.getFlagInventory(scope.appId, scope.environmentId)
      : (await deps.provider.getFlags(scope.appId, scope.environmentId)).map(
          ({ flagKey, experimentId }) => ({ key: flagKey, experimentId }),
        );
  } catch (cause) {
    deps.logger?.error("evaluate_all_get_flags_failed", { cause });
    return {
      ok: false,
      error: errorResponse("SERVICE_UNAVAILABLE", "provider config is temporarily unavailable"),
    };
  }

  const experimentIds = [
    ...new Set(flags.flatMap((flag) => (flag.experimentId === null ? [] : [flag.experimentId]))),
  ];
  const assignmentStore = memoizeGetAll(deps.assignmentStore, experimentIds);
  const pathDeps: EvaluatePathDeps = { ...deps, assignmentStore };
  const ticketNow = (deps.exposureTicket.now ?? (() => new Date()))();
  const ticketDeps: MintExposureTicketDeps = {
    ...deps.exposureTicket,
    now: () => ticketNow,
  };
  if (flags.some(({ key }) => key === "__proto__")) {
    return {
      ok: false,
      error: errorResponse(
        "UNSUPPORTED_OBJECT_KEY",
        'Flag Key "__proto__" cannot be included in Precomputed Evaluations',
      ),
    };
  }

  const entries = await Promise.all(
    flags.map(async ({ key: flagKey }) => {
      const provider = new CapturingProvider(pathDeps.provider);
      const routeInput: EvaluatePathInput = {
        appId: scope.appId,
        environmentId: scope.environmentId,
        flagKey,
        evaluationContext: {
          targetingKey: body.targetingKey,
          idType: body.idType,
          attributes: body.attributes,
        },
      };
      const output = await evaluateAllFlag(routeInput, { ...pathDeps, provider });
      const entry = await entryFor(output.result, provider.flag, ticketDeps);
      return [flagKey, entry] as const;
    }),
  );
  const evaluations = Object.fromEntries(entries) as Record<string, EvaluateAllEntry>;
  const hasExposureTicket = entries.some(([, entry]) => entry.exposureTicket !== null);

  return {
    ok: true,
    evaluations,
    ticketRefreshWindow: hasExposureTicket ? exposureTicketRefreshWindow(ticketNow) : null,
  };
}
