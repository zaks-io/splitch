import { describe, expect, it } from "vitest";
import { makeEntityMetricPrivacyStoreFixture } from "./entity-metric-privacy-store-test-fixture";

const drain = "/drain-local-legacy-evaluations";
const inventoryPrefix = "privacy:app-evaluation:";
const identity = (index: number) => index.toString(16).padStart(64, "0");

describe("legacy Evaluation inventory page", () => {
  it("resumes after an interrupted page and retains the unresolved commit for reset", async () => {
    const fixture = makeEntityMetricPrivacyStoreFixture("local");
    for (let index = 0; index < 105; index += 1) {
      await fixture.post("/register-app-evaluation", {
        appId: "app_1",
        identityVersion: "app-v1",
        commitIdentity: identity(index),
      });
    }
    const pending = identity(6);
    let interrupted = false;
    fixture.evaluationOutbox.pruneExpired.mockImplementation(async (commitIdentity) => {
      if (!interrupted && commitIdentity === identity(2)) {
        interrupted = true;
        throw new Error("interrupted page");
      }
      return commitIdentity !== pending;
    });

    await expect(fixture.post(drain, {})).rejects.toThrow("interrupted page");
    fixture.restart();
    const cursor = `${inventoryPrefix}${identity(101)}`;
    await expect(fixture.post(drain, {})).resolves.toEqual({
      scanned: 100,
      removed: 99,
      nextAfter: cursor,
    });
    await expect(fixture.post(drain, { after: cursor })).resolves.toEqual({
      scanned: 3,
      removed: 3,
      nextAfter: null,
    });
    await expect(
      fixture.post("/reset-app", {
        appId: "app_1",
        resetId: "reset_after_drain_test",
        currentVersion: "app-v1",
      }),
    ).resolves.toEqual({ proof: "event-delivery:entities=0;evaluation_commits=1" });
    expect(fixture.evaluationOutbox.privacyDeleteAll).toHaveBeenCalledExactlyOnceWith(pending);
  });

  it("exposes no drain on a hosted target", async () => {
    const fixture = makeEntityMetricPrivacyStoreFixture();
    expect((await fixture.request(drain, {})).status).toBe(404);
    expect(fixture.evaluationOutbox.pruneExpired).not.toHaveBeenCalled();
  });
});
