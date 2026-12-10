/**
 * Human-readable notices for operations whose JSON body alone does not make a
 * state transition obvious (SPL-307). Printed to stderr so `--json` stdout stays
 * machine-parseable when the caller asks for it — but when `--json` is off these
 * lines appear without requiring the operator to dig through the payload.
 */

import type { CliIo } from "./execute-types.js";

interface TargetingRuleSummary {
  readonly id?: string;
  readonly priority?: number;
  readonly conditions?: unknown[];
}

export function emitOperationNotices(
  operationId: string,
  payload: unknown,
  asJson: boolean,
  io: CliIo,
): void {
  if (
    operationId === "principal_flags_list" &&
    isObject(payload) &&
    payload.readTruncated === true &&
    !asJson
  ) {
    io.error("Flag list is incomplete. Narrow it with --app <app>.");
    return;
  }
  if (asJson) return;
  if (operationId === "experiments_start") {
    emitStartNotices(payload, io);
  } else if (operationId === "experiments_update") {
    emitUpdateNotices(payload, io);
  }
  emitNextNotice(payload, io);
}

function emitNextNotice(payload: unknown, io: CliIo): void {
  if (!isObject(payload) || !isObject(payload.next)) return;
  const tool = typeof payload.next.tool === "string" ? payload.next.tool : null;
  const reason = typeof payload.next.reason === "string" ? payload.next.reason : null;
  if (tool === null || reason === null) return;
  const earliest =
    typeof payload.next.earliestAt === "string" ? ` (earliest ${payload.next.earliestAt})` : "";
  io.error(`Next: ${tool}${earliest} — ${reason}`);
}

function emitStartNotices(payload: unknown, io: CliIo): void {
  if (!isObject(payload) || !isObject(payload.run)) return;
  const runId = typeof payload.run.id === "string" ? payload.run.id : "unknown";
  const rules = targetingRulesFrom(payload.frozenTargetingRules ?? payload.run.targetingRules);
  io.error(formatFrozenTargetingNotice(runId, rules));
}

function emitUpdateNotices(payload: unknown, io: CliIo): void {
  if (!isObject(payload)) return;
  const runSnapshotShipped =
    typeof payload.runSnapshotShipped === "boolean" ? payload.runSnapshotShipped : undefined;
  if (isObject(payload.liveRunUnaffected)) {
    const runId =
      typeof payload.liveRunUnaffected.runId === "string"
        ? payload.liveRunUnaffected.runId
        : "unknown";
    const frozen = targetingRulesFrom(payload.liveRunUnaffected.frozenTargetingRules);
    io.error(formatLiveRunUpdateSummary(runId, runSnapshotShipped));
    io.error(formatFrozenTargetingNotice(runId, frozen));
    return;
  }
  if (runSnapshotShipped === false) {
    io.error(
      "Measurement edit saved, but the updated Run Snapshot failed to ship to Tinybird; retry the measurement update so Results reflect the new configuration.",
    );
  }
}

function formatLiveRunUpdateSummary(
  runId: string,
  runSnapshotShipped: boolean | undefined,
): string {
  if (runSnapshotShipped === true) {
    return `Live Run ${runId} assignment is unaffected (staged for the next Run); measurement changes recomputed on the live Run.`;
  }
  if (runSnapshotShipped === false) {
    return (
      `Live Run ${runId} assignment is unaffected (staged for the next Run), ` +
      "but the updated measurement Run Snapshot failed to ship to Tinybird; retry the measurement update so Results reflect the new configuration."
    );
  }
  return `Live Run ${runId} is unaffected; this edit staged the next-Run draft only.`;
}

export function formatFrozenTargetingNotice(
  runId: string,
  rules: readonly TargetingRuleSummary[],
): string {
  if (rules.length === 0) {
    return (
      `Frozen targeting rules for ${runId}: (none; all Entities eligible via allocation; ` +
      "Flag Configuration targeting rules do not apply while this Run is live)"
    );
  }
  const summary = rules
    .map((rule) => {
      const id = typeof rule.id === "string" ? rule.id : "rule";
      const priority = typeof rule.priority === "number" ? rule.priority : "?";
      const conditions = Array.isArray(rule.conditions) ? rule.conditions.length : 0;
      return `${id}@${priority}(${conditions} condition${conditions === 1 ? "" : "s"})`;
    })
    .join(", ");
  return `Frozen targeting rules for ${runId}: ${summary}`;
}

function targetingRulesFrom(value: unknown): TargetingRuleSummary[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is TargetingRuleSummary => isObject(item));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
