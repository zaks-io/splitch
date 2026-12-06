import assert from "node:assert/strict";
import { evaluationUsageReport } from "../load/evaluation-usage-report.mjs";
import { output } from "./tinybird-process.mjs";

const organizationId = "org_usage_flush_proof";

export async function proveEvaluationUsageFlush(cwd, shiftMs) {
  const raw = await output(
    "tb",
    [
      "--no-version-warning",
      "--output",
      "json",
      "sql",
      `SELECT count() AS rows, sum(evaluation_count) AS evaluations
      FROM raw_evaluations WHERE organization_id = '${organizationId}'`,
    ],
    cwd,
  );
  const [physical] = JSON.parse(raw).data;
  assert.equal(Number(physical.rows), 5);
  assert.equal(Number(physical.evaluations), 100);

  const billing = await output(
    "tb",
    [
      "--no-version-warning",
      "endpoint",
      "data",
      "analysis_evaluation_usage",
      "--format",
      "json",
      "--organization_id",
      organizationId,
      "--period_start",
      shifted("2026-07-01T00:00:00Z"),
      "--period_end",
      shifted("2026-08-01T00:00:00Z"),
    ],
    cwd,
  );
  const { data } = JSON.parse(billing);
  assert.deepEqual(
    data.map((row) => [row.flag_key, row.batch_mode, Number(row.evaluations)]),
    [
      ["*", "batch", 31],
      ["checkout", "single", 21],
    ],
  );
  const flushed = data.reduce((sum, row) => sum + Number(row.evaluations), 0);
  const report = evaluationUsageReport(52, flushed);
  console.log(
    `✓ analysis_evaluation_usage: 5 physical rows totaling 100, ${JSON.stringify(report)}`,
  );

  function shifted(timestamp) {
    return new Date(shiftMs(Date.parse(timestamp)))
      .toISOString()
      .replace("T", " ")
      .replace("Z", "");
  }
}
