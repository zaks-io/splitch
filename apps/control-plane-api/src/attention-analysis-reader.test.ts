import { DELEGATED_IDENTITY_HEADER } from "@splitch/worker-runtime";
import { describe, expect, it, vi } from "vitest";
import {
  AnalysisAttentionUnavailableError,
  createRunAttentionReader,
} from "./attention-analysis-reader";
import { ExperimentIntegrityError } from "./attention-rollup-errors";
import { readySummary } from "./attention-rollup-fixture";

const APP = "app_first";
const RUN = { environmentId: "env_first", experimentId: "exp_first", runId: "run_first" };
const ACTOR = "actor_1";

describe("Analysis Run attention batch reader", () => {
  it("sends only the authorized App, actor and requested Run references", async () => {
    const fetch = vi.fn(async (_request: Request) =>
      Response.json({
        appId: APP,
        items: [{ run: RUN, reading: readySummary({ srm: true }) }],
      }),
    );
    const reader = createRunAttentionReader({ fetch });
    await expect(reader.read(APP, [RUN], ACTOR)).resolves.toEqual([readySummary({ srm: true })]);
    const request = fetch.mock.calls[0]?.[0];
    if (!request) throw new Error("Missing Analysis batch request");
    expect(request.url).toBe(
      `https://delegated.splitch.internal/internal/apps/${APP}/run-attention`,
    );
    expect(request.method).toBe("POST");
    expect(request.headers.get("authorization")).toBeNull();
    const identity = request.headers.get(DELEGATED_IDENTITY_HEADER);
    if (!identity) throw new Error("Missing delegated identity");
    expect(JSON.parse(identity)).toEqual({
      operation: "analysis_run_attention_batch",
      actorId: ACTOR,
      appId: APP,
      orgId: null,
      environmentId: null,
    });
    await expect(request.json()).resolves.toEqual({ runs: [RUN] });
  });

  it("blocks retained analytics reads during App reset", async () => {
    const fetch = vi.fn();
    const assertAppIdentityTrafficAllowed = vi.fn(async () => {
      throw new Error("reset in progress");
    });
    const reader = createRunAttentionReader({ fetch }, undefined, {
      assertAppIdentityTrafficAllowed,
    });
    await expect(reader.read(APP, [RUN], ACTOR)).rejects.toBeInstanceOf(
      AnalysisAttentionUnavailableError,
    );
    expect(assertAppIdentityTrafficAllowed).toHaveBeenCalledWith(APP);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("aborts a stalled binding call", async () => {
    const reader = createRunAttentionReader(
      {
        fetch: async (request) =>
          new Promise((_resolve, reject) => {
            request.signal.addEventListener("abort", () => reject(request.signal.reason));
          }),
      },
      10,
    );
    await expect(reader.read(APP, [RUN], ACTOR)).rejects.toBeInstanceOf(
      AnalysisAttentionUnavailableError,
    );
  });

  it.each(["missing", "stale"] as const)("retains typed %s in the batch", async (reason) => {
    const reader = createRunAttentionReader({
      fetch: async () =>
        Response.json({
          appId: APP,
          items: [{ run: RUN, reading: { state: "unavailable", reason, retryable: true } }],
        }),
    });
    await expect(reader.read(APP, [RUN], ACTOR)).resolves.toEqual([
      { state: "unavailable", reason, retryable: true },
    ]);
  });

  it.each([
    { appId: "app_other", items: [{ run: RUN, reading: readySummary() }] },
    { appId: APP, items: [{ run: { ...RUN, runId: "run_elsewhere" }, reading: readySummary() }] },
    { appId: APP, items: [] },
  ])("refuses a mislabelled or incomplete batch", async (body) => {
    const reader = createRunAttentionReader({ fetch: async () => Response.json(body) });
    await expect(reader.read(APP, [RUN], ACTOR)).rejects.toBeInstanceOf(ExperimentIntegrityError);
  });
});
