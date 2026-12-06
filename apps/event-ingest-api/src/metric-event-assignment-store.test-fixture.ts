import type { Env } from "./types";

export interface WriterRequest {
  readonly method: string;
  readonly name: string;
  readonly path: string;
}

/**
 * The Assignment Store instance, seeded independently of `ASSIGNMENTS_KV` so a
 * test can reproduce the real ordering: the instance commits first and the KV
 * mirror trails it. The stub serves the scoped Activation reader and the
 * compatibility export, as the deployed writer does.
 */
export function assignmentWriterStub(
  values: Map<string, string>,
  requests: WriterRequest[],
): NonNullable<Env["ASSIGNMENT_STORE_WRITER"]> {
  return {
    idFromName: (name: string) => name as unknown as DurableObjectId,
    get: (id: DurableObjectId) => ({
      async fetch(request: Request) {
        const path = new URL(request.url).pathname;
        requests.push({ method: request.method, name: String(id), path });
        const assignments = JSON.parse(values.get(String(id)) ?? "{}") as Record<string, unknown>;
        if (request.method === "POST" && path === "/activation-winners") {
          const { experimentIds } = (await request.json()) as { experimentIds: string[] };
          return Response.json({
            assignments: Object.fromEntries(
              Object.entries(assignments).filter(([id]) => experimentIds.includes(id)),
            ),
            tombstoned: false,
          });
        }
        if (request.method === "GET" && path === "/export") {
          return Response.json({ assignments, tombstoned: false });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    }),
  };
}
