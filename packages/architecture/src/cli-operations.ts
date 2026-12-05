import { join } from "node:path";
import ts from "typescript";
import { traceCliOperations } from "./cli-operation-trace";
import { object, type Value } from "./cli-operation-values";
import { workerSourceProgram } from "./tinybird-access-program";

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
  const sourceFiles = new Set(files);

  function trace(dispatch: string, argument: Value, path: readonly string[]): string[] {
    const fn = functions.find(({ name }) => name?.text === dispatch);
    if (!fn?.body) throw new Error(`${main}: missing CLI dispatcher ${dispatch}`);
    return traceCliOperations(fn, argument, checker, sourceFiles, path.join(" "));
  }

  return [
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
}
