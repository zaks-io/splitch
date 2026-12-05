import { loadModel } from "../model";
import type { WorkerName } from "../workspace";
import type { ConformanceInputs } from "./check";
import { type CodeEntrypoint, codeEntrypoints } from "./entrypoints";
import { loadDeployedWorkers } from "./wrangler";

export async function loadConformanceInputs(): Promise<ConformanceInputs> {
  const workers = loadDeployedWorkers();
  const entrypoints = new Map<WorkerName, CodeEntrypoint[]>(
    workers.map((worker) => [worker.worker, codeEntrypoints(worker.main)]),
  );
  return { workers, entrypoints, model: await loadModel() };
}
