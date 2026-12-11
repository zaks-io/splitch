import {
  createExecutionContext,
  createScheduledController,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import worker from "../src/index";

const sentryEnv = { SENTRY_DSN: "https://example@sentry.invalid/1" };

afterEach(() => vi.restoreAllMocks());

function captureEnvelopePosts() {
  const bodies: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    expect(String(input)).toContain("sentry.invalid/api/1/envelope/");
    expect(init?.method).toBe("POST");
    const body = init?.body;
    bodies.push(typeof body === "string" ? body : new TextDecoder().decode(body as Uint8Array));
    return new Response("", { status: 200 });
  });
  return bodies;
}

it("sends no envelopes for an idle control-plane minute cron", async () => {
  const bodies = captureEnvelopePosts();
  const ctx = createExecutionContext();
  await worker.scheduled?.(
    createScheduledController({ cron: "* * * * *" }),
    { ...env, ...sentryEnv },
    ctx,
  );
  await waitOnExecutionContext(ctx);
  expect(bodies).toEqual([]);
});
