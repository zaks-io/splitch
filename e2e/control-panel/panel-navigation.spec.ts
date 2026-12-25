import { expect, type Locator, type Page, test } from "@playwright/test";
import { LOCAL_E2E_SESSION_TOKEN } from "../../scripts/local-e2e-fixtures.mjs";
import { waitForHydration } from "./hydration";

const org = "/acme-labs";
const app = `${org}/checkout-api`;
const flags = `${app}/dev/flags`;
const list = `${app}/dev/experiments`;
const experiment = `${list}/~checkout-copy-dev`;

test.beforeEach(async ({ context }) => {
  await context.addCookies([
    { name: "__session", value: LOCAL_E2E_SESSION_TOKEN, url: "http://127.0.0.1:18793" },
  ]);
});

async function expectFocus(link: Locator) {
  await expect(link).toBeFocused();
  expect(
    await link.evaluate((element) => {
      const style = getComputedStyle(element);
      return (
        (style.outlineStyle !== "none" && Number.parseFloat(style.outlineWidth) > 0) ||
        style.boxShadow !== "none"
      );
    }),
  ).toBe(true);
}

for (const viewport of [
  { width: 375, height: 812 },
  { width: 1440, height: 900 },
]) {
  test(`keeps the document and history across Panel sections at ${viewport.width}px`, async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const warnings: string[] = [];
    page.on("console", (message) => {
      if (/nativeButton/i.test(message.text())) warnings.push(message.text());
    });
    await page.setViewportSize(viewport);
    await page.goto(org);
    await waitForHydration(page);
    await page.evaluate(() => {
      Object.assign(window, { panelDocument: true });
    });
    async function arrived(path: string) {
      await expect(page).toHaveURL(path);
      await waitForHydration(page);
      expect(await page.evaluate(() => "panelDocument" in window)).toBe(true);
      expect(warnings).toEqual([]);
    }
    async function follow(link: Locator, path: string) {
      await expect(link).toHaveAttribute("href", path);
      await page.keyboard.press("Tab");
      await link.focus();
      await expectFocus(link);
      await page.keyboard.press("Enter");
      await arrived(path);
    }

    const open = page
      .locator("[data-needs-you-item]")
      .getByRole("link", { name: "Open checkout-api Development" });
    await expect(open).toBeVisible();
    await expect(page.getByRole("heading", { name: "acme-labs", exact: true })).toBeInViewport();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    await follow(
      page.locator('[data-app-row="checkout-api"]').getByRole("link", { name: "checkout-api" }),
      app,
    );
    await follow(page.locator('[data-environment-pill="dev"]'), flags);
    await expect(page.locator('[data-environment-pill="dev"][aria-current="page"]')).toBeInViewport(
      { ratio: 1 },
    );
    await expect(
      page
        .getByRole("navigation", { name: "App sections" })
        .locator('a[aria-current="page"]')
        .filter({ hasText: "Flags" }),
    ).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("heading", { name: "Flags", exact: true })).toBeInViewport({
      ratio: 1,
    });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    await follow(page.getByRole("link", { name: "Experiments", exact: true }), list);
    await follow(page.getByRole("link", { name: "Checkout Copy Dev" }), experiment);
    await expect(page.getByText("Measured on Run 2 alone")).toBeVisible();
    await follow(page.getByRole("link", { name: "Setup", exact: true }), `${experiment}/setup`);
    await expect(page.getByText("frozen for Run 2", { exact: false })).toBeVisible();
    for (const [path, content] of [
      [experiment, page.getByText("Measured on Run 2 alone")],
      [list, page.getByRole("link", { name: "Checkout Copy Dev" })],
      [flags, page.getByRole("link", { name: "new-checkout", exact: true })],
      [app, page.locator("[data-app-shell]:not([data-environment-id])")],
      [org, open],
    ] as const) {
      await page.goBack();
      await expect(content).toBeVisible();
      await arrived(path);
    }

    await follow(open, `${app}/dev`);
    await follow(
      page.getByRole("navigation", { name: "App sections" }).getByRole("link", { name: "Flags" }),
      flags,
    );
    await follow(
      page.getByRole("link", { name: "new-checkout", exact: true }),
      `${flags}/new-checkout`,
    );
    await follow(page.getByRole("link", { name: "Experiments", exact: true }), list);
    await follow(
      page.getByRole("link", { name: "Checkout Draft" }),
      `${list}/~checkout-draft/draft`,
    );
    await expect(page.locator("#draft-step-heading")).toBeVisible();
    expect(warnings).toEqual([]);
  });
}

for (const { section, parent, read, url, backLabel } of [
  { section: "Flags", parent: app, read: "loadControlPanelFlags", url: flags, backLabel: "App" },
  {
    section: "Results",
    parent: list,
    read: "loadControlPanelExperimentResults",
    url: experiment,
    backLabel: "Experiments",
  },
] as const) {
  for (const [code, status, heading] of [
    ["FORBIDDEN", 403, "Access denied"],
    [section === "Flags" ? "APP_NOT_FOUND" : "EXPERIMENT_NOT_FOUND", 404, "Page not found"],
    ...(section === "Results" ? [["RUN_NOT_FOUND", 404, "Results unavailable"] as const] : []),
    ["SERVICE_UNAVAILABLE", 503, `${section} unavailable`],
  ] as const) {
    test(`${section} recovers from ${code}`, async ({ page }) => {
      const isFlags = section === "Flags";
      await page.goto(parent);
      await waitForHydration(page);
      await failRead(page, read, code, status);
      const target = isFlags
        ? page.locator('[data-environment-pill="dev"]')
        : page.getByRole("link", { name: "Checkout Copy Dev" });
      await target.click();
      const surface = page.locator('[data-slot="error-page"]');
      await expect(surface.getByRole("heading", { name: heading })).toBeVisible({
        timeout: 20_000,
      });
      if (code === "SERVICE_UNAVAILABLE" || code === "RUN_NOT_FOUND") {
        await page.unroute("**/_serverFn/**");
        await surface.getByRole("button", { name: "Retry" }).click();
        await expect(
          isFlags
            ? page.getByRole("link", { name: "new-checkout", exact: true })
            : page.getByText("Measured on Run 2 alone"),
        ).toBeVisible();
        await expect(page).toHaveURL(url);
      } else {
        const back = surface.getByRole("link", { name: backLabel });
        await expect(back).toHaveAttribute("href", parent);
        await back.click();
        await expect(page).toHaveURL(parent);
      }
      await expect(surface).toHaveCount(0);
    });
  }
}

async function failRead(page: Page, read: string, code: string, status: number) {
  // Vite dev encodes the server function identity in the URL. Only replace the
  // section read, leaving authentication and scope resolution on the fleet.
  await page.route("**/_serverFn/**", async (route) => {
    const id = new URL(route.request().url()).pathname.split("/").at(-1);
    if (!id || !Buffer.from(id, "base64url").toString().includes(`${read}_createServerFn`))
      return route.continue();
    return route.fulfill({
      json: {
        result: { ok: false, status, error: { code, message: "Read failed", details: {} } },
        context: {},
      },
    });
  });
}
