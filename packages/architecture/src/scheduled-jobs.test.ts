import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadModel } from "./model";
import { scheduledJobNames, scheduledJobProblems } from "./scheduled-jobs";
import { workerApps } from "./workspace";

describe("Control Plane scheduled jobs", () => {
  it("models exactly the jobs the deployed scheduler starts", async () => {
    const file = join(workerApps["control-plane-api"], "src/scheduled.ts");
    const jobs = scheduledJobNames(readFileSync(file, "utf8"));
    expect(scheduledJobProblems(jobs, (await loadModel()).elements)).toEqual([]);
  });

  it("names an unmodeled job and a stale metadata entry", () => {
    const jobs = scheduledJobNames(`
      function runControlPlaneScheduled(event, env, ctx) {
        const mode = integrationDeliveryMode(env);
        const due = scheduledDueWork(env, event);
        const runIfDue = (job, run) => ctx.waitUntil(due.then((work) => work[job] && run()));
        runIfDue("whenDue", () => whenDue(env, new Date()));
        if (mode === "cron") ctx.waitUntil(due.then(() => newlyScheduled()));
        else ctx.waitUntil(onSchedule());
      }
      function unrelated() { ignored(); }
    `);
    const fqn = "splitch.control-plane-api.scheduled-jobs";
    const elements = [
      { fqn, kind: "component", metadata: { jobs: ["whenDue", "onSchedule", "obsoleteJob"] } },
    ];
    expect(scheduledJobProblems(jobs, elements)).toEqual([
      `${fqn}: newlyScheduled is missing from jobs metadata`,
      `${fqn}: runControlPlaneScheduled does not call obsoleteJob`,
    ]);
  });

  it("throws when it cannot find the scheduler", () => {
    expect(() => scheduledJobNames("export function renamedScheduler() {}")).toThrow(
      "scheduled.ts: cannot find runControlPlaneScheduled",
    );
  });
});
