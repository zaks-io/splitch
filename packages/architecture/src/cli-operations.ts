import { join } from "node:path";
import ts from "typescript";
import { mutatedSymbols } from "./cli-operation-mutations";
import { type TraceProgram, traceCliOperations } from "./cli-operation-trace";
import { object, type Value } from "./cli-operation-values";
import { calleeName, visit, workerSourceProgram } from "./tinybird-access-program";
import { sourceError } from "./tinybird-access-targets";

interface RegisteredCommand {
  path: readonly string[];
  kind: string;
  operationId: string;
}

export interface CliCommand {
  path: readonly string[];
  operationIds: readonly string[];
}

export function cliCommands(
  directory: string,
  registry: readonly RegisteredCommand[],
  metaCommands: readonly string[],
  sources?: ReadonlyMap<string, string>,
): CliCommand[] {
  const main = join(directory, "execute.ts");
  const { files, checker } = workerSourceProgram(main, directory, sources);
  const entry = files.find((file) => file.fileName === main);
  if (!entry) throw new Error(`${main}: missing CLI dispatch source`);
  const functions = entry.statements.filter(ts.isFunctionDeclaration);
  const program: TraceProgram = {
    checker,
    files: new Set(files),
    mutated: mutatedSymbols(files, checker),
    reached: new Set(),
  };

  function trace(dispatch: string, argument: Value, path: readonly string[]): string[] {
    const fn = functions.find(({ name }) => name?.text === dispatch);
    if (!fn?.body) throw new Error(`${main}: missing CLI dispatcher ${dispatch}`);
    return traceCliOperations(fn, argument, program, path.join(" "));
  }

  const commands = [
    ...registry.map(({ path, kind, operationId }) => {
      const commandPath = object([
        ["length", [path.length]],
        ...path.map((part, index) => [String(index), [part]] as const),
      ]);
      const command = object([
        ["kind", [kind]],
        ["operationId", [operationId]],
        ["path", [commandPath]],
      ]);
      // The registry also names operations invoked through the SDK's dedicated methods.
      return {
        path,
        operationIds: [...new Set([operationId, ...trace("executeCommand", command, path)])],
      };
    }),
    ...metaCommands.map((name) => ({
      path: [name],
      operationIds: trace("executeMeta", object([["metaCommand", [name]]]), [name]),
    })),
  ];
  // A call no command's dispatch reaches (a callback, constructor, or preamble the evaluator
  // doesn't model) would otherwise go unchecked.
  for (const file of files) {
    visit(file, (node) => {
      if (
        ts.isCallExpression(node) &&
        calleeName(node.expression) === "callOperationById" &&
        !program.reached.has(node)
      ) {
        throw sourceError(node, "no CLI command's traced dispatch reaches this callOperationById");
      }
    });
  }
  return commands;
}
