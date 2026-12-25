import { type McpPromptPlan, message, promptDescription, toolMessage } from "./mcp-prompt-types";

export function onboardNewAppPlan(orgId: string, appName: string): McpPromptPlan {
  const operationIds = [
    "apps_create",
    "context_use",
    "client_key_get",
    "flags_create",
    "flag_config_update",
    "experiments_create",
    "experiments_start",
    "flags_test_eval",
    "experiment_results_get",
  ] as const;
  return {
    description: promptDescription("onboard_new_app"),
    operationIds,
    messages: [
      message(
        "user",
        `Onboard a new App named ${JSON.stringify(appName)} in Organization ${orgId}. Execute only the tools named below, in order. This plan never mutates by itself.`,
      ),
      toolMessage(
        "apps_create",
        `Create the App under orgId=${orgId} with name=${JSON.stringify(appName)}. The Worker provisions dev and prod Environments.`,
      ),
      toolMessage(
        "context_use",
        "Select the newly provisioned dev Environment (`appId` + `environmentId` from apps_create).",
      ),
      toolMessage(
        "client_key_get",
        "Fetch the Client Key for the active App — the credential customer code will hold.",
      ),
      toolMessage(
        "flags_create",
        "Create an initial Flag in the active App so wiring can be confirmed.",
      ),
      toolMessage(
        "flag_config_update",
        "Enable the Flag and make its Variants available in the dev Environment.",
      ),
      toolMessage(
        "experiments_create",
        "Create the smallest Experiment draft around the Flag: metrics=[], explicit `allocation`, Targeting Key field and type.",
      ),
      toolMessage(
        "experiments_start",
        "Start the first Run with a caller-stable `idempotency_key`. Do not create an Approval Request unless Environment Policy requires it.",
      ),
      toolMessage(
        "flags_test_eval",
        "Use the Flag key returned by flags_create to confirm the live Run resolves. A test evaluation records no Exposure. Customer code then evaluates once through the SDK and retries with the same idempotency key.",
      ),
      toolMessage(
        "experiment_results_get",
        "After the SDK Evaluation, poll until deduped Exposure counts total exactly one, multiple_count is zero, and __multiple__ is absent.",
      ),
      message(
        "assistant",
        "If this session authenticated via the anonymous door, tell the human to claim the demo Organization before demoExpiresAt (see splitch://active-context). Onboarding is complete only after experiment_results_get observes the first real, deduplicated Exposure.",
      ),
    ],
  };
}

export function shipAFlagPlan(flagKey: string, variants: string): McpPromptPlan {
  const operationIds = ["flags_create", "flags_promote", "flags_test_eval"] as const;
  return {
    description: promptDescription("ship_a_flag"),
    operationIds,
    messages: [
      message(
        "user",
        `Ship Flag key=${JSON.stringify(flagKey)} with variants=${JSON.stringify(variants)}. Execute only the tools named below, in order.`,
      ),
      toolMessage(
        "flags_create",
        `Create the Flag at App scope with key=${JSON.stringify(flagKey)} and variants=${JSON.stringify(variants)}.`,
      ),
      toolMessage("flags_promote", "Promote Variant availability into the active Environment."),
      toolMessage(
        "flags_test_eval",
        `Use flagKey=${JSON.stringify(flagKey)} to confirm the rule set resolves in the active Environment (one-call confidence, no Exposure).`,
      ),
    ],
  };
}

