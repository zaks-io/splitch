import { type APIRequestContext, expect, test } from "@playwright/test";
import { LOCAL_E2E_SESSION_TOKEN } from "../../scripts/local-e2e-fixtures.mjs";
import { LOCAL_E2E_OVERVIEW_STATES } from "../../scripts/local-e2e-overview-fixture.mjs";
import { waitForHydration } from "./hydration";
import { captureThemeScreenshots } from "./screenshot";

const origin = "http://127.0.0.1:18793";
const states = LOCAL_E2E_OVERVIEW_STATES;

function overviewHref(state: { appSlug: string; environmentKey: string }): string {
  return `/acme-labs/${state.appSlug}/${state.environmentKey}`;
}

async function setEvidenceUnavailable(request: APIRequestContext, unavailable: boolean) {
  const response = await request.put("http://127.0.0.1:18788/fixtures/overview-evidence", {
    params: { unavailable },
  });
  await expect(response).toBeOK();
}

function isOverviewRead(url: URL) {
  const prefix = "/_serverFn/";
  // The TanStack Start dev server encodes the source and export name in the RPC ID.
  return (
    url.pathname.startsWith(prefix) &&
    Buffer.from(url.pathname.slice(prefix.length), "base64url")
      .toString("utf8")
      .includes("loadControlPanelOverview")
  );
}

test.beforeEach(async ({ context }) => {
  await context.addCookies([{ name: "__session", value: LOCAL_E2E_SESSION_TOKEN, url: origin }]);
});

test.describe("App Overview", () => {
  test("states an unreadable Experiment section and recovers automatically", async ({
    page,
    request,
  }, testInfo) => {
    await setEvidenceUnavailable(request, true);
    try {
      await page.goto(overviewHref(states.experimentsUnavailable));

      await expect(page.locator("[data-overview='ready']")).toBeVisible();
      await expect(page.locator("[data-overview-state='calm']")).toHaveCount(0);

      const unavailable = page.locator("[data-overview-state='unavailable']");
      await expect(unavailable).toHaveCount(1);
      await expect(unavailable).toHaveAttribute("data-overview-reason", "analysis_unavailable");
      await expect(unavailable).toContainText("Experiment attention is unknown");
      await expect(unavailable).toContainText("not a clean bill of health");
      await expect(unavailable).toContainText("This page retries automatically");
      await expect(page.getByRole("button", { name: "Retry", exact: true })).toHaveCount(1);

      await expect(page.locator("[data-overview-card='flag-changes']")).toBeVisible();
      await expect(
        page.locator("[data-overview-card='environment'] [data-overview-policy='enabledState']"),
      ).toContainText("Allow");

      await page.setViewportSize({ width: 1280, height: 900 });
      await captureThemeScreenshots(page, testInfo, "app-overview-experiments-unavailable");
      await setEvidenceUnavailable(request, false);
      await expect(page.getByText("Experiments with no results yet")).toBeVisible({
        timeout: 35_000,
      });
      await expect(page.locator("[data-overview-state='unavailable']")).toHaveCount(0);
    } finally {
      await setEvidenceUnavailable(request, false);
    }
  });

  test("lists recorded Flag changes inside the window and excludes older ones", async ({
    page,
  }, testInfo) => {
    await page.goto(overviewHref(states.flagChanges));

    const card = page.locator("[data-overview-card='flag-changes']");
    await expect(
      card.locator(`[data-overview-flag='${states.flagChanges.recentFlagKey}']`),
    ).toHaveAttribute("href", `${overviewHref(states.flagChanges)}/flags`);
    await expect(
      card.locator(`[data-overview-flag='${states.flagChanges.staleFlagKey}']`),
    ).toHaveCount(0);
    await expect(card).toContainText("Recorded in the Flag change log");
    await expect(card).toContainText("Updated");
    await expect(card).not.toContainText("Who made each change is not recorded yet");

    // This Environment has no running Experiment, so the Experiment sections were
    // read successfully and are empty — which is a different answer from the
    // unavailable state above, and must read differently.
    await expect(page.locator("[data-overview-state='unavailable']")).toHaveCount(0);
    await expect(page.locator("[data-overview-card='decision']")).toContainText(
      "No Experiment is waiting on a decision.",
    );
    await expect(page.locator("[data-overview-card='failure']")).toContainText(
      "No running Experiment is failing.",
    );
    // Recent Flag activity is attention, so the calm state must not claim the page.
    await expect(page.locator("[data-overview-state='calm']")).toHaveCount(0);
    await expect(
      page.locator("[data-overview-card='environment'] [data-overview-policy='enabledState']"),
    ).toContainText("Confirm");

    await captureThemeScreenshots(page, testInfo, "app-overview-flag-changes");
  });

  test("renders the calm empty state only when every section was read and is empty", async ({
    page,
  }, testInfo) => {
    await page.goto(overviewHref(states.calm));

    await expect(page.locator("[data-overview-state='calm']")).toContainText(
      "Nothing needs your attention",
    );
    await expect(page.locator("[data-overview-state='unavailable']")).toHaveCount(0);
    // Calm still points at the next thing to make (screen-inventory.md).
    const calm = page.locator("[data-overview-state='calm']");
    await expect(calm.getByRole("link", { name: "Create a Flag" })).toHaveAttribute(
      "href",
      `${overviewHref(states.calm)}/flags`,
    );
    await expect(calm.getByRole("link", { name: "Create an Experiment" })).toHaveAttribute(
      "href",
      `${overviewHref(states.calm)}/experiments`,
    );
    // The Environment card is policy posture, not attention, so it survives calm.
    await expect(page.locator("[data-overview-card='environment']")).toBeVisible();
    // ADR-0029: the kill switch is never gated, so this row is about turning on.
    await expect(
      page.locator("[data-overview-card='environment'] [data-overview-policy='enabledState']"),
    ).toContainText("Enabled state (turn on)");
    await expect(page.locator("[data-overview-card='decision']")).toHaveCount(0);

    await captureThemeScreenshots(page, testInfo, "app-overview-calm");
  });

  test("refuses a scope the signed-in principal does not hold", async ({ page }) => {
    // agent-console belongs to orbit-tools; asking for it under acme-labs is a
    // cross-scope read, and the Panel must not answer it from the session claim.
    await page.goto("/acme-labs/agent-console/prod");

    await expect(page.getByText("The requested App or Environment was not found.")).toBeVisible();
    await expect(page.locator("[data-overview='ready']")).toHaveCount(0);
  });
});

