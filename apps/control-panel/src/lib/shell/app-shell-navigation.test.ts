import { describe, expect, it } from "vitest";
import {
  appHomeHref,
  appSectionRegistry,
  deferredDestinationAt,
  environmentSwitchHref,
  type NavigationDestination,
  scopedHref,
  visibleAppSections,
} from "#lib/shell/app-shell-navigation";

const scope = { appSlug: "checkout-api", env: "dev", orgSlug: "acme-labs" };

describe("Deferred destination deep links", () => {
  /**
   * The live registry may have zero deferred entries. Matcher coverage below
   * uses a fixture destination so the class stays proven when every real
   * destination is shipped. The live-registry invariant still requires every
   * non-shipped entry to declare why it is hidden.
   */
  const deferredFixture: NavigationDestination = {
    label: "Deferred fixture",
    to: "/$orgSlug/$appSlug/$env/deferred-fixture",
    status: "deferred",
    hiddenBecause: "Fixture destination for deferredDestinationAt coverage.",
  };
  const fixtureRegistry: readonly NavigationDestination[] = [
    { label: "Overview", to: "/$orgSlug/$appSlug/$env", status: "shipped" },
    deferredFixture,
  ];

  it("explains why each hidden destination is hidden", () => {
    const registered: readonly NavigationDestination[] = appSectionRegistry;
    for (const destination of registered) {
      if (destination.status === "shipped") continue;
      expect(destination.hiddenBecause, `${destination.label} hidden reason`).toBeTruthy();
    }
  });

  it("matches a direct request for a deferred destination's href", () => {
    const href = scopedHref(scope, "deferred-fixture");
    expect(deferredDestinationAt(href, scope, fixtureRegistry)).toBe(deferredFixture);
  });

  it("never matches a shipped destination's href", () => {
    for (const destination of visibleAppSections) {
      const href = scopedHref(
        scope,
        destination.to.replace(/^\/\$orgSlug\/\$appSlug\/\$env\/?/, ""),
      );
      expect(deferredDestinationAt(href, scope), `${destination.label} (${href})`).toBeUndefined();
      expect(
        deferredDestinationAt(href, scope, fixtureRegistry),
        `${destination.label} fixture registry`,
      ).toBeUndefined();
    }
  });

  it("does not match an unrelated pathname", () => {
    expect(
      deferredDestinationAt("/acme-labs/checkout-api/dev/no-such-section", scope),
    ).toBeUndefined();
  });

  it("matches a descendant path of a deferred destination's href", () => {
    const href = scopedHref(scope, "deferred-fixture");
    const descendant = `${href}/child-resource/nested`;
    expect(deferredDestinationAt(descendant, scope, fixtureRegistry)).toBe(deferredFixture);
  });

  it("does not match a sibling path that only shares a prefix, not a path segment boundary", () => {
    const href = scopedHref(scope, "deferred-fixture");
    expect(deferredDestinationAt(`${href}-extra`, scope, fixtureRegistry)).toBeUndefined();
  });
});

describe("App shell navigation", () => {
  it("builds explicit App and Environment destinations", () => {
    expect(appHomeHref(scope)).toBe("/acme-labs/checkout-api");
    expect(scopedHref(scope)).toBe("/acme-labs/checkout-api/dev");
    expect(scopedHref({ ...scope, appSlug: "billing" })).toBe("/acme-labs/billing/dev");
  });

  it("preserves the section, query, and hash while switching Environment", () => {
    expect(
      environmentSwitchHref(
        "/acme-labs/checkout-api/dev/flags/flag_1?tab=rules#rollout",
        scope,
        "prod",
      ),
    ).toBe("/acme-labs/checkout-api/prod/flags/flag_1?tab=rules#rollout");
  });

  it("keeps the stable Experiment key but drops an Environment-specific Run", () => {
    expect(
      environmentSwitchHref(
        "/acme-labs/checkout-api/dev/experiments/~checkout-copy/runs/run_dev/results?metric=signup#lift",
        scope,
        "prod",
      ),
    ).toBe("/acme-labs/checkout-api/prod/experiments/~checkout-copy/results?metric=signup#lift");
  });

  it("fails closed to the next scope root when the current URL contradicts the scope", () => {
    expect(environmentSwitchHref("/wrong/path", scope, "prod")).toBe(
      "/acme-labs/checkout-api/prod",
    );
  });
});
