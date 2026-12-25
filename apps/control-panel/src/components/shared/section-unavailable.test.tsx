import type { ErrorComponentProps } from "@tanstack/react-router";
import type { ComponentType, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SectionLoaderError } from "#lib/shared/loader-context";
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
    ["NOT_FOUND", 404, "Page not found"],
    ["SERVICE_UNAVAILABLE", 503, "Retry"],
    ["UNKNOWN", 403, "Retry"],
  ] as const)("maps %s by Worker code after hydration", (code, status, expected) => {
    const error = new SectionLoaderError({ error: { code, message: "private detail" }, status });
    const hydrated = Object.assign(new Error(error.message), error);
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
