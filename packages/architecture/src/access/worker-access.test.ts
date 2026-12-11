import { beforeAll, describe, expect, it } from "vitest";
import { loadDeployedWorkers } from "../conformance/wrangler";
import { loadModel, type ModelSnapshot } from "../model";
import { workerApps } from "../workspace";
import { type Access, accessProblems, deriveWorkerAccess, loadD1Triggers } from "./check";
import { workerSourceProgram } from "./program";

const workers = loadDeployedWorkers();

// One test per Worker keeps each program build inside its own timeout; a single hook for all
// eight Workers ran close to its limit on a busy machine.
describe("Worker access to bindings", () => {
  let model: ModelSnapshot;
  let triggers: ReturnType<typeof loadD1Triggers>;
  const accesses: Access[] = [];
  beforeAll(async () => {
    model = await loadModel();
    triggers = loadD1Triggers();
  });

  it.each(workers.map((worker) => [worker.worker, worker] as const))(
    "resolves every %s access to one binding and owner",
    (_, worker) => {
      const program = workerSourceProgram(worker.main, workerApps[worker.worker]);
      const derived = deriveWorkerAccess(program, worker, workers, model, triggers);
      accesses.push(...derived.accesses);
      expect(derived.problems).toEqual([]);
    },
  );

  it("models Worker access to D1, KV, R2, queues, Durable Objects, and service bindings", () => {
    expect(accesses.length).toBeGreaterThan(0);
    expect(accessProblems(model, accesses)).toEqual([]);
  });
});
