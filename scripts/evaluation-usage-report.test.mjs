import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluationUsageReport } from "./load/evaluation-usage-report.mjs";

test("the load report exposes matching counts, lost Evaluations, and overcounts", () => {
  assert.deepEqual(evaluationUsageReport(52, 52), {
    servedEvaluations: 52,
    flushedEvaluations: 52,
    unflushedEvaluations: 0,
  });
  assert.equal(evaluationUsageReport(52, 50).unflushedEvaluations, 2);
  assert.equal(evaluationUsageReport(52, 54).unflushedEvaluations, -2);
  assert.throws(() => evaluationUsageReport(52, undefined), /requires non-negative integer/);
});
