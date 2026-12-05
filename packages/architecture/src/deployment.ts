import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LikeC4 } from "likec4";
import ts from "typescript";
import { loadDeployedWorkers } from "./conformance/wrangler";
import { architectureDir, repoPath, type WorkerName, workerApps } from "./workspace";

interface WorkerTarget {
  worker: string;
  target: string;
}

function namedTargets(worker: WorkerName): string[] {
  const path = join(workerApps[worker], "wrangler.jsonc");
  const { config, error } = ts.parseConfigFileTextToJson(path, readFileSync(path, "utf8"));
  if (error !== undefined) {
    throw new Error(
      `${repoPath(path)}: ${ts.flattenDiagnosticMessageText(error.messageText, "\n")}`,
    );
  }
  const env: unknown = config.env;
  if (env === undefined) return [];
  if (typeof env !== "object" || env === null || Array.isArray(env)) {
    throw new Error(`${repoPath(path)}: env must be an object`);
  }
  return Object.keys(env);
}

export function loadWranglerTargets(): WorkerTarget[] {
  return loadDeployedWorkers().flatMap(({ worker }) =>
    ["local", ...namedTargets(worker)].map((target) => ({ worker, target })),
  );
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
