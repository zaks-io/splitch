import ts from "typescript";
import { member } from "./expressions";
import type { SourceProgram } from "./program";

/** Repository facets can also be injected through a structurally narrower interface. */
export function repositoryFacets({ files, checker }: SourceProgram, directory: string) {
  const index = files.find(({ fileName }) => fileName.endsWith(`${directory}index.ts`));
  const factory = index?.statements.find(
    (node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && node.name?.text === "createRepository",
  );
  const signature = factory && checker.getSignatureFromDeclaration(factory);
  const repository = signature?.getReturnType();

  return (call: ts.CallExpression): ts.SignatureDeclaration | undefined => {
    const operation = member(call.expression);
    if (!repository || !operation) return;
    const facet = member(operation.receiver);
    if (!facet) return;
    const field = repository.getProperty(facet.name);
    if (!field) return;
    const canonical = checker.getTypeOfSymbolAtLocation(field, operation.receiver);
    const actual = checker.getTypeAtLocation(operation.receiver);
    if (!checker.isTypeAssignableTo(canonical, actual)) return;
    return repositoryMethod(canonical, operation.name, call, checker);
  };
}

function repositoryMethod(
  type: ts.Type,
  name: string,
  call: ts.CallExpression,
  checker: ts.TypeChecker,
): ts.SignatureDeclaration | undefined {
  const method = type.getProperty(name);
  const declaration =
    method && checker.getTypeOfSymbolAtLocation(method, call).getCallSignatures()[0]?.declaration;
  return declaration && ts.isFunctionLike(declaration) ? declaration : undefined;
}
