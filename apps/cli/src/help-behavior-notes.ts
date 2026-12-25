import { KILL_SWITCH_OFF_EXEMPTION } from "@splitch/sdk/control-plane";
import type { CliCommandDefinition } from "./command-registry.js";

/**
 * Operator-facing freeze announcements that the route summary alone does not
 * make obvious (SPL-307). Keep these short: the CLI also prints a live notice
 * after Start and after a staged Targeting Rule edit under a live Run.
 *
 * Wire field names belong here once (payload landmarks), not in route summaries
 * or MCP tool descriptions.
 */
export function operationBehaviorNotes(command: CliCommandDefinition): string[] {
  if (command.kind === "env_policy_get" || command.kind === "env_policy_set") {
    return [KILL_SWITCH_OFF_EXEMPTION];
  }
  if (command.operationId === "experiments_start") {
    return [
      "Start freezes the Experiment draft Targeting Rules into the new Run; the response field frozenTargetingRules is that snapshot (same as run.targetingRules).",
      "An empty frozen set means all Entities are eligible via allocation; Flag Configuration targeting rules do not apply while the Run is live.",
      "A successful Start may include optional next (tool experiment_results_get, earliestAt from the frozen planned duration, target_n in args).",
      "Without --json, the CLI prints a frozen-targeting summary and any next hint to stderr.",
    ];
  }
  if (
    command.operationId === "flag_config_update" ||
    command.operationId === "flags_promote" ||
    command.operationId === "runs_conclude"
  ) {
    return [
      "A successful write may include optional next naming the registered tool to call next (omitted when not determinable).",
      "Without --json, the CLI prints any next hint to stderr; MCP returns next in structuredContent.",
    ];
  }
  if (command.operationId === "experiments_update") {
    return [
      "While a Run is live, assignment fields (including Targeting Rules) require stageForNextRun and write only the next-Run draft.",
      "A successful staged Targeting Rule edit returns liveRunUnaffected naming the Run evaluation still uses.",
      "Without --json, the CLI prints that the live Run is unaffected.",
    ];
  }
  if (command.kind === "flag_targeting_rules_add") {
    return [
      "Builds one equality Targeting Rule (id, Variant name, schema) and appends it via flag-targeting-rules replace.",
      "Repeat --when to AND Conditions. Each value is a string (evaluation uses Object.is); shell quoting cannot change the type. Number or boolean Conditions require flag-targeting-rules replace --body-json.",
      "For Segments, non-equality operators, OR groups, reordering, or removal, use flag-targeting-rules replace.",
      "Read-modify-write is last-write-wins: a concurrent replace can overwrite this append. The replace endpoint has no version guard.",
      "While a Run is live on this Flag, the write is refused with RUN_FROZEN (end the Run first).",
    ];
  }
  if (command.operationId === "flag_targeting_rules_replace") {
    return [
      "Raw full-replace of this Environment's ordered Targeting Rule list. For the common equality case, use flag-targeting-rules add --when attr=value --serve <variant>.",
      "Read-modify-write is last-write-wins: send the complete list, or a concurrent writer drops rules you omitted. The replace endpoint has no version guard.",
      "While a Run is live on this Flag, replace is refused with RUN_FROZEN (end the Run first).",
      "A live Run evaluates its own frozen Targeting Rule snapshot, not this Flag Configuration list.",
    ];
  }
  switch (command.operationId) {
    case "metrics_create":
      return [
        "Use a published metric Event Definition in the selected App. Count and Revenue need a number field on its current version.",
        "Ratio needs two distinct Metrics from that App. Neither operand can be Ratio or Retention.",
        "Retention needs a nonnegative start and a later end, both in milliseconds.",
      ];
    case "flags_delete":
    case "flag_variants_delete":
      return deleteWithoutConfirmNotes();
    default:
      return [];
  }
}

/**
 * DELETE carries no body, so --confirm cannot send an inline review. Silence
 * used to read as an oversight (SPL-455); name the two-step path instead.
 * Invocations are the registered command paths and flags — not invented ones.
 */
function deleteWithoutConfirmNotes(): string[] {
  return [
    "This DELETE route does not accept --confirm (DELETE carries no request body).",
    "Review a pending Approval Request, then apply it:",
    "splitch approval-requests list",
    'splitch approval-request-reviews create <id> --body-json \'{"action":"approve_and_apply"}\'',
  ];
}
