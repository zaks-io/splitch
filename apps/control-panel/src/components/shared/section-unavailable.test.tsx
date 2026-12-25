import type { ErrorComponentProps } from "@tanstack/react-router";
import { defaultSerovalPlugins, makeSerovalPlugin } from "@tanstack/react-router/ssr/client";
import type { ComponentType, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fromJSON, toJSON } from "seroval";
import { describe, expect, it, vi } from "vitest";
import { SectionLoaderError } from "#lib/shared/loader-context";
import { getRouter } from "../../router";
import { SectionUnavailable } from "./section-unavailable";

vi.mock("cloudflare:workers", () => ({ env: {} }));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useRouter: () => ({ invalidate: vi.fn() }),
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}));

describe("Panel error actions", () => {
  it.each([
    ["FORBIDDEN", 403, "Access denied"],
    ["APP_NOT_FOUND", 404, "Page not found"],
    ["ENVIRONMENT_NOT_FOUND", 404, "Page not found"],
    ["FLAG_NOT_FOUND", 404, "Page not found"],
    ["EXPERIMENT_NOT_FOUND", 404, "Page not found"],
    ["RUN_NOT_FOUND", 404, "Retry"],
    ["UNKNOWN_NOT_FOUND", 404, "Retry"],
    ["SERVICE_UNAVAILABLE", 503, "Retry"],
    ["UNKNOWN", 403, "Retry"],
  ] as const)("maps %s by Worker code after hydration", async (code, status, expected) => {
    const error = new SectionLoaderError({ error: { code, message: "private detail" }, status });
    const { options } = await getRouter();
    const plugins = [
      ...(options.serializationAdapters ?? []).map(makeSerovalPlugin),
      ...defaultSerovalPlugins,
    ];
    const wire = toJSON(error, { plugins });
    expect(JSON.stringify(wire)).not.toContain("private detail");
    const hydrated = fromJSON(wire, { plugins });
    expect(hydrated).toBeInstanceOf(SectionLoaderError);
    expect(hydrated).toMatchObject({ status, expectedStatus: error.expectedStatus });
    const html = renderToStaticMarkup(
      <SectionUnavailable bare backTo="App" error={hydrated} title="Flags unavailable" />,
    );
    expect(html).toContain(expected);
    expect(html).not.toContain("private detail");
    expect(html).not.toContain("No action available");
  });

  it("renders an enabled recovery action at every route error boundary", () => {
    type RouteModule = {
      Route: { options: { errorComponent?: ComponentType<ErrorComponentProps> } };
    };
    const routes = import.meta.glob<RouteModule>(
      ["../../routes/*.tsx", "!../../routes/*.test.tsx"],
      { eager: true },
    );
    const checked: string[] = [];
    for (const [path, { Route }] of Object.entries(routes)) {
      const Boundary = Route.options.errorComponent;
      if (!Boundary) continue;
      const html = renderToStaticMarkup(
        <Boundary error={new Error("unexpected")} reset={vi.fn()} />,
      );
      expect(html, path).not.toContain("No action available");
      expect(html, path).toMatch(/<button[^>]*>(Retry|Reload)<\/button>/);
      expect(html, path).not.toContain('disabled=""');
      checked.push(path);
    }
    expect(checked).toContain("../../routes/__root.tsx");
    expect(checked).toContain("../../routes/$orgSlug.$appSlug.$env.flags.index.tsx");
    expect(checked.filter((path) => path.endsWith(".results.tsx"))).toHaveLength(2);
  });
});
