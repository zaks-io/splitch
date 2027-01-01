import { expect, it } from "vitest";
import { loadSentry } from "./sentry-module.js";
import { wrapWorkerHandler } from "./worker.js";

it("keeps the concrete request path out of error events", async () => {
  const Sentry = await loadSentry();
  const events: unknown[] = [];
  const handler = wrapWorkerHandler(
    {
      async fetch() {
        Sentry.getClient()?.on("beforeSendEvent", (event) => events.push(event));
        Sentry.captureException(new Error("session lookup failed"));
        return new Response("failed", { status: 500 });
      },
    },
    { surface: "control-panel" },
  );

  await handler.fetch(
    new Request("https://app.splitch.test/claim/consent/attempt-4711") as never,
    { SENTRY_DSN: "https://public@example.invalid/1", SPLITCH_PLATFORM_TARGET: "production" },
    { waitUntil() {} } as never,
  );

  await expect.poll(() => events).toHaveLength(1);
  expect(JSON.stringify(events)).not.toContain("attempt-4711");
});
