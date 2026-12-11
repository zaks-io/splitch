import {
  type Condition,
  ConditionSchema,
  type ResolvedTargetingRule,
  ResolvedTargetingRuleSchema,
  type TargetingRule,
} from "@splitch/contracts";
import { appScope, type Repository } from "@splitch/db";

export type TargetingRuleResolution =
  | { ok: true; rules: ResolvedTargetingRule[] }
  | { ok: false; missingSegmentIds: string[] };

export class SegmentNotFoundError extends Error {
  readonly missingSegmentIds: string[];

  constructor(missingSegmentIds: string[]) {
    super(`Targeting Rule references missing Segment(s): ${missingSegmentIds.join(", ")}`);
    this.name = "SegmentNotFoundError";
    this.missingSegmentIds = missingSegmentIds;
  }
}

export function requireResolvedTargetingRules(
  resolution: TargetingRuleResolution,
): ResolvedTargetingRule[] {
  if (!resolution.ok) throw new SegmentNotFoundError(resolution.missingSegmentIds);
  return resolution.rules;
}

/** Resolve authoring Segment references once, before any rule reaches KV or a Run. */
export async function resolveTargetingRules(
  repo: Repository,
  appId: string,
  rules: readonly TargetingRule[],
): Promise<TargetingRuleResolution> {
  const segments = await repo.flags.listSegmentsByIds(appScope(appId), referencedSegments(rules));
  return resolveTargetingRulesWithSegments(
    rules,
    new Map(segments.map((segment) => [segment.id, segment])),
  );
}

function referencedSegments(rules: readonly TargetingRule[]): string[] {
  return [...new Set(rules.flatMap((rule) => (rule.segmentId ? [rule.segmentId] : [])))];
}

export function resolveTargetingRulesWithSegments(
  rules: readonly TargetingRule[],
  byId: ReadonlyMap<string, { conditions: string }>,
  segmentConditionsOverride?: ReadonlyMap<string, readonly Condition[]>,
): TargetingRuleResolution {
  const missingSegmentIds = referencedSegments(rules).filter((id) => !byId.has(id));
  if (missingSegmentIds.length > 0) return { ok: false, missingSegmentIds };

  return {
    ok: true,
    rules: rules.map((rule) => {
      const segmentConditions = resolveRuleSegmentConditions(
        rule.segmentId,
        byId,
        segmentConditionsOverride,
      );
      return ResolvedTargetingRuleSchema.parse({
        id: rule.id,
        flagId: rule.flagId,
        priority: rule.priority,
        conditions: [...rule.conditions, ...segmentConditions],
        variantId: rule.variantId,
        ...(rule.percentageRollout !== undefined
          ? { percentageRollout: rule.percentageRollout }
          : {}),
      });
    }),
  };
}

function resolveRuleSegmentConditions(
  segmentId: string | undefined,
  byId: ReadonlyMap<string, { conditions: string }>,
  segmentConditionsOverride?: ReadonlyMap<string, readonly Condition[]>,
): Condition[] {
  if (!segmentId) return [];
  const override = segmentConditionsOverride?.get(segmentId);
  if (override !== undefined) return [...override];
  const segment = byId.get(segmentId);
  if (!segment) throw new Error("Targeting Rule Segment disappeared during resolution");
  return ConditionSchema.array().parse(JSON.parse(segment.conditions));
}
