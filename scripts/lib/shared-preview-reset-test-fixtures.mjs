import assert from "node:assert/strict";

export function fixtureKvResult(calls) {
  const callsToList = calls.filter(({ args }) => args.includes("key") && args.includes("list"));
  return { stdout: JSON.stringify(callsToList.length === 1 ? [{ name: "preview-key" }] : []) };
}

export function fixtureD1Result(args, db, firstCleanupCheck) {
  const sql = args[args.indexOf("--command") + 1];
  if (sql?.includes("sqlite_master")) {
    return {
      stdout: JSON.stringify([
        {
          results: [
            { name: "apps" },
            { name: "shared_preview_snapshot_version" },
            { name: "environments" },
            { name: "environment_snapshot_deletions" },
            { name: "environment_snapshot_totals" },
            { name: "d1_migrations" },
            { name: "sqlite_sequence" },
          ],
        },
      ]),
    };
  }
  if (sql?.includes("max(config_version)")) {
    const [create, allocate] = sql.split(";");
    db.exec(create);
    const allocation = db.prepare(allocate).get();
    db.exec("DELETE FROM environments");
    assert.equal(db.prepare(allocate).get().value, allocation.value + 1);
    return { stdout: JSON.stringify([{ results: [allocation] }]) };
  }
  if (sql?.includes("COUNT(*)")) {
    const isCleanup = sql.includes("environment_snapshot_deletions");
    const value = isCleanup && firstCleanupCheck() ? 1 : 0;
    return { stdout: JSON.stringify([{ results: [{ value }] }]) };
  }
}
