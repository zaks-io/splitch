import type { EvaluateAllResponse } from "@splitch/contracts";
import type { RecordEvaluationUsage } from "./evaluation-usage-counter";

export function recordEvaluateAllUsage(
  body: EvaluateAllResponse,
  scope: Parameters<RecordEvaluationUsage>[0],
  admission: Parameters<RecordEvaluationUsage>[1],
  request: Request,
  recordUsage: RecordEvaluationUsage,
): void {
  const evaluationCount = Object.keys(body.evaluations).length;
  if (evaluationCount > 0) {
    recordUsage(scope, admission, request, {
      flagKey: "*",
      evaluationCount,
      isBatch: true,
      hasExposure: false,
    });
  }
}
