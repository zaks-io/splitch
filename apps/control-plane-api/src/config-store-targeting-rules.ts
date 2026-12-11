import type { ResolvedTargetingRule, TargetingRule } from "@splitch/contracts";
import { type EnvScope, envScope, type ReplaceTargetingRulesResult } from "@splitch/db";
import { requireWritableEnvironment } from "./config-store-expiry-fence";
import { targetingFreeze } from "./config-store-freeze";
import {
  type ConfigStoreRuntimeDeps,
  type FlagConfigWriteResult,
  missingRuleVariantNames,
  type ReplaceTargetingRulesInput,
  targetingRuleRows,
} from "./config-store-shared";
import { loadFlagConfigWriteContext, toTargetingRule } from "./config-store-snapshot-build";
import { assertEnvironmentSnapshotFits } from "./config-store-snapshot-size";
import { writeFlagConfigSnapshot } from "./config-store-snapshot-write";
import { normalizeTargetingRuleRollouts } from "./flag-config-rollout";
import { resolveTargetingRules } from "./targeting-rule-resolution";

/**
 * Persist uniqueness races stay typed. A missing row is caller-specific:
 * direct/Promotion writes treat it as FLAG_NOT_FOUND; an approved write must
 * not claim the Flag vanished when the Approval guard simply selected zero.
 */
export function targetingRulePersistFailure(
  result: Extract<ReplaceTargetingRulesResult, { ok: false }>,
  targetingRules: TargetingRule[],
  missingReason: "FLAG_NOT_FOUND" | "APPROVAL_NOT_APPLIED",
): Extract<FlagConfigWriteResult, { ok: false }> {
  switch (result.reason) {
    case "id_conflict":
      return { ok: false, reason: "TARGETING_RULE_ID_CONFLICT", targetingRules };
    case "missing_variant":
      return {
        ok: false,
        reason: "VARIANT_NOT_AVAILABLE",
        missingVariants: result.missingVariantIds,
      };
    case "not_found":
      return { ok: false, reason: missingReason };
    default: {
      const _exhaustive: never = result;
      return _exhaustive;
    }
  }
}

export async function replaceTargetingRules(
  deps: ConfigStoreRuntimeDeps,
  input: ReplaceTargetingRulesInput,
): Promise<FlagConfigWriteResult> {
  const frozen = await targetingFreeze(deps, input);
  if (frozen) return frozen;

  const scope = envScope(input.appId, input.environmentId);
  const [context, currentRows] = await Promise.all([
    loadFlagConfigWriteContext(deps.repo, scope, input.flagId),
    deps.repo.flags.listTargetingRules(scope, input.flagId),
  ]);
  if (!context) return { ok: false, reason: "FLAG_NOT_FOUND" };
  const currentTargetingRules = currentRows.map(toTargetingRule);
  const normalized = normalizeTargetingRuleRollouts(currentTargetingRules, input.targetingRules);
  if (!normalized.ok) {
    return {
      ok: false,
      reason: "TARGETING_RULE_SALT_REJECTED",
      callerSaltIndexes: normalized.callerSaltIndexes,
    };
  }

  const missingVariants = missingRuleVariantNames(
    normalized.targetingRules,
    context.variants,
    JSON.parse(context.config.availableVariantNames) as string[],
  );
  if (missingVariants.length > 0) {
    return { ok: false, reason: "VARIANT_NOT_AVAILABLE", missingVariants };
  }

  const resolved = await resolveTargetingRules(deps.repo, input.appId, normalized.targetingRules);
  if (!resolved.ok) {
    return {
      ok: false,
      reason: "SEGMENT_NOT_FOUND",
      missingSegmentIds: resolved.missingSegmentIds,
    };
  }

  return commitTargetingRules(deps, scope, {
    ...input,
    targetingRules: normalized.targetingRules,
    resolvedTargetingRules: resolved.rules,
  });
}

async function commitTargetingRules(
  deps: ConfigStoreRuntimeDeps,
  scope: EnvScope,
  input: ReplaceTargetingRulesInput & {
    targetingRules: TargetingRule[];
    resolvedTargetingRules: ResolvedTargetingRule[];
  },
): Promise<FlagConfigWriteResult> {
  const { approval, flagId } = input;
  const now = approval ? new Date(approval.reviewedAt) : (deps.now?.() ?? new Date());
  await requireWritableEnvironment(deps, scope);
  await assertEnvironmentSnapshotFits(
    deps.repo,
    scope,
    (snapshot) => ({
      ...snapshot,
      flags: snapshot.flags.map((flag) =>
        flag.id === flagId
          ? { ...flag, targetingRules: input.resolvedTargetingRules, updatedAt: now.toISOString() }
          : flag,
      ),
    }),
    { replaceFlagRules: { flagId, rules: input.resolvedTargetingRules } },
  );
  await deps.prepareEnvironmentSnapshot?.(scope);
  // The rule rewrite also bumps the owning Flag Configuration, so the actor lands
  // on `flag_configs` and the audit trigger can attribute the targeting change.
  const replaced = await deps.repo.flags.replaceTargetingRules(
    scope,
    flagId,
    targetingRuleRows(input.targetingRules, now),
    { updatedAt: now.toISOString(), updatedBy: input.actor.ref, updatedVia: input.actor.via },
    approval,
  );
  if (!replaced.ok) {
    return targetingRulePersistFailure(replaced, input.targetingRules, "FLAG_NOT_FOUND");
  }

  return writeFlagConfigSnapshot(deps, scope, flagId);
}
