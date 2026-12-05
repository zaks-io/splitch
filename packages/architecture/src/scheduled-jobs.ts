import ts from "typescript";
import { type ModelElement, metadataList } from "./model";

const scheduler = "runControlPlaneScheduled";
const scheduledJobs = "splitch.control-plane-api.scheduled-jobs";
const schedulingHelpers = new Set(["integrationDeliveryMode", "scheduledDueWork", "runIfDue"]);

export function scheduledJobNames(sourceText: string): string[] {
  const source = ts.createSourceFile("scheduled.ts", sourceText, ts.ScriptTarget.Latest);
  const handler = source.statements
    .filter(ts.isFunctionDeclaration)
    .find(({ name, body }) => name?.text === scheduler && body !== undefined);
  if (!handler?.body) throw new Error(`scheduled.ts: cannot find ${scheduler}`);

  const jobs = new Set<string>();
  function visit(node: ts.Node): void {
    // The helper's implementation calls its callback. Its call sites name the jobs.
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "runIfDue") return;
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const name = node.expression.text;
      if (!schedulingHelpers.has(name)) jobs.add(name);
    }
    ts.forEachChild(node, visit);
  }
  visit(handler.body);
  return [...jobs];
}

export function scheduledJobProblems(
  jobs: readonly string[],
  elements: readonly ModelElement[],
): string[] {
  const component = elements.find(({ fqn }) => fqn === scheduledJobs);
  if (!component) return [`${scheduledJobs}: scheduled jobs component is missing`];
  const modeled = metadataList(component.metadata, "jobs");
  return [
    ...jobs
      .filter((job) => !modeled.includes(job))
      .map((job) => `${scheduledJobs}: ${job} is missing from jobs metadata`),
    ...modeled
      .filter((job) => !jobs.includes(job))
      .map((job) => `${scheduledJobs}: ${scheduler} does not call ${job}`),
  ];
}
