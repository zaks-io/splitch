import {
  RunAttentionBatchRequestSchema,
  RunAttentionBatchResponseSchema,
} from "@splitch/contracts";
import { type HandlerArgs, renderError } from "@splitch/worker-runtime";
import { rowObject, stringField } from "./results-row-fields";
import type { AppRunAttentionDurableObject } from "./run-attention-do";

export type RunAttentionReader = Pick<AppRunAttentionDurableObject, "read">;

export function makeRunAttentionHandler(
  getAttention: (appId: string) => RunAttentionReader = unavailableBinding,
) {
  return async ({ input, principal, requestId }: HandlerArgs<unknown>): Promise<Response> => {
    const parsed = rowObject(input);
    const appId = stringField(rowObject(parsed.params), "appId");
    const { runs } = RunAttentionBatchRequestSchema.parse(parsed.body);
    if (
      principal.appId !== appId ||
      (principal.environmentId !== null &&
        runs.some((run) => run.environmentId !== principal.environmentId))
    ) {
      return renderError(
        { code: "FORBIDDEN", message: "Run attention scope is not authorized", details: {} },
        { requestId },
      );
    }
    try {
      const response = await getAttention(appId).read(appId, runs);
      return Response.json(RunAttentionBatchResponseSchema.parse(response));
    } catch (cause) {
      console.error("Run attention evidence unavailable", {
        appId,
        requestId,
        error: cause instanceof Error ? cause.name : "unknown",
      });
      return renderError(
        {
          code: "SERVICE_UNAVAILABLE",
          message: "Run attention is unavailable",
          details: { retryAfterMs: 30_000 },
        },
        { requestId },
      );
    }
  };
}

function unavailableBinding(): never {
  throw new Error("Run attention binding is unavailable");
}
