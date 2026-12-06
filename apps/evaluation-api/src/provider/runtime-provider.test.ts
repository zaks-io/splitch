import { describe, expect, it, vi } from "vitest";
import type { EvaluationApiEnv } from "../env";
import { runtimeProvider } from "./runtime-provider";

describe("runtimeProvider", () => {
  it("fails loud when the Config Store DO binding is missing", () => {
    const env = { CONFIG_STORE: {} as KVNamespace } as EvaluationApiEnv;
    expect(() => runtimeProvider(env, vi.fn(), { enterSpan: vi.fn() })).toThrow(
      /CONFIG_STORE_WRITER is required/u,
    );
  });
});
