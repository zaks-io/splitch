import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadWorkerTargets } from "./conformance/wrangler";
import { loadModel } from "./model";
import { assertScheduledDelegation } from "./scheduled-entrypoint";
import { scheduledJobNames, scheduledJobProblems } from "./scheduled-jobs";
import { workerApps } from "./workspace";

describe("Control Plane scheduled jobs", () => {
  it("keeps the integration coordinator and scheduled recovery on every target", () => {
    const targets = loadWorkerTargets().filter(({ worker }) => worker === "control-plane-api");
    for (const { target, bindings, crons } of targets) {
      expect(bindings, target).toContainEqual({
        kind: "durableObject",
        name: "INTEGRATION_DELIVERY",
        className: "IntegrationDeliveryDurableObject",
        script: null,
      });
      expect(crons, target).toEqual(["* * * * *", "0 8 * * *"]);
    }
  });

  it("models exactly the jobs the deployed scheduler starts", async () => {
    const file = join(workerApps["control-plane-api"], "src/scheduled.ts");
    const jobs = scheduledJobNames(readFileSync(file, "utf8"));
    expect(scheduledJobProblems(jobs, (await loadModel()).elements)).toEqual([]);
  });

  it("names an unmodeled job and a stale metadata entry", () => {
    const jobs = scheduledJobNames(`
      function runControlPlaneScheduled(event, env, ctx) {
        const due = scheduledDueWork(env, event);
        const runIfDue = (job, run) => ctx.waitUntil(due.then((work) => work[job] && run()));
        runIfDue("whenDue", () => whenDue(env, new Date()));
        if (event.cron === dailyCron) ctx.waitUntil(due.then(() => newlyScheduled()));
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

  it("finds direct and due-gated method calls while ignoring setup and argument calls", () => {
    expect(
      scheduledJobNames(`
        function runControlPlaneScheduled(event, env, ctx) {
          const repo = createRepository(env.DB);
          const dueWork = scheduledDueWork(env, event, ctx);
          const runIfDue = (job, run) => ctx.waitUntil(dueWork.then((due) => due[job] && run()));
          ctx.waitUntil(repo.auditEvents.pruneBefore(cutoff(event)));
          if (event.cron === dailyCron) {
            ctx.waitUntil(dueWork.then(() => env.SOME_BINDING.rpc()));
          }
          runIfDue("cleanup", () => { return repo.exports.purge(); });
        }
      `),
    ).toEqual(["repo.auditEvents.pruneBefore", "env.SOME_BINDING.rpc", "repo.exports.purge"]);
  });

  it.each([
    ["ctx.waitUntil(pending)", "pending"],
    ['runIfDue("cleanup", cleanup)', "cleanup"],
    ["ctx.waitUntil(cleanup().then(() => report()))", "cleanup().then"],
    ["const defer = ctx.waitUntil", "ctx.waitUntil"],
    ["const defer = runIfDue", "runIfDue"],
    ["ctx[register](cleanup())", "ctx[register]"],
    ["runNewJob(env, event, ctx)", "runNewJob(env, event, ctx)"],
    ["void runNewJob(env)", "void runNewJob(env)"],
    ["dueWork.then(() => runNewJob(env))", "dueWork.then(() => runNewJob(env))"],
    ["const { waitUntil } = ctx; waitUntil(runNewJob())", "const { waitUntil } = ctx"],
    ["ctx.waitUntil(Promise.all([a(), b()]))", "Promise.all"],
    ['ctx.waitUntil(Promise["allSettled"]([a(), b()]))', 'Promise["allSettled"]'],
    ["runIfDue('race', () => globalThis.Promise.race([a(), b()]))", "globalThis.Promise.race"],
    ["const dueWork = scheduledDueWork(runNewJob(), event, ctx)", "runNewJob()"],
    ["const runIfDue = () => runNewJob()", "() => runNewJob()"],
    ["if (ctx.other) ctx.waitUntil(cleanup())", "ctx.other"],
    ["if (event.cron) return cleanup()", "return cleanup()"],
  ])("rejects an unsupported job registration: %s", (registration, unsupported) => {
    expect(() =>
      scheduledJobNames(`function runControlPlaneScheduled(event, env, ctx) { ${registration}; }`),
    ).toThrow(`scheduled.ts: unsupported scheduled job: ${unsupported}`);
  });

  it("throws when it cannot find the scheduler", () => {
    expect(() => scheduledJobNames("export function renamedScheduler() {}")).toThrow(
      "scheduled.ts: cannot find runControlPlaneScheduled",
    );
  });
});

describe("Control Plane scheduled entrypoint", () => {
  it("delegates the deployed scheduled handler to runControlPlaneScheduled", () => {
    const file = join(workerApps["control-plane-api"], "src/index.ts");
    expect(() => assertScheduledDelegation(readFileSync(file, "utf8"))).not.toThrow();
  });

  it.each([
    "runControlPlaneScheduled(event, env, ctx); ctx.waitUntil(env.SOME_BINDING.rpc());",
    "runControlPlaneScheduled(event, env, wrappedContext(ctx));",
  ])("rejects a scheduled handler with unexpected work: %s", (body) => {
    expect(() =>
      assertScheduledDelegation(`
        const handler = { scheduled(event, env, ctx) { ${body} } } satisfies ExportedHandler;
        export default wrapWorkerHandler(handler, {});
      `),
    ).toThrow("index.ts: scheduled() must only forward its arguments to runControlPlaneScheduled");
  });
});
