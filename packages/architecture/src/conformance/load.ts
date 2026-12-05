import { loadModel } from "../model";
import type { ConformanceInputs } from "./check";
import { codeEntrypoints } from "./entrypoints";
import { loadDeployedWorkers } from "./wrangler";

export async function loadConformanceInputs(): Promise<ConformanceInputs> {
  const workers = loadDeployedWorkers();
  const entrypoints = codeEntrypoints(
    new Map(workers.map((worker) => [worker.worker, worker.main])),
  );
  return { workers, entrypoints, model: await loadModel() };
}
