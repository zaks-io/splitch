import { LikeC4 } from "likec4";
import { loadWorkerTargets } from "./conformance/wrangler";
import { architectureDir } from "./workspace";

interface WorkerTarget {
  worker: string;
  target: string;
}

export function loadWranglerTargets(): WorkerTarget[] {
  return loadWorkerTargets().map(({ worker, target }) => ({ worker, target }));
}

export async function loadDeploymentTargets(): Promise<WorkerTarget[]> {
  const workspace = await LikeC4.fromWorkspace(architectureDir, {
    throwIfInvalid: true,
    logger: false,
  });
  const { deployment } = await workspace.computedModel();
  return [...deployment.instances()].flatMap((instance) => {
    const element = instance.element;
    if (element.parent?.id !== "splitch" || !["worker", "webapp"].includes(element.kind)) return [];
    const target = [...instance.ancestors()].find((node) => node.kind === "wranglerTarget");
    if (target === undefined) {
      throw new Error(`${instance.id}: ${element.name} instance has no Wrangler target ancestor`);
    }
    return [{ worker: element.name, target: target.id }];
  });
}

function key({ worker, target }: WorkerTarget): string {
  return `${worker}: ${target}`;
}

export function deploymentCoverageProblems(
  wrangler: readonly WorkerTarget[],
  model: readonly WorkerTarget[],
): string[] {
  const expected = new Set(wrangler.map(key));
  const actual = new Set(model.map(key));
  return [
    ...[...expected]
      .filter((entry) => !actual.has(entry))
      .map((entry) => `${entry}: Wrangler target has no Worker instance in the deployment model`),
    ...[...actual]
      .filter((entry) => !expected.has(entry))
      .map((entry) => `${entry}: modeled Worker instance has no matching Wrangler target`),
  ];
}
