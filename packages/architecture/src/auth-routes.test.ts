import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { authRouteProblems, honoRoutes } from "./auth-routes";
import { loadModel, type ModelSnapshot } from "./model";
import { workerApps } from "./workspace";

let model: ModelSnapshot;

beforeAll(async () => {
  model = await loadModel();
});

const door = "splitch.auth-api.public-door";
const module = (fqn: string, endpoints: string[]) => ({
  fqn: `${door}.${fqn}`,
  kind: "component",
  metadata: { endpoints },
});

describe("Auth API routes", () => {
  it("models every route the Auth API mounts in exactly one route module", () => {
    const routes = honoRoutes(join(workerApps["auth-api"], "src"));
    expect(routes.length).toBeGreaterThan(10);
    expect(authRouteProblems(routes, model.elements)).toEqual([]);
  });

  it("names a mounted route that no module lists", () => {
    const elements = [module("routes-token", ["POST /oauth2/token"])];
    expect(authRouteProblems(["POST /oauth2/token", "POST /oauth2/introspect"], elements)).toEqual([
      "POST /oauth2/introspect: the Auth API mounts this route but no route module lists it",
    ]);
  });

  it("names a modeled route the Auth API no longer mounts, and a route in two modules", () => {
    const elements = [
      module("routes-token", ["POST /oauth2/token", "POST /oauth2/legacy"]),
      module("routes-exchange", ["POST /oauth2/token"]),
    ];
    expect(authRouteProblems(["POST /oauth2/token"], elements)).toEqual([
      `POST /oauth2/token: listed by ${door}.routes-token, ${door}.routes-exchange`,
      `POST /oauth2/legacy: ${door}.routes-token lists a route the Auth API does not mount`,
    ]);
  });
});
