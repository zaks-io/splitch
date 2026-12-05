import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { loadTinybirdProject } from "./generators/tinybird-source";
import {
  loadModel,
  type ModelRelationship,
  type ModelSnapshot,
  metadataList,
  within,
} from "./model";
import {
  appendNames,
  pipeNames,
  queueAppendNames,
  tinybirdDeletions,
} from "./tinybird-access-source";
import { repoPath, type WorkerName, workerApps, workerNames } from "./workspace";

const parent = "splitch.tinybird";
const consumers = "splitch.event-ingest-api.queue-consumers";

interface AccessTarget {
  target: string;
  kind: "reads" | "writes" | "calls" | "deletes";
}

interface Access extends AccessTarget {
  source: string;
}

function access(name: string, kind: AccessTarget["kind"]): AccessTarget {
  return { target: `${parent}.${name}`, kind };
}

function sources(directory: string): Map<string, string> {
  const files = readdirSync(directory, { recursive: true, withFileTypes: true }).filter(
    (file) =>
      file.isFile() && /(?<!\.d)\.[cm]?[jt]sx?$/.test(file.name) && !/\btest\b/.test(file.name),
  );
  return new Map(
    files.map((file) => {
      const path = join(file.parentPath, file.name);
      return [relative(directory, path), readFileSync(path, "utf8")];
    }),
  );
}

function accessOwners({ elements, links }: ModelSnapshot): Map<string, Set<string>> {
  const elementNames = new Set(elements.map(({ fqn }) => fqn));
  const owners = new Map<string, Set<string>>();
  for (const { owner, resolved } of links) {
    if (!resolved || !elementNames.has(owner)) continue;
    const path = fileURLToPath(resolved);
    const linked = owners.get(path) ?? new Set<string>();
    linked.add(owner);
    owners.set(path, linked);
  }
  return owners;
}

