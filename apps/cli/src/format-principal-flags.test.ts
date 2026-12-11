import { flagResourceFixture } from "@splitch/contracts/testing";
import { describe, expect, it } from "vitest";
import { formatPrincipalFlags } from "./format-principal-flags.js";

const timestamp = "2026-08-28T00:00:00.000Z";

describe("formatPrincipalFlags", () => {
  it("keeps same-App Flags under one header and stacks them like App-scoped list", () => {
    const output = formatPrincipalFlags(
      page([
        principalFlag("org_alpha", "alpha", "app_checkout", "checkout", "flag_tax", "sales-tax"),
        principalFlag("org_alpha", "alpha", "app_checkout", "checkout", "flag_promo", "promo"),
      ]),
      false,
    );

    expect(output.startsWith("App: alpha/checkout (app_checkout)\nFlag: sales-tax")).toBe(true);
    expect(output).toContain("\n\nFlag: promo\n");
    expect(output.match(/App: alpha\/checkout/g)).toEqual(["App: alpha/checkout"]);
  });

  it("names an empty catalog instead of printing a blank line", () => {
    expect(formatPrincipalFlags(page([]), false)).toBe("No Flags found.");
    expect(formatPrincipalFlags(page([]), true)).toBe("No Flags found.");
  });

  it("says a truncated catalog is incomplete in both human modes", () => {
    const notice = "Truncated: more than 200 Flags exist; 200 are shown.";
    expect(formatPrincipalFlags({ ...hydratedPage(), readTruncated: true }, false)).toContain(
      notice,
    );
    expect(formatPrincipalFlags({ ...summaryPage(), readTruncated: true }, true)).toContain(notice);
    expect(formatPrincipalFlags({ ...page([]), readTruncated: true }, false)).toContain(notice);
  });

  it("escapes stored terminal controls in App group headers", () => {
    const output = formatPrincipalFlags(
      page([
        principalFlag(
          "org_alpha",
          "alpha",
          "app_checkout\u202e",
          "checkout\u001b[2J",
          "flag_tax",
          "sales-tax",
        ),
      ]),
      false,
    );

    expect(output).toContain("App: alpha/checkout\\u001b[2J (app_checkout\\u202e)");
    expect(output).not.toContain("\u001b");
  });

  it("fails loud when a hydrated read omits Configurations", () => {
    expect(() => formatPrincipalFlags(summaryPage(), false)).toThrow(
      /principal_flags_list requested complete Flag Configurations/,
    );
  });

  it("fails loud when a summary read is not the compact contract", () => {
    expect(() => formatPrincipalFlags(hydratedPage(), true)).toThrow(
      /principal_flags_list requested a compact Flag summary/,
    );
  });
});

function hydratedPage() {
  return page([
    principalFlag("org_alpha", "alpha", "app_checkout", "checkout", "flag_tax", "sales-tax"),
    principalFlag("org_alpha", "alpha", "app_search", "search", "flag_rank", "ranking"),
    principalFlag("org_beta", "beta", "app_billing", "billing", "flag_invoice", "invoice"),
  ]);
}

function summaryPage() {
  const hydrated = hydratedPage();
  return {
    ...hydrated,
    items: hydrated.items.map(({ configurations: _configurations, ...flag }) => flag),
  };
}

function page(items: ReturnType<typeof principalFlag>[]) {
  return {
    readTruncated: false,
    readLimit: 200,
    cursor: null,
    items,
  };
}

function principalFlag(
  orgId: string,
  orgSlug: string,
  appId: string,
  appKey: string,
  flagId: string,
  flagKey: string,
) {
  return {
    ...flagResourceFixture({
      id: flagId,
      appId,
      key: flagKey,
      name: flagKey,
      schema: null,
      variants: [{ id: `var_${flagId}`, name: "control", value: false }],
      defaultVariantId: `var_${flagId}`,
      createdAt: timestamp,
      updatedAt: timestamp,
    }),
    org: { id: orgId, slug: orgSlug },
    app: { id: appId, key: appKey },
    configurations: [
      {
        environmentId: `env_${appId}_prod`,
        enabled: true,
        availableVariantNames: ["control"],
        targetingRules: [],
        rollout: null,
        experiment: null,
      },
    ],
  };
}
