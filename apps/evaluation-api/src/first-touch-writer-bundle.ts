import { build } from "esbuild";

/** Bundles the real assignment Durable Objects with test routes that read and run the writer's alarm. */
export async function writerBundle() {
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        import { AssignmentStoreDurableObjectV2 } from "./src/assignment/assignment-store-do";
        export { HoldoverWriteAppInventoryDurableObject } from "./src/assignment/holdover-write-app-inventory-do";
        export { HoldoverWriteOutboxDurableObject } from "./src/assignment/holdover-write-outbox-do";
        export class Writer extends AssignmentStoreDurableObjectV2 {
          async fetch(request) {
            const path = new URL(request.url).pathname;
            if (path === "/__test/scheduled-alarm") {
              if (request.method === "PUT") await this.ctx.storage.setAlarm(await request.json());
              return Response.json(await this.ctx.storage.getAlarm());
            }
            if (path === "/__test/alarm") {
              await this.alarm();
              return new Response(null, { status: 204 });
            }
            return super.fetch(request);
          }
        }
        export default { fetch() { return new Response(null); } };
      `,
    },
    bundle: true,
    write: false,
    format: "esm",
    external: ["cloudflare:workers"],
  });
  const script = bundle.outputFiles[0]?.text;
  if (script === undefined) throw new Error("Missing first touch Worker bundle");
  return script;
}
