import { join } from "node:path";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare, NoOpLog } from "miniflare";

export const token = "test-only-token";

export async function makeScripts() {
  const [evaluation, controlPlane, ingest] = await Promise.all([
    bundle(`
      export { AssignmentStoreDurableObjectV2 } from "../../evaluation-api/src/assignment/assignment-store-do";
      export default { fetch(request, env) { return env.EVENT_INGEST.fetch(request); } };
    `),
    bundle(`
      export { ConfigStoreDurableObject } from "./config-store-do";
      export default { fetch() { return new Response(null, { status: 404 }); } };
    `),
    bundle(`
      export { EvaluationEntrypoint, IngestAdmissionGateDurableObject } from "../../event-ingest-api/src/index";
      export default { async queue(batch, env) {
        for (const message of batch.messages) {
          await env.RECORD_EXPOSURE.fetch("https://test.local/exposure", {
            method: "POST", body: JSON.stringify(message.body.row),
          });
        }
      } };
    `),
  ]);
  return { evaluation, controlPlane, ingest };
}

async function bundle(contents: string) {
  const result = await build({
    stdin: { contents, resolveDir: join(process.cwd(), "src") },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    conditions: ["production", "workerd", "worker"],
    keepNames: true,
    external: ["cloudflare:*", "node:*"],
  });
  const script = result.outputFiles[0]?.text;
  if (!script) throw new Error("Worker fixture bundle is empty");
  return script;
}

export function startRuntime(
  scripts: Awaited<ReturnType<typeof makeScripts>>,
  storage: string,
  rows: Record<string, unknown>[],
  queueAvailable: boolean,
  frozenRunLookup = true,
) {
  const worker = {
    modules: true,
    compatibilityDate: "2026-07-30",
    compatibilityFlags: ["nodejs_compat"],
  };
  const bindings = { SPLITCH_EVENT_INGEST_TOKEN: token };
  return new Miniflare(
    convertV4MiniflareOptions({
      log: new NoOpLog(),
      handleStructuredLogs() {},
      resourcePersistencePath: storage,
      workers: [
        {
          ...worker,
          name: "evaluation",
          script: scripts.evaluation,
          bindings,
          kvNamespaces: { ASSIGNMENTS_KV: "assignments" },
          durableObjects: { ASSIGNMENT_STORE_WRITER: "AssignmentStoreDurableObjectV2" },
          serviceBindings: { EVENT_INGEST: { name: "ingest", entrypoint: "EvaluationEntrypoint" } },
        },
        {
          ...worker,
          name: "control-plane",
          script: scripts.controlPlane,
          d1Databases: { DB: "control-plane" },
          kvNamespaces: { CONFIG_STORE: "config-store" },
          durableObjects: {
            CONFIG_STORE_WRITER: { className: "ConfigStoreDurableObject", useSQLite: true },
          },
        },
        {
          ...worker,
          name: "ingest",
          script: scripts.ingest,
          bindings: { ...bindings, SPLITCH_PLATFORM_TARGET: "local" },
          kvNamespaces: { CONFIG_STORE: "config-store" },
          durableObjects: {
            ...(frozenRunLookup
              ? {
                  CONFIG_STORE_WRITER: {
                    className: "ConfigStoreDurableObject",
                    scriptName: "control-plane",
                    useSQLite: true,
                  },
                }
              : {}),
            INGEST_ADMISSION_GATE: {
              className: "IngestAdmissionGateDurableObject",
              useSQLite: true,
            },
          },
          queueProducers: queueAvailable ? { RAW_EVENTS_QUEUE: "raw-events-test" } : {},
          queueConsumers: { "raw-events-test": { maxBatchSize: 1 } },
          serviceBindings: {
            async RECORD_EXPOSURE(request: Pick<Request, "json">) {
              rows.push((await request.json()) as Record<string, unknown>);
              return new Response(null, { status: 204 });
            },
          },
        },
      ],
    }),
  );
}
