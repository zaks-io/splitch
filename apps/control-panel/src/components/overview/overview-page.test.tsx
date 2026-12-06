import { describe, expect, it } from "vitest";
import {
  renderOverview as render,
  SCOPE_HREF,
} from "#components/overview/overview-page-test-fixtures";

describe("Overview page", () => {
  it("shows the calm state only when every section was read and is empty", () => {
    const html = render({});

    expect(html).toContain("Nothing needs your attention");
    // The calm state still points at the next thing to make (screen-inventory.md).
    expect(html).toContain(`href="${SCOPE_HREF}/flags"`);
    expect(html).toContain("Create a Flag");
    expect(html).toContain(`href="${SCOPE_HREF}/experiments"`);
    expect(html).toContain("Create an Experiment");
  });

  it("never shows the calm state for a running Experiment with no Analysis result", () => {
    const html = render({
      experiments: {
        status: "ok",
        needingDecision: [],
        failing: [],
        noData: [{ id: "exp_fresh", name: "Fresh checkout", runId: "run_fresh" }],
      },
    });

    expect(html).not.toContain("Nothing needs your attention");
    expect(html).toContain("Experiments with no results yet");
    expect(html).toContain("Fresh checkout");
  });

  it("makes calm Temporary Environment Experiment creation unavailable and outside keyboard focus", () => {
    const html = render({}, true);

    expect(html).toContain("Nothing needs your attention");
    expect(html).toContain(`href="${SCOPE_HREF}/flags"`);
    expect(html).toContain("Create a Flag");
    expect(html).not.toContain("run an Experiment");
    expect(html).toContain(
      "Experiment creation is unavailable because a Temporary Environment cannot host Experiments.",
    );
    expect(html).toMatch(
      /<button[^>]*disabled=""[^>]*aria-describedby="temporary-overview-experiments-reason"[^>]*>Create an Experiment<\/button>/,
    );
    expect(html).toContain('id="temporary-overview-experiments-reason"');
    expect(html).not.toContain(`href="${SCOPE_HREF}/experiments`);
  });

  it("never shows the calm state when a section could not be read", () => {
    const html = render({
      experiments: { status: "unavailable", reason: "analysis_unavailable", retryable: true },
    });

    expect(html).not.toContain("Nothing needs your attention");
    expect(html).toContain("Experiment attention is unknown");
    expect(html).toContain("Retry");
  });

  it("does not offer a retry for a fault no retry repairs", () => {
    const html = render({
      experiments: { status: "unavailable", reason: "experiment_integrity", retryable: false },
    });

    expect(html).toContain("Refreshing will not clear this");
    expect(html).not.toContain(">Retry<");
  });

  it("does not offer a retry when the read budget is blown", () => {
    const html = render({
      experiments: { status: "unavailable", reason: "read_budget_exceeded", retryable: false },
    });

    expect(html).toContain("Refreshing will not clear this");
    expect(html).not.toContain(">Retry<");
  });

  it("links each Experiment needing a decision to its Run results", () => {
    const html = render({
      experiments: {
        status: "ok",
        needingDecision: [
          {
            id: "exp_checkout",
            name: "Checkout redesign",
            runId: "run_live",
            reasons: ["significance_reached", "horizon_reached"],
          },
        ],
        failing: [],
        noData: [],
      },
    });

    expect(html).toContain(`href="${SCOPE_HREF}/experiments/exp_checkout/results"`);
    expect(html).toContain("Significance reached");
    expect(html).toContain("Horizon reached");
  });

  it("names every failure reason on a failing Run", () => {
    const html = render({
      experiments: {
        status: "ok",
        needingDecision: [],
        noData: [],
        failing: [
          {
            id: "exp_search",
            name: "Search ranking",
            runId: "run_search",
            reasons: ["srm_firing", "multiple_assignment_quarantine"],
          },
        ],
      },
    });

    expect(html).toContain("SRM firing");
    expect(html).toContain("Multiple assignment");
  });

  it("links a recorded Flag change to Flags without inventing actor or enabled state", () => {
    const html = render({
      flagConfiguration: {
        windowDays: 7,
        changedCount: 1,
        readTruncated: false,
        readLimit: 50,
        recentlyChanged: [
          {
            flagId: "flag_checkout",
            flagKey: "checkout-redesign",
            seq: 1,
            action: "updated",
            targetType: "flag_config",
            actorRef: null,
            actorVia: null,
            changedAt: "2026-07-19T10:00:00.000Z",
          },
        ],
      },
    });

    expect(html).toContain(`href="${SCOPE_HREF}/flags"`);
    expect(html).toContain("Recorded in the Flag change log");
    expect(html).toContain(">Updated<");
    expect(html).not.toContain("Who made each change is not recorded yet");
    expect(html).not.toContain(">Enabled<");
    expect(html).not.toContain(">Disabled<");
    // The machine-readable value stays exact; the visible one is UTC, because a
    // locale- or clock-relative label would disagree between server and client.
    expect(html).toContain('dateTime="2026-07-19T10:00:00.000Z"');
    expect(html).toContain("19 Jul 2026, 10:00 UTC");
  });

  it("renders the Environment policy posture per write", () => {
    const html = render({});

    // ADR-0029: the kill switch is never gated, so this row is about turning a
    // Flag on. Labelling it "enable / disable" would misread as a gated kill switch.
    expect(html).toContain("Enabled state (turn on)");
    expect(html).not.toContain("Enable / disable a Flag");
    expect(html).toContain("Start an Experiment Run");
    expect(html).toContain(`href="${SCOPE_HREF}/settings"`);
  });
});

it("shows partial attention alongside known failures and offers a retry only for retryable Runs", () => {
  const ref = { id: "checkout/v2", name: "Checkout redesign", runId: "run_blocked" };
  const failed = render({
    experiments: {
      status: "ok",
      needingDecision: [],
      noData: [],
      failing: [{ ...ref, id: "exp_known", name: "Known failure", reasons: ["srm_firing"] }],
      unavailableRuns: [{ ...ref, reason: "invalid_analysis_inputs", retryable: false }],
    },
  });
  expect(failed).toContain("Attention is unknown for 1 Run.");
  expect(failed).toContain("Known failure");
  expect(failed).toContain("Checkout redesign");
  expect(failed).toContain("Invalid Analysis inputs");
  expect(failed).toContain(`href="${SCOPE_HREF}/experiments/checkout%2Fv2/results"`);
  expect(failed).not.toContain("Nothing needs your attention");
  expect(failed).not.toContain(">Retry<");

  const retryable = render({
    experiments: {
      status: "ok",
      needingDecision: [],
      failing: [],
      noData: [],
      unavailableRuns: [{ ...ref, reason: "stale", retryable: true }],
    },
  });
  expect(retryable).toContain("Summary is being refreshed");
  expect(retryable).toContain(">Retry<");
  expect(retryable).not.toContain("No running Experiment is failing.");
});
