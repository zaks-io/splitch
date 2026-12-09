import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type ModelElement, metadataList } from "./model";
import { workerApps } from "./workspace";

const authDoor = "splitch.auth-api.public-door";

interface RoutedApp {
  routes: ReadonlyArray<{ method: string; path: string }>;
}

/**
 * `METHOD /path` for each route the Auth API's Hono app mounts, read from Hono's own route table so
 * helpers, sub-routers, and prefixes count exactly as the Worker serves them. Building the app
 * touches no dependency; handlers read them only per request.
 */
export async function mountedAuthRoutes(): Promise<string[]> {
  const source = pathToFileURL(join(workerApps["auth-api"], "src", "app.ts")).href;
  const { createApp }: { createApp: (deps: never) => RoutedApp } = await import(source);
  return createApp({ now: () => 0 } as never).routes.map(({ method, path }) => `${method} ${path}`);
}

/** Each mounted route appears in exactly one Auth API route module, and no module lists extras. */
export function authRouteProblems(
  mounted: readonly string[],
  elements: readonly ModelElement[],
): string[] {
  const listed = new Map<string, string[]>();
  for (const { fqn, metadata } of elements) {
    if (!fqn.startsWith(`${authDoor}.`)) continue;
    for (const route of metadataList(metadata, "endpoints")) {
      listed.set(route, [...(listed.get(route) ?? []), fqn]);
    }
  }
  const served = new Set(mounted);
  return [
    ...[...served].flatMap((route) => {
      const modules = listed.get(route) ?? [];
      if (modules.length === 0)
        return [`${route}: the Auth API mounts this route but no route module lists it`];
      return modules.length > 1 ? [`${route}: listed by ${modules.join(", ")}`] : [];
    }),
    ...[...listed]
      .filter(([route]) => !served.has(route))
      .flatMap(([route, modules]) =>
        modules.map((module) => `${route}: ${module} lists a route the Auth API does not mount`),
      ),
  ];
}
