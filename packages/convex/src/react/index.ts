"use client";

import type { FunctionReference } from "convex/server";
import { useQuery } from "convex/react";
import type { Value } from "convex/values";
import type {
  LocalResolutionDetails as ResolutionDetails,
  VariantValue,
} from "@splitch/sdk/local-evaluation";

export type ConvexVariantValue = VariantValue & Value;

export type SplitchReactQueryArgs = Record<string, Value> & {
  readonly flagKey: string;
  readonly defaultValue: ConvexVariantValue;
};

export type SplitchReactQuery = FunctionReference<
  "query",
  "public",
  SplitchReactQueryArgs,
  ResolutionDetails
>;

export interface SplitchReactBindings {
  useFlag(flagKey: string, defaultValue: ConvexVariantValue): VariantValue | undefined;
  useFlagDetails(flagKey: string, defaultValue: ConvexVariantValue): ResolutionDetails | undefined;
}

export function createSplitchReact(query: SplitchReactQuery): SplitchReactBindings {
  // biome-ignore lint/correctness/noComponentHookFactories: consumers call this factory once at module scope to bind the hooks to their query.
  function useFlagDetails(
    flagKey: string,
    defaultValue: ConvexVariantValue,
  ): ResolutionDetails | undefined {
    return useQuery(query, { flagKey, defaultValue });
  }

  // biome-ignore lint/correctness/noComponentHookFactories: bound by the same module-scope factory call as useFlagDetails.
  function useFlag(flagKey: string, defaultValue: ConvexVariantValue): VariantValue | undefined {
    return useFlagDetails(flagKey, defaultValue)?.value;
  }

  return { useFlag, useFlagDetails };
}
