import { describe, expect, it } from "vitest";
import { RecordingPerformanceSpanRecorder } from "./performance-span-test-fixture";
import { CLIENT_KEY, evaluateAllRouteInit, makeSdkRouteHarness } from "./sdk-route-test-fixtures";

describe("POST /api/sdk/evaluate-all: usage without commit RPC", () => {
  it("records identity and resolution spans without request attributes", async () => {
    const spans = new RecordingPerformanceSpanRecorder();
    const { app } = await makeSdkRouteHarness({ spans });

    const response = await app.request("/api/sdk/evaluate-all", evaluateAllRouteInit(CLIENT_KEY));

    expect(response.status).toBe(200);
    expect(spans.records).toEqual([
      {
        descriptor: { name: "Evaluate-all identity admission", op: "auth" },
        attributes: {},
      },
      {
        descriptor: { name: "Evaluate-all resolution", op: "function" },
        attributes: {},
      },
    ]);
  });
});