test.describe("Overview manual Retry", () => {
  for (const [input, width] of [
    ["pointer", 1440],
    ["keyboard", 375],
  ] as const) {
    test(`starts one Overview read on ${input} Retry while the read is pending`, async ({
      page,
      request,
    }, testInfo) => {
      const keyboard = input === "keyboard";
      await page.setViewportSize({ width, height: 900 });
      // Pause automatic retries so every intercepted read comes from this interaction.
      await page.addInitScript(() => {
        Object.defineProperty(document, "visibilityState", { get: () => "hidden" });
      });
      const read = Promise.withResolvers<void>();
      let reads = 0;
      await setEvidenceUnavailable(request, true);

      try {
        await page.goto(overviewHref(states.experimentsUnavailable));
        await waitForHydration(page);
        const retry = page.getByRole("button", { name: "Retry", exact: true });
        const unavailable = page.locator("[data-overview-state='unavailable']");
        await expect(unavailable).toHaveCount(1);
        await expect(retry).toHaveCount(1);
        await expect(retry).toBeEnabled();
        await setEvidenceUnavailable(request, false);
        await page.route(isOverviewRead, async (route) => {
          reads++;
          await read.promise;
          await route.continue();
        });

        if (keyboard) {
          await retry.focus();
          await page.keyboard.press("Shift+Tab");
          await page.keyboard.press("Tab");
          await expect(retry).toBeFocused();
          await expect(page.locator("button:focus-visible")).toHaveText("Retry");
          await page.keyboard.press("Enter");
        } else {
          await retry.click();
        }

        await expect.poll(() => reads).toBe(1);
        await expect(retry).toBeDisabled();
        await expect(retry).toBeFocused();
        await expect(unavailable).toHaveCount(1);
        await expect(retry).toHaveCount(1);
        await (keyboard ? page.keyboard.press("Space") : retry.click({ force: true }));
        await captureThemeScreenshots(page, testInfo, `app-overview-retry-pending-${input}`);
        read.resolve();
        await expect(page.getByText("Experiments with no results yet")).toBeVisible();
        await expect(unavailable).toHaveCount(0);
        expect(reads).toBe(1);
        await captureThemeScreenshots(page, testInfo, `app-overview-retry-recovered-${input}`);
      } finally {
        read.resolve();
        await setEvidenceUnavailable(request, false);
      }
    });
  }
});
