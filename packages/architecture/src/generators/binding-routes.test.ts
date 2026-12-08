import { describe, expect, it } from "vitest";
import type { ApiRouteContract } from "../../../contracts/src/openapi-route";
import { publicSurfaceFor, routeOwners } from "../../../contracts/src/route-contract";
import {
  routeRegistry,
  routesBindingOnlyTo,
  routesDelegatedTo,
} from "../../../contracts/src/route-registry";
import { loadDeployedWorkers } from "../conformance/wrangler";
import { loadModel, type ModelElement, metadataList, metadataValue, parentOf } from "../model";
import { bindingRoutes } from "./binding-routes";
import { panelMatch, panelRoutes } from "./panel-routes";

function ownerModules(route: ApiRouteContract, elements: ModelElement[]) {
  return elements.filter(({ fqn, metadata }) => {
    if (!fqn.startsWith(`splitch.${route.owner}.`)) return false;
    if (!metadataList(metadata, "operations").includes(route.operationId)) return false;
    const door = elements.find((element) => element.fqn === parentOf(fqn));
    const name = door && metadataValue(door.metadata, "entrypoint");
    if (route.exposure === "mcp-binding") return name === "McpEntrypoint";
    return Boolean(
      name && !["McpEntrypoint", "SignedControlPanelEntrypoint", "default"].includes(name),
    );
  });
}

describe("binding route generation", () => {
  it("models each delegated or binding-only operation once at its owner", async () => {
    const workers = loadDeployedWorkers();
    const { elements } = await loadModel();
    const expected = new Set(
      routeOwners.flatMap((owner) => [...routesDelegatedTo(owner), ...routesBindingOnlyTo(owner)]),
    );
    for (const route of expected) {
      const surface = workers.find(({ worker }) => worker === publicSurfaceFor(route));
      const owner = workers.find(({ worker }) => worker === route.owner);
      const entrypoints = surface?.bindings.flatMap((binding) =>
        binding.kind === "service" && binding.script === owner?.script ? [binding.entrypoint] : [],
      );
      const matches = ownerModules(route, elements);
      expect(
        matches.map(({ fqn }) => fqn),
        route.operationId,
      ).toHaveLength(1);
      if (entrypoints && route.exposure !== "mcp-binding") {
        const door = elements.find(({ fqn }) => fqn === parentOf(matches[0]?.fqn ?? ""));
        expect(entrypoints, route.operationId).toEqual([door?.metadata.entrypoint]);
      }
    }
  });

  it.each([false, true])(
    "names the route if its surface has zero or several entrypoints (extra binding %s)",
    (extra) => {
      const workers = loadDeployedWorkers().map((worker) => {
        if (worker.worker !== "evaluation-api") return worker;
        const bindings = worker.bindings.filter(
          ({ name }) => name !== "CONTROL_PLANE_API" || extra,
        );
        if (extra)
          bindings.push({
            kind: "service",
            name: "OTHER_CONTROL_PLANE_API",
            script: "splitch-control-plane-api",
            entrypoint: "McpEntrypoint",
          });
        return { ...worker, bindings };
      });
      expect(() => bindingRoutes(workers)).toThrow(
        /cloudflare_installations_create: expected one binding from evaluation-api/,
      );
    },
  );

  it("leaves routes delegated to the Control Plane off its MCP door", () => {
    const mcp = bindingRoutes(loadDeployedWorkers()).find(
      ({ entrypoint }) => entrypoint === "McpEntrypoint",
    );
    const operations = mcp?.routes.map(({ operationId }) => operationId) ?? [];
    expect(operations).toContain("convex_installations_list");
    for (const route of routesDelegatedTo("control-plane-api")) {
      expect(operations).not.toContain(route.operationId);
    }
  });

  it("matches Panel routes by method and path segments and rejects an ambiguous match", () => {
    const routes = [
      { method: "GET", path: "/apps/:appId", operationId: "app" },
      { method: "PATCH", path: "/apps/:appId", operationId: "update" },
      { method: "GET", path: "/apps/app_1", operationId: "literal" },
    ];
    const sample = { method: "GET", pathname: "/apps/app_1" };
    expect(panelMatch(routes.slice(0, 2), "get", sample)?.operationId).toBe("app");
    expect(
      panelMatch(routes, "get", { ...sample, pathname: "/apps/app_1/members" }),
    ).toBeUndefined();
    expect(() => panelMatch(routes, "get", sample)).toThrow(
      "Panel operation get matches app, literal",
    );
    expect(panelRoutes().routes.every((route) => routeRegistry.includes(route))).toBe(true);
  });
});
