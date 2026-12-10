import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { sourceOwners } from "./access/ownership";
import { sourceProgram, workerSourceProgram } from "./access/program";
import { loadDeployedWorkers } from "./conformance/wrangler";
import {
  loadModel,
  type ModelRelationship,
  type ModelSnapshot,
  metadataList,
  within,
} from "./model";
import { tinybirdAccess } from "./tinybird-access-source";
import type { AccessKind } from "./tinybird-access-targets";
import { repoPath, type WorkerName, workerApps } from "./workspace";

const parent = "splitch.tinybird";

interface AccessTarget {
  target: string;
  kind: AccessKind;
}

interface Access extends AccessTarget {
  source: string;
}

function access(name: string, kind: AccessTarget["kind"]): AccessTarget {
  return { target: `${parent}.${name}`, kind };
}

function attributeAccess(path: string, target: AccessTarget, matches: string[]): Access {
  const [source] = matches;
  if (!source || matches.length !== 1) {
    const detail =
      matches.length === 0 ? "no linked component" : `multiple links (${matches.join(", ")})`;
    throw new Error(
      `${repoPath(path)}: ${detail} for Tinybird ${target.kind} access to ${target.target}`,
    );
  }
  return { ...target, source };
}

function expectedWorkerAccess(
  worker: WorkerName,
  owners: ReturnType<typeof sourceOwners>,
  program: ReturnType<typeof sourceProgram>,
): Access[] {
  return tinybirdAccess(
    program,
    (path, caller) => owners(`splitch.${worker}`, path, caller ? [caller] : []).length > 0,
  ).map(({ path, name, kind, caller }) =>
    attributeAccess(
      path,
      access(name, kind),
      owners(`splitch.${worker}`, path, caller ? [caller] : []),
    ),
  );
}

function modeledAccess({ source, target, kind, metadata }: ModelRelationship) {
  if (within(source, parent)) return [];
  if (target === parent) {
    return metadataList(metadata, "datasources").map((name) => ({
      ...access(name, "deletes"),
      source,
    }));
  }
  return within(target, parent) ? [{ source, target, kind }] : [];
}

function accessProblems(expected: readonly Access[], relationships: readonly ModelRelationship[]) {
  const format = ({
    source,
    target,
    kind,
  }: Pick<ModelRelationship, "source" | "target" | "kind">) => `${source} -[${kind}]-> ${target}`;
  const wanted = new Set(expected.map(format));
  const modeled = new Set(relationships.flatMap(modeledAccess).map(format));
  return [
    ...[...wanted]
      .filter((edge) => !modeled.has(edge))
      .map((edge) => `Missing Tinybird access: ${edge}`),
    ...[...modeled]
      .filter((edge) => !wanted.has(edge))
      .map((edge) => `Unexpected Tinybird access: ${edge}`),
  ];
}

const workers = loadDeployedWorkers();

function createExpectedCache() {
  const byWorker = new Map<WorkerName, Access[]>();
  const forWorker = (owners: ReturnType<typeof sourceOwners>, worker: (typeof workers)[number]) => {
    let derived = byWorker.get(worker.worker);
    if (!derived) {
      derived = expectedWorkerAccess(
        worker.worker,
        owners,
        workerSourceProgram(worker.main, workerApps[worker.worker]),
      );
      byWorker.set(worker.worker, derived);
    }
    return derived;
  };
  return {
    forWorker,
    all: (owners: ReturnType<typeof sourceOwners>) =>
      workers.flatMap((worker) => forWorker(owners, worker)),
  };
}