export function runAnExperimentPlan(
  flagId: string,
  variants: string,
  allocation: string,
): McpPromptPlan {
  const operationIds = [
    "flags_get",
    "experiments_create",
    "experiments_start",
    "flags_test_eval",
    "experiment_results_get",
  ] as const;
  return {
    description: promptDescription("run_an_experiment"),
    operationIds,
    messages: [
      message(
        "user",
        `Run an Experiment on Flag ${JSON.stringify(flagId)} in the active App and Environment. Expected Variant names: ${JSON.stringify(variants)}. Requested percentages: ${JSON.stringify(allocation)}. Use only the tools below, in order. Replace example values with the actual scope and inputs. Ask for missing details before writing.`,
      ),
      toolMessage(
        "flags_get",
        `Get flagId=${JSON.stringify(flagId)}. Keep the Flag key for test evaluation. Stop before writing if the Flag is disabled in the active Environment or you cannot verify its Flag Configuration. Check the requested names against the returned Variants and their availability in that Environment. Stop on a mismatch.`,
      ),
      toolMessage(
        "experiments_create",
        "Use the agreed Experiment `name` and a `key` unique in this Environment. Use the Evaluation Context field for `targetingKey` and the lowercase Entity type for `targetingKeyType`. Set `metrics` to an array of Metric references, empty for a wiring check. For `allocation`, map verified Variant names (including the Default Variant) to numbers from 0 to 100 totaling 100. Pair ordered percentages with the requested names in order. Stop if the mapping is ambiguous or invalid.",
        {
          appId: "app_example",
          environmentId: "env_example",
          flagId,
          name: "Checkout layout",
          key: "checkout-layout",
          targetingKey: "userId",
          targetingKeyType: "user",
          metrics: [],
          allocation: { control: 50, treatment: 50 },
          confidenceLevel: 0.95,
          guardrailMetrics: [],
          conversionWindowMs: 0,
          dimensions: [],
        },
      ),
      toolMessage(
        "experiments_start",
        'Set `experimentId` to the id returned by experiments_create. Use a unique `idempotency_key` and reuse it on retries. Under Environment Policy "allow", omit `review`. Only under "confirm" and with explicit authorization, add review: { action: "approve_and_apply" }. If Policy requires a separate approver, omit `review` and never self-review. On APPROVAL_REVIEW_REQUIRED, stop and route the existing Approval Request to an authorized reviewer. Do not repeat Start.',
        {
          appId: "app_example",
          environmentId: "env_example",
          experimentId: "exp_example",
          idempotency_key: "start-checkout-1",
        },
      ),
      toolMessage(
        "flags_test_eval",
        "Use the Flag key returned by flags_get and a test Entity of the chosen type. Require liveRunId to equal the Run id returned by experiments_start. Stop on an identity mismatch.",
        {
          appId: "app_example",
          environmentId: "env_example",
          flagKey: "checkout",
          evaluationContext: { targetingKey: "test-user-1", idType: "user", attributes: {} },
        },
      ),
      toolMessage(
        "experiment_results_get",
        "Poll results using `experimentId` from Create and `runId` from Start.",
      ),
    ],
  };
}

export function endARunPlan(runId: string, experimentId: string): McpPromptPlan {
  const operationIds = ["experiments_get", "flags_get", "flags_test_eval", "runs_end"] as const;
  return {
    description: promptDescription("end_a_run"),
    operationIds,
    messages: [
      message(
        "user",
        `End Run runId=${runId} owned by experimentId=${experimentId}. Execute only the tools named below, in order.`,
      ),
      toolMessage(
        "experiments_get",
        `Get experimentId=${experimentId} and retain its returned flagId.`,
      ),
      toolMessage("flags_get", "Get the Experiment's returned `flagId` and retain the Flag key."),
      toolMessage(
        "flags_test_eval",
        `Use the Flag key returned by flags_get. Require liveRunId to equal ${runId}; stop with an identity-mismatch error instead of Ending if it differs.`,
      ),
      toolMessage("runs_end", `End the Run runId=${runId}.`),
      message(
        "assistant",
        "Confirm the Run is no longer running (RUN_NOT_RUNNING is the expected state for further running-only ops).",
      ),
    ],
  };
}

export function diagnoseSetupPlan(flagKey: string): McpPromptPlan {
  const operationIds = ["client_key_get", "flags_test_eval"] as const;
  return {
    description: promptDescription("diagnose_setup"),
    operationIds,
    messages: [
      message(
        "user",
        "Diagnose whether the active session is wired for Flag evaluation. Execute only the tools named below, in order.",
      ),
      message(
        "assistant",
        "Read splitch://active-context to resolve the active App, Environment, and source (session). Do not invent scope.",
      ),
      toolMessage("client_key_get", "Fetch the Client Key for the active App."),
      toolMessage(
        "flags_test_eval",
        `Use flagKey=${JSON.stringify(flagKey)} to confirm the known Flag resolves in the active Environment. Report what is and is not wired.`,
      ),
    ],
  };
}
