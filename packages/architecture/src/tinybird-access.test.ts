import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { loadTinybirdProject } from "./generators/tinybird-source";
import { loadModel, type ModelRelationship } from "./model";
import { workerApps } from "./workspace";

const parent = "splitch.tinybird";
const ingest = "splitch.event-ingest-api";
const consumers = `${ingest}.queue-consumers`;
const backfill = `${ingest}.metric-event-claim-retention-backfill`;
const workers = ["analysis-api", "control-plane-api", "event-ingest-api"] as const;

interface Access {
  source: string;
  target: string;
  kind: "reads" | "writes" | "calls";
}

function access(source: string, name: string, kind: Access["kind"]): Access {
  return { source, target: `${parent}.${name}`, kind };
}

function pipeAccess(source: string, files: ReadonlyMap<string, string>): Access[] {
  return loadTinybirdProject().pipes.flatMap(({ name, type }) => {
    if (type !== "ENDPOINT" && type !== "COPY") return [];
    const kind = type === "ENDPOINT" ? "reads" : "calls";
    const code = [...files.values()];
    if (!code.some((file) => file.includes(`"${name}"`))) return [];
    const from = files.get("metric-event-claim-retention-backfill.ts")?.includes(`"${name}"`)
      ? backfill
      : source;
    return [access(from, name, kind)];
  });
}

/** Read the datasource argument at each direct Tinybird Events API call. */
function directAppends(source: string, file: string): Access[] {
  if (!file.includes('"/v0/events"')) return [];
  const literals = new Map(
    [...file.matchAll(/\bconst (\w+) = "([a-z_]\w*)";/g)].map(([, name, value]) => [name, value]),
  );
  return [...file.matchAll(/\.searchParams\.set\("name",\s*(?:"([a-z_]\w*)"|(\w+))\)/g)].flatMap(
    ([, literal, variable]) => {
      const name = literal ?? literals.get(variable);
      // The Event Ingest delivery helper receives this from the queue caller.
      if (variable === "datasource" && source === consumers) return [];
      if (!name)
        throw new Error(`${source}: cannot resolve Tinybird append datasource ${variable}`);
      return [access(source, name, "writes")];
    },
  );
}

function queueAppends(files: ReadonlyMap<string, string>): Access[] {
  const raw = files
    .get("raw-event-queue-envelope.ts")
    ?.match(/\btype RawEventDatasource = (.+?);/s);
  if (!raw?.[1]) throw new Error("Cannot read the RawEventDatasource union");
  const literalNames = [...raw[1].matchAll(/"(\w+)"/g)].map(([, name]) => name);
  const deliveryCalls = [...files.values()]
    .flatMap((file) => [...file.matchAll(/\btinybirdDelivery\(env,\s*"(\w+)"\)/g)])
    .map(([, name]) => name);
  return [...new Set([...literalNames, ...deliveryCalls])].map((name) =>
    access(consumers, name as string, "writes"),
  );
}

function sources(worker: (typeof workers)[number]): Map<string, string> {
  const directory = join(workerApps[worker], "src");
  const files = readdirSync(directory, { recursive: true, withFileTypes: true }).filter(
    (file) => file.isFile() && /(?<!\.d)\.ts$/.test(file.name) && !/\btest\b/.test(file.name),
  );
  return new Map(
    files.map((file) => [file.name, readFileSync(join(file.parentPath, file.name), "utf8")]),
  );
}

function expectedAccess(): Access[] {
  return workers.flatMap((worker) => {
    const files = sources(worker);
    const source = worker === "event-ingest-api" ? consumers : `splitch.${worker}`;
    return [
      ...pipeAccess(source, files),
      ...[...files.values()].flatMap((file) => directAppends(source, file)),
      ...(worker === "event-ingest-api" ? queueAppends(files) : []),
    ];
  });
}

// The code names the Worker that reaches a pipe or datasource, not the component; the model draws
// these edges from components, so they are compared at the Worker.
const checkedPerWorker = ["splitch.analysis-api", "splitch.control-plane-api"];

function checkedSource(source: string): string {
  return checkedPerWorker.find((worker) => source.startsWith(`${worker}.`)) ?? source;
}

function accessProblems(expected: readonly Access[], relationships: readonly ModelRelationship[]) {
  const format = ({
    source,
    target,
    kind,
  }: Pick<ModelRelationship, "source" | "target" | "kind">) => `${source} -[${kind}]-> ${target}`;
  const wanted = new Set(expected.map(format));
  const modeled = new Set(
    relationships
      .filter(
        ({ source, target }) => !source.startsWith(`${parent}.`) && target.startsWith(`${parent}.`),
      )
      .map((relationship) =>
        format({ ...relationship, source: checkedSource(relationship.source) }),
      ),
  );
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
  let relationships: ModelRelationship[];
  beforeAll(async () => {
    ({ relationships } = await loadModel());
  });

  it("models Worker appends, endpoint reads, and Copy triggers", () => {
    const expected = expectedAccess();
    expect(expected.length).toBeGreaterThan(0);
    expect(accessProblems(expected, relationships)).toEqual([]);
  });

  it("names an append missing from the model", () => {
    const added = directAppends(
      "splitch.control-plane-api",
      `
      const url = new URL("/v0/events", apiUrl);
      url.searchParams.set("name", "another_log");
    `,
    );
    expect(accessProblems([...expectedAccess(), ...added], relationships)).toEqual([
      "Missing Tinybird access: splitch.control-plane-api -[writes]-> splitch.tinybird.another_log",
    ]);
  });
});
