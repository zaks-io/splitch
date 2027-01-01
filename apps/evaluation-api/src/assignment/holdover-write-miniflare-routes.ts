/** Worker entry for the holdover-write harness: `/__test/*` routes that tests use to drive its Durable Objects. */
export const holdoverWriteTestRoutes = `
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // Only calls on one stub are delivered in order; separate calls from the test process can swap.
    if (url.pathname === "/__test/outbox-calls-in-order" && request.method === "POST") {
      const { outboxName, calls } = await request.json();
      const outbox = env.HOLDOVER_WRITE_OUTBOX.get(env.HOLDOVER_WRITE_OUTBOX.idFromName(outboxName));
      const responses = await Promise.all(
        calls.map(({ path, body }) =>
          outbox.fetch("https://holdover-write-outbox.local" + path, {
            method: "POST",
            body: JSON.stringify(body),
          }),
        ),
      );
      return Response.json(responses.map((response) => response.status));
    }
    if (url.pathname === "/__test/deadlock-barrier-status") {
      return Response.json({
        cancelKvDeleteReached: globalThis.__cancelKvDeleteReached,
        ensureRegisterAttempts: globalThis.__ensureRegisterAttempts,
        finalizeInventoryListReached: globalThis.__finalizeInventoryListReached,
        cancelAlarmSnapshotReached: globalThis.__cancelAlarmSnapshotReached,
        preparedAlarmSnapshotReached: globalThis.__preparedAlarmSnapshotReached,
        assignmentWriterPutReached: globalThis.__assignmentWriterPutReached,
      });
    }
    if (url.pathname === "/__test/release-cancel-kv-delete" && request.method === "POST") {
      globalThis.__releaseCancelKvDelete?.();
      return Response.json({ released: true });
    }
    if (url.pathname === "/__test/release-finalize-inventory-list" && request.method === "POST") {
      globalThis.__releaseFinalizeInventoryList?.();
      return Response.json({ released: true });
    }
    if (url.pathname === "/__test/release-cancel-alarm-snapshot" && request.method === "POST") {
      globalThis.__cancelAlarmSnapshotReleased = true;
      return Response.json({ released: true });
    }
    if (url.pathname === "/__test/release-prepared-alarm-snapshot" && request.method === "POST") {
      globalThis.__preparedAlarmSnapshotReleased = true;
      return Response.json({ released: true });
    }
    if (url.pathname === "/__test/release-assignment-writer-put" && request.method === "POST") {
      globalThis.__assignmentWriterPutReleased = true;
      return Response.json({ released: true });
    }
    return new Response("harness", { status: 200 });
  },
};
`;
