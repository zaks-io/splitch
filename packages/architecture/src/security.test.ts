import { beforeAll, describe, expect, it } from "vitest";
import { type DeployedWorker, loadDeployedWorkers } from "./conformance/wrangler";
import { loadModel, type ModelSnapshot } from "./model";
import {
  loadSecurityDocs,
  loadSecuritySnapshot,
  type SecurityDoc,
  type SecuritySnapshot,
  securityDocSyncProblems,
  securityViewProblems,
} from "./security";
import {
  type LoadedWranglerSecurity,
  loadWranglerSecurityConfigs,
  wranglerSecurityBoundaryProblems,
} from "./security-wrangler";

let workers: DeployedWorker[];
let model: ModelSnapshot;
let snapshot: SecuritySnapshot;
let docs: SecurityDoc[];
let wranglerConfigs: LoadedWranglerSecurity;

beforeAll(async () => {
  workers = loadDeployedWorkers();
  docs = loadSecurityDocs();
  wranglerConfigs = loadWranglerSecurityConfigs();
  [model, snapshot] = await Promise.all([loadModel(), loadSecuritySnapshot()]);
});

describe("Security and threat-model architecture views", () => {
  it("reaches every security view from System context, renders every declared edge with a label, and covers all Workers and #trust-boundary elements", () => {
    expect(securityViewProblems(model, workers, snapshot)).toEqual([]);
  });

  it("reports a #trust-boundary element that appears in no security view", () => {
    const withUnshown: ModelSnapshot = {
      ...model,
      elements: [
        ...model.elements,
        {
          fqn: "splitch.control-plane-api.unmodeled-guard",
          kind: "component",
          metadata: {},
          tags: ["trust-boundary"],
        },
      ],
    };
    expect(securityViewProblems(withUnshown, workers, snapshot)).toEqual([
      "splitch.control-plane-api.unmodeled-guard: tagged #trust-boundary but appears in no security view",
    ]);
  });

  it("reports a declared view edge that disappears during LikeC4 computation", () => {
    const drifted: SecuritySnapshot = {
      ...snapshot,
      views: new Map(
        [...snapshot.views].map(([id, view]) => [
          id,
          id === "security-isolation-and-privacy"
            ? {
                ...view,
                declaredEdges: [
                  ...view.declaredEdges,
                  {
                    source: "splitch.control-plane-api.app-identity-reset",
                    target: "splitch.evaluation-api.app-identity-reset",
                  },
                ],
              }
            : view,
        ]),
      ),
    };
    expect(securityViewProblems(model, workers, drifted)).toEqual([
      "security-isolation-and-privacy: declared edge splitch.control-plane-api.app-identity-reset -> splitch.evaluation-api.app-identity-reset did not survive LikeC4 computation",
    ]);
  });

  it("reports an unreachable security view or a view missing its security-model.md link", () => {
    const drifted: SecuritySnapshot = {
      indexDescription: "No security link here",
      views: new Map(
        [...snapshot.views].map(([id, view]) => [
          id,
          id === "security-threat-model" ? { ...view, links: [] } : view,
        ]),
      ),
    };
    expect(securityViewProblems(model, workers, drifted)).toEqual(
      expect.arrayContaining([
        "security-threat-model: not reachable from view index",
        "security-threat-model: missing Security model link (https://github.com/zaks-io/splitch/blob/main/docs/spec/platform/security-model.md)",
      ]),
    );
  });

  it("keeps security-model.md and system-architecture.md view references aligned with the LikeC4 model", () => {
    expect(securityDocSyncProblems(snapshot, docs)).toEqual([]);
  });

  it("reports missing or unknown security view IDs in view sections while ignoring unrelated security-* code tokens", () => {
    const driftedDocs: SecurityDoc[] = [
      {
        path: "docs/spec/platform/security-model.md",
        text: [
          "The security views cite `security-threat-model` and `security-ghost-view`.",
          "",
          "CodeQL (`security-extended`) runs on manual dispatch.",
        ].join("\n"),
      },
    ];
    expect(securityDocSyncProblems(snapshot, driftedDocs)).toEqual([
      "docs/spec/platform/security-model.md: missing reference to security view `security-public-edge-and-integrations`",
      "docs/spec/platform/security-model.md: missing reference to security view `security-auth-and-delegation`",
      "docs/spec/platform/security-model.md: missing reference to security view `security-isolation-and-privacy`",
      "docs/spec/platform/security-model.md: references unknown security view `security-ghost-view`",
    ]);
  });
});

describe("Cross-Worker Wrangler security boundary invariants", () => {
  it("enforces workers_dev=false, whole-object query-string redaction, and least-privilege isolation on every Worker", () => {
    expect(wranglerSecurityBoundaryProblems(wranglerConfigs)).toEqual([]);
  });

  it("reports hosted workers_dev exposure, observability override dropping redaction, direct MCP service bindings, and broken Worker isolation", () => {
    const workersMap = new Map(wranglerConfigs.workers);
    const mcp = workersMap.get("mcp-server");
    const analysis = workersMap.get("analysis-api");
    const controlPlane = workersMap.get("control-plane-api");
    if (mcp === undefined || analysis === undefined || controlPlane === undefined) {
      throw new Error("expected mcp-server, analysis-api, and control-plane-api Wrangler configs");
    }
    workersMap.set("mcp-server", {
      ...mcp,
      env: {
        ...mcp.env,
        "shared-preview": {
          ...mcp.env?.["shared-preview"],
          services: [
            ...(mcp.env?.["shared-preview"]?.services ?? []),
            {
              binding: "EVENT_INGEST_API",
              service: "splitch-event-ingest-api-shared-preview",
              entrypoint: "ControlPlaneEntrypoint",
            },
          ],
        },
        production: {
          ...mcp.env?.production,
          workers_dev: true,
          d1_databases: [{ binding: "DB" }],
        },
      },
    });
    workersMap.set("analysis-api", {
      ...analysis,
      env: {
        ...analysis.env,
        production: {
          ...analysis.env?.production,
          routes: [{ pattern: "analysis.splitch.dev", custom_domain: true }],
        },
      },
    });
    workersMap.set("control-plane-api", {
      ...controlPlane,
      env: {
        ...controlPlane.env,
        production: {
          ...controlPlane.env?.production,
          // Whole-object override omitting redact_query_string must fail even though top-level sets true.
          observability: {},
        },
      },
    });
    expect(
      wranglerSecurityBoundaryProblems({
        ...wranglerConfigs,
        workers: workersMap,
      }),
    ).toEqual(
      expect.arrayContaining([
        "mcp-server (shared-preview): mcp-server may bind only CONTROL_PLANE_API -> splitch-control-plane-api-shared-preview.McpEntrypoint (found EVENT_INGEST_API -> splitch-event-ingest-api-shared-preview.ControlPlaneEntrypoint)",
        "mcp-server (production): hosted target must set workers_dev: false",
        "mcp-server (production): mcp-server must not bind D1",
        "analysis-api (production): analysis-api must remain binding-only",
        "control-plane-api (production): observability.redact_query_string must be true",
      ]),
    );
  });
});
