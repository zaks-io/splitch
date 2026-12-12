import { z } from "@hono/zod-openapi";
import { type ApiRouteContract, defineApiRoute } from "../openapi-route";
import { AppAttentionRollupResponseSchema } from "../resource-envelopes-account";
import { readOnlyClosed } from "../route-effects";
import { RunAttentionBatchRequestSchema, RunAttentionBatchResponseSchema } from "../run-attention";
import { AppParams } from "./route-shapes";

export const attentionRoutes = [
  defineApiRoute({
    operationId: "app_attention_rollup_get",
    owner: "control-plane-api",
    method: "GET",
    path: "/apps/:appId/attention-rollup",
    summary: "Read explicit per-Environment SRM and Guardrail attention for one App.",
    request: {
      params: AppParams,
      query: z.object({
        include: z
          .literal("unavailableRuns")
          .optional()
          .describe(
            "Return per-Run details for incomplete Environments. The current SDK, CLI and MCP tool request these details automatically. For direct HTTP requests that omit this option, incomplete rollups return HTTP 503 if every failure is retryable, or HTTP 500 otherwise.",
          ),
      }),
    },
    response: AppAttentionRollupResponseSchema,
    auth: "control-plane-token",
    permission: "read",
    rateLimit: "control-plane-actor",
    idempotency: "none",
    effects: readOnlyClosed,
    errors: [
      "APP_NOT_FOUND",
      "VALIDATION_ERROR",
      "FORBIDDEN",
      "SERVICE_UNAVAILABLE",
      "ATTENTION_FANOUT_LIMIT_EXCEEDED",
      "INTERNAL_SERVER_ERROR",
    ],
  }),
  defineApiRoute({
    operationId: "analysis_run_attention_batch",
    owner: "analysis-api",
    method: "POST",
    path: "/internal/apps/:appId/run-attention",
    summary: "Read current Analysis attention summaries for the authorized App's Runs.",
    request: { params: AppParams, body: RunAttentionBatchRequestSchema },
    response: RunAttentionBatchResponseSchema,
    auth: "internal-worker",
    rateLimit: "none",
    idempotency: "none",
    effects: readOnlyClosed,
    errors: ["FORBIDDEN", "VALIDATION_ERROR", "SERVICE_UNAVAILABLE", "INTERNAL_SERVER_ERROR"],
  }),
] as const satisfies readonly ApiRouteContract[];
