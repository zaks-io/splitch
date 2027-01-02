import type { BrowserContext, Locator, Page } from "@playwright/test";

const STEP_TIMEOUT_MS = 30_000;

interface Authorization {
  readonly callbackUrl?: string;
  readonly refusedStatus?: number;
}

type SignIn = (page: Page) => Promise<void>;

/**
 * The person's side of an authorization code flow. Nothing listens on `redirectUri`: the browser's
 * attempt to open it already carries the whole callback, so that failed page load is expected.
 */
export function authorizeInBrowser(context: BrowserContext, redirectUri: string, signIn: SignIn) {
  return async (url: string): Promise<Authorization> => {
    // The previous authorization leaves its tab on a failed load, which can interrupt this one.
    const page = await context.newPage();
    try {
      return await authorize(page, url, redirectUri, signIn);
    } finally {
      await page.close();
    }
  };
}

/** Errors name the step only, because both URLs involved can hold the authorization code. */
async function authorize(
  page: Page,
  url: string,
  redirectUri: string,
  signIn: SignIn,
): Promise<Authorization> {
  let callbackUrl: string | undefined;
  const callback = page
    .waitForRequest((request) => request.url().startsWith(`${redirectUri}?`), {
      timeout: 3 * STEP_TIMEOUT_MS,
    })
    .then(
      (request) => {
        callbackUrl = request.url();
      },
      () => undefined,
    );

  const response = await page.goto(url, { waitUntil: "domcontentloaded" }).catch(() => null);
  if (!callbackUrl && response && response.status() >= 400) {
    return { refusedStatus: response.status() };
  }

  const email = page.locator('input[type="email"]').first();
  const consent = page.getByRole("button", { name: /^(allow|authorize)/i }).first();
  let step = callbackUrl
    ? undefined
    : await Promise.race([callback, shown("sign-in", email), shown("consent", consent)]);
  if (step === "sign-in") {
    await signIn(page);
    step = await Promise.race([callback, shown("consent", consent)]);
  }
  if (step === "consent") {
    await consent.click();
    await callback;
  }
  if (!callbackUrl) throw new Error("the provider never returned to the callback");
  return { callbackUrl };
}

function shown(name: string, locator: Locator): Promise<string> {
  return locator.waitFor({ timeout: STEP_TIMEOUT_MS }).then(
    () => name,
    () => "nothing",
  );
}
