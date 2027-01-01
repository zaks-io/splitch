import { routeRegistry } from "../../../contracts/src/route-registry";
import { OPERATION_ROUTES } from "../../../control-plane-sdk/src/control-panel-operation-coverage-table";
import { cell, counted, markdown, quoted } from "../c4";

export const panelTable =
  "packages/control-plane-sdk/src/control-panel-operation-coverage-table.ts";

interface PanelRoute {
  method: string;
  pathname: string;
}
interface RegistryRoute {
  method: string;
  path: string;
  operationId: string;
}

export function panelMatch<T extends RegistryRoute>(
  routes: readonly T[],
  id: string,
  route: PanelRoute,
) {
  const segments = route.pathname.split("/");
  const matches = routes.filter(({ method, path }) => {
    const pattern = path.split("/");
    return (
      method === route.method &&
      pattern.length === segments.length &&
      pattern.every((segment, index) => segment.startsWith(":") || segment === segments[index])
    );
  });
  if (matches.length > 1) {
    throw new Error(
      `Panel operation ${id} matches ${matches.map(({ operationId }) => operationId).join(", ")}`,
    );
  }
  return matches[0];
}

type PanelView = PanelRoute & { id: string };

export function panelRoutes(): { routes: (typeof routeRegistry)[number][]; views: PanelView[] } {
  const routes: (typeof routeRegistry)[number][] = [];
  const views: PanelView[] = [];
  for (const [id, { route }] of Object.entries(OPERATION_ROUTES)) {
    const match = panelMatch(routeRegistry, id, route);
    if (match) routes.push(match);
    else views.push({ ...route, id });
  }
  return { routes: [...new Set(routes)], views };
}

export function renderPanelViews(views: ReturnType<typeof panelRoutes>["views"]): string[] {
  const rows = views.map(
    ({ id, method, pathname }) => `| ${[method, `\`${pathname}\``, id].map(cell).join(" | ")} |`,
  );
  return [
    '    routes-panel-views = component "Panel views" {',
    "      #generated",
    `      summary ${quoted(counted(views.length, "operation"))}`,
    `      description ${markdown(["| Method | Path | Panel operation |", "| --- | --- | --- |", ...rows], "      ")}`,
    `      metadata { operations [${views.map(({ id }) => quoted(id)).join(", ")}] }`,
    `      link ../../../../${panelTable} "Control Panel operation table"`,
    "    }",
  ];
}