// One test per Worker keeps each TypeScript program build inside its own timeout; a single hook
// for all eight Workers can exceed its limit under 4-vCPU CI concurrency.
describe("Worker access to Tinybird", () => {
  let model: ModelSnapshot;
  let owners: ReturnType<typeof sourceOwners>;
  const cache = createExpectedCache();

  beforeAll(async () => {
    model = await loadModel();
    owners = sourceOwners(model);
  });

  it.each(workers.map((worker) => [worker.worker, worker] as const))(
    "attributes every %s Tinybird access to one linked component",
    (_, worker) => {
      cache.forWorker(owners, worker);
    },
  );

  it("models Worker appends, endpoint reads, Copy triggers, and deletions", () => {
    const expected = cache.all(owners);
    expect(expected.length).toBeGreaterThan(0);
    expect(accessProblems(expected, model.relationships)).toEqual([]);
  });

  it("credits the shared Exposure status suppression to App identity reset", () => {
    expect(cache.all(owners)).toContainEqual({
      source: "splitch.analysis-api.app-identity-reset",
      ...access("environment_exposure_status_deletions", "writes"),
    });
  });

  it("credits the App identity reset SQL proof to the datasources it reads", () => {
    expect(cache.all(owners)).toContainEqual({
      source: "splitch.analysis-api.app-identity-reset",
      ...access("raw_events", "reads"),
    });
  });

  it("rejects a subquery added to the App identity reset SQL condition", () => {
    const worker = loadDeployedWorkers().find(({ worker }) => worker === "analysis-api");
    if (!worker) throw new Error("Analysis Worker is missing");
    const directory = workerApps[worker.worker];
    const path = join(directory, "src/tinybird-app-identity-reset.ts");
    const original = readFileSync(path, "utf8");
    const changed = original.replace(
      `AND environment_id = '\${expected.environmentId}'`,
      "AND environment_id IN (SELECT environment_id FROM another_log)",
    );
    const program = workerSourceProgram(worker.main, directory, new Map([[path, changed]]));
    expect(() => expectedWorkerAccess(worker.worker, sourceOwners(model), program)).toThrow(
      /cannot resolve Tinybird SQL FROM target: unsupported interpolation/,
    );
  });

  it("names an append missing from the model", () => {
    const code = `
      const url = new URL("/v0/events", apiUrl);
      url.searchParams.set("name", "another_log");
    `;
    const files = new Map([[join(workerApps["control-plane-api"], "src/audit-events.ts"), code]]);
    const added = expectedWorkerAccess(
      "control-plane-api",
      sourceOwners(model),
      sourceProgram(files),
    );
    expect(accessProblems([...cache.all(owners), ...added], model.relationships)).toEqual([
      "Missing Tinybird access: splitch.control-plane-api.audit -[writes]-> splitch.tinybird.another_log",
    ]);
  });

  it.each(["splitch.analysis-api.results", "splitch.analysis-api"])(
    "names a read modeled on %s",
    (source) => {
      const added = {
        source,
        target: "splitch.tinybird.app_audit_events",
        kind: "reads",
        metadata: {},
      };
      expect(accessProblems(cache.all(owners), [...model.relationships, added])).toEqual([
        `Unexpected Tinybird access: ${source} -[reads]-> splitch.tinybird.app_audit_events`,
      ]);
    },
  );

  it.each([
    {
      component: "entity-privacy",
      file: "tinybird-entity-delete.ts",
      list: "ENTITY_STORES",
      entry: '["raw_evaluations", "server_received_at"]',
      datasource: "raw_evaluations",
    },
    {
      component: "app-identity-reset",
      file: "tinybird-app-identity-reset.ts",
      list: "APP_IDENTITY_RESET_DATASOURCES",
      entry: '"audit_log"',
      datasource: "audit_log",
    },
  ])("names a missing deletion for $component", ({ component, file, list, entry, datasource }) => {
    const path = join(workerApps["analysis-api"], "src", file);
    const original = readFileSync(path, "utf8");
    const changed = original.replace(`const ${list} = [`, `const ${list} = [${entry},`);
    const directory = workerApps["analysis-api"];
    const worker = loadDeployedWorkers().find(({ worker }) => worker === "analysis-api");
    if (!worker) throw new Error("Analysis Worker is missing");
    const added = expectedWorkerAccess(
      "analysis-api",
      sourceOwners(model),
      workerSourceProgram(worker.main, directory, new Map([[path, changed]])),
    ).filter(({ kind }) => kind === "deletes");
    expect(accessProblems([...cache.all(owners), ...added], model.relationships)).toEqual([
      `Missing Tinybird access: splitch.analysis-api.${component} -[deletes]-> splitch.tinybird.${datasource}`,
    ]);
  });

  it("names a modeled deletion absent from code", () => {
    const added = {
      source: "splitch.analysis-api.exposure-status",
      target: parent,
      kind: "writes",
      metadata: { datasources: ["raw_events"] },
    };
    expect(accessProblems(cache.all(owners), [...model.relationships, added])).toEqual([
      "Unexpected Tinybird access: splitch.analysis-api.exposure-status -[deletes]-> splitch.tinybird.raw_events",
    ]);
  });

  it("names a file that accesses Tinybird without a linked component", () => {
    const path = join(workerApps["analysis-api"], "src/unlinked.ts");
    const files = new Map([
      [
        join(workerApps["analysis-api"], "src/tinybird-delete.ts"),
        'export function purge() { return new URL("/v0/datasources/raw_events/delete", apiUrl); }',
      ],
      [path, 'import { purge } from "./tinybird-delete"; purge();'],
    ]);
    expect(() =>
      expectedWorkerAccess("analysis-api", sourceOwners(model), sourceProgram(files)),
    ).toThrow(
      "apps/analysis-api/src/unlinked.ts: no linked component for Tinybird deletes access to splitch.tinybird.raw_events",
    );
  });
});