function attributeAccess(
  worker: WorkerName,
  path: string,
  target: AccessTarget,
  owners: ReadonlyMap<string, Set<string>>,
): Access {
  const matches = [...(owners.get(path) ?? [])].filter((owner) =>
    within(owner, `splitch.${worker}`),
  );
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

/** Attribute the shared archive transport's reads and writes to the callers that use each operation. */
function archiveCallers(
  path: string,
  target: AccessTarget,
  files: ReadonlyMap<string, string>,
): string[] {
  if (path !== "approval-archive-tinybird.ts") return [path];
  const operation = archiveOperations.get(`${target.kind} ${target.target}`);
  if (!operation) return [path];
  const calls = (path: string, pattern: RegExp) => pattern.test(files.get(path) ?? "");
  const callers: string[] = [];
  if (
    calls("scheduled.ts", /\brunApprovalRequestArchival\(\{/) &&
    calls("approval-archive.ts", operation.scheduled)
  ) {
    callers.push("scheduled.ts");
  }
  if (calls(operation.caller, operation.call)) {
    callers.push(operation.caller);
  }
  if (callers.length === 0)
    throw new Error(`No callers for Tinybird ${target.kind} access to ${target.target}`);
  return callers;
}

const archiveOperations = new Map([
  [
    `reads ${parent}.approval_request_archives`,
    {
      caller: "approval-handlers.ts",
      call: /\barchiveStore\?\.(?:get|list)\(/,
      scheduled: /\bstore\.get\(/,
    },
  ],
  [
    `writes ${parent}.audit_log`,
    {
      caller: "audit-events.ts",
      call: /\bappendAuditLogRows\(/,
      scheduled: /\bstore\.append\(/,
    },
  ],
]);

function expectedWorkerAccess(
  worker: WorkerName,
  owners: ReadonlyMap<string, Set<string>>,
  pipes: ReadonlyMap<string, AccessTarget["kind"]>,
): Access[] {
  const directory = join(workerApps[worker], "src");
  const files = sources(directory);
  const deletions = tinybirdDeletions(
    new Map([...files].map(([path, code]) => [join(directory, path), code])),
  );
  const fromCode = [...files].flatMap(([path, file]) => {
    const fullPath = join(directory, path);
    const queueDelivery = worker === "event-ingest-api" && path === "tinybird.ts";
    const targets = [
      ...pipeNames(file).flatMap((name) => {
        const kind = pipes.get(name);
        return kind ? [access(name, kind)] : [];
      }),
      ...appendNames(fullPath, file, queueDelivery).map((name) => access(name, "writes")),
      ...(deletions.get(fullPath) ?? []).map((name) => access(name, "deletes")),
    ];
    return targets.flatMap((target) => {
      const callers = worker === "control-plane-api" ? archiveCallers(path, target, files) : [path];
      return callers.map((caller) =>
        attributeAccess(worker, join(directory, caller), target, owners),
      );
    });
  });
  if (worker !== "event-ingest-api") return fromCode;
  return [
    ...fromCode,
    ...queueAppendNames(files).map((name) => ({ ...access(name, "writes"), source: consumers })),
  ];
}

function expectedAccess(model: ModelSnapshot): Access[] {
  const owners = accessOwners(model);
  const pipes = new Map<string, AccessTarget["kind"]>();
  for (const { name, type } of loadTinybirdProject().pipes) {
    if (type === "ENDPOINT") pipes.set(name, "reads");
    if (type === "COPY") pipes.set(name, "calls");
  }
  return workerNames.flatMap((worker) => expectedWorkerAccess(worker, owners, pipes));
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

describe("Worker access to Tinybird", () => {
  let model: ModelSnapshot;
  let expected: Access[];
  beforeAll(async () => {
    model = await loadModel();
    expected = expectedAccess(model);
  });

  it("models Worker appends, endpoint reads, Copy triggers, and deletions", () => {
    expect(expected.length).toBeGreaterThan(0);
    expect(accessProblems(expected, model.relationships)).toEqual([]);
  });

  it("names an append missing from the model", () => {
    const added = appendNames(
      "audit-events.ts",
      `
      const url = new URL("/v0/events", apiUrl);
      url.searchParams.set("name", "another_log");
    `,
    ).map((name) => ({ ...access(name, "writes"), source: "splitch.control-plane-api.audit" }));
    expect(accessProblems([...expected, ...added], model.relationships)).toEqual([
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
      expect(accessProblems(expected, [...model.relationships, added])).toEqual([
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
    const deletions = tinybirdDeletions(new Map([[path, changed]]));
    const owners = accessOwners(model);
    const targets = deletions.get(path);
    if (!targets) throw new Error(`No Tinybird deletions found in ${file}`);
    const added = targets.map((name) =>
      attributeAccess("analysis-api", path, access(name, "deletes"), owners),
    );
    expect(accessProblems([...expected, ...added], model.relationships)).toEqual([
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
    expect(accessProblems(expected, [...model.relationships, added])).toEqual([
      "Unexpected Tinybird access: splitch.analysis-api.exposure-status -[deletes]-> splitch.tinybird.raw_events",
    ]);
  });

  it("rejects a delete path with a datasource that cannot be read", () => {
    const path = join(workerApps["analysis-api"], "src/unknown-delete.ts");
    const code = `new URL(\`/v0/datasources/\${lookupDatasource()}/delete\`, apiUrl);`;
    expect(() => tinybirdDeletions(new Map([[path, code]]))).toThrow(
      "unknown-delete.ts:1: cannot resolve Tinybird deletion datasource",
    );
  });

  it("names a file that accesses Tinybird without a linked component", () => {
    const path = join(workerApps["analysis-api"], "src/unlinked.ts");
    expect(() =>
      attributeAccess("analysis-api", path, access("raw_events", "deletes"), accessOwners(model)),
    ).toThrow(
      "apps/analysis-api/src/unlinked.ts: no linked component for Tinybird deletes access to splitch.tinybird.raw_events",
    );
  });
});
