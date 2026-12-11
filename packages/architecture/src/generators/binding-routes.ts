import type { ApiRouteContract } from "../../../contracts/src/openapi-route";
import { publicSurfaceFor, routeOwners } from "../../../contracts/src/route-contract";
import {
  routesBindingOnlyTo,
  routesDelegatedTo,
  routesMountedOnBindingsBy,
} from "../../../contracts/src/route-registry";
import type { DeployedWorker } from "../conformance/wrangler";
import { delegatedAllowlists } from "./delegated-routes";

export interface BindingRoutes {
  worker: DeployedWorker["worker"];
  entrypoint: string;
  routes: ApiRouteContract[];
}

function placeRoute(
  route: ApiRouteContract,
  workers: readonly DeployedWorker[],
  doors: readonly BindingRoutes[],
): BindingRoutes {
  const surface = publicSurfaceFor(route);
  const owner = workers.find(({ worker }) => worker === route.owner);
  const entrypoints = new Set(
    workers
      .filter(({ worker }) => surface === null || worker === surface)
      .flatMap(({ bindings }) =>
        bindings.flatMap((binding) =>
          binding.kind === "service" && binding.script === owner?.script
            ? [binding.entrypoint]
            : [],
        ),
      ),
  );
  const candidates = doors.filter(
    (door) =>
      door.worker === route.owner &&
      entrypoints.has(door.entrypoint) &&
      (surface !== null || door.routes.includes(route)),
  );
  const [candidate] = candidates;
  if (candidate && candidates.length === 1 && (surface === null || entrypoints.size === 1)) {
    return candidate;
  }
  throw new Error(
    `${route.operationId}: expected one binding from ${surface ?? "its callers"} to ${route.owner}, found ` +
      ([...entrypoints].join(", ") || "none") +
      ` (matching handlers: ${candidates.map(({ entrypoint }) => entrypoint).join(", ") || "none"})`,
  );
}

function assertAllowlist(door: BindingRoutes, routes: readonly ApiRouteContract[]) {
  const names = (entries: readonly ApiRouteContract[]) =>
    entries.map(({ operationId }) => operationId).sort();
  if (names(door.routes).join() !== names(routes).join()) {
    throw new Error(
      `${door.worker}.${door.entrypoint}: bindings place [${names(routes)}], handler admits [${names(door.routes)}]`,
    );
  }
}

export function bindingRoutes(workers: readonly DeployedWorker[]): BindingRoutes[] {
  const allowlists = workers.flatMap((worker) =>
    [...delegatedAllowlists(worker)].map(([entrypoint, routes]) => ({
      worker: worker.worker,
      entrypoint,
      routes,
    })),
  );
  // A delegated route needs the dependencies only its delegating door supplies; the MCP door
  // mounts the router without them, so those routes 404 there (convex-route-mounting.ts).
  const delegated = new Set(routesDelegatedTo("control-plane-api"));
  const mcp = routesMountedOnBindingsBy("control-plane-api").filter(
    (route) => !delegated.has(route),
  );
  const routes = new Set(
    routeOwners.flatMap((owner) => [...routesDelegatedTo(owner), ...routesBindingOnlyTo(owner)]),
  );
  const placements = [...routes].flatMap((route) => {
    if (route.exposure !== "mcp-binding")
      return [{ door: placeRoute(route, workers, allowlists), route }];
    if (route.owner === "control-plane-api" && mcp.includes(route)) return [];
    throw new Error(
      `${route.operationId}: MCP binding route is missing from the Control Plane router`,
    );
  });
  for (const door of allowlists) {
    assertAllowlist(
      door,
      placements.filter((entry) => entry.door === door).map(({ route }) => route),
    );
  }
  return [
    ...allowlists,
    {
      worker: "control-plane-api",
      entrypoint: "McpEntrypoint",
      routes: [...mcp],
    },
  ];
}
