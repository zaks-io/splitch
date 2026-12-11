import ts from "typescript";
import { BindingFlow, singleOrigin } from "./binding-flow";
import { bodyOf, type expressionIndex, member, unwrap } from "./expressions";
import { sourceError } from "./ownership";
import { addToIndex, type SourceProgram } from "./program";

const factoryName = "createRepository";

export function repositoryFacets(
  program: SourceProgram,
  directory: string,
  index: ReturnType<typeof expressionIndex>,
) {
  const { files, checker, symbolOf } = program;
  const entry = files.find(({ fileName }) => fileName.endsWith(`${directory}index.ts`));
  if (!entry) return () => [];
  const module = checker.getSymbolAtLocation(entry);
  const factory =
    module && checker.getExportsOfModule(module).find(({ name }) => name === factoryName);
  const declaration = factory?.valueDeclaration;
  if (!declaration) throw sourceError(entry, "cannot find createRepository export");

  const repository = checker
    .getTypeOfSymbolAtLocation(factory, declaration)
    .getCallSignatures()[0]
    ?.getReturnType();
  if (!repository) throw sourceError(declaration, "cannot determine Repository type");

  const facets = new Map<string, ts.Type>();
  const byMethod = new Map<string, ts.Type[]>();

  function collect(type: ts.Type, path: readonly string[], seen: Set<ts.Type>) {
    if (seen.has(type)) return;
    facets.set(JSON.stringify(path), type);
    const next = new Set(seen).add(type);
    for (const field of type.getProperties()) collectField(type, field, path, next);
  }

  function collectField(
    type: ts.Type,
    field: ts.Symbol,
    path: readonly string[],
    seen: Set<ts.Type>,
  ) {
    const origin = field.valueDeclaration ?? field.declarations?.[0];
    if (!origin?.getSourceFile().fileName.includes(directory)) return;
    const value = checker.getTypeOfSymbolAtLocation(field, origin);
    if (value.getCallSignatures().length) addToIndex(byMethod, field.name, type);
    else if (value.flags & ts.TypeFlags.Object) collect(value, [...path, field.name], seen);
  }

  collect(repository, [], new Set());
  const flow = new BindingFlow(program, index, (expression, path) => {
    if (!ts.isCallExpression(expression) || symbolOf(expression.expression) !== factory) return;
    const key = JSON.stringify(path);
    return facets.has(key) ? key : undefined;
  });

  return (call: ts.CallExpression) => {
    const operation = member(unwrap(call.expression));
    if (!operation) return [];
    const { receiver, name } = operation;
    const candidates = byMethod.get(name);
    if (!candidates) return [];

    const origins = flow.resolve(call, receiver);
    if (!origins.length && !isUnresolvedFacet(call, receiver, candidates)) return [];

    return singleOrigin(call, origins, "D1 Repository").map(({ binding, site }) => {
      const type = facets.get(binding);
      const method = type?.getProperty(name);
      const signature =
        method && checker.getTypeOfSymbolAtLocation(method, call).getCallSignatures()[0];
      const declaration = signature?.declaration;
      if (!type || !declaration || !ts.isFunctionLike(declaration)) {
        throw sourceError(call, `cannot resolve Repository method ${name} on ${binding}`);
      }
      const field = method?.valueDeclaration;
      const forwarded = field && ts.isPropertyAssignment(field) && member(field.initializer);
      const receiverType = forwarded ? checker.getTypeAtLocation(forwarded.receiver) : type;
      return { declaration, type: receiverType, site };
    });
  };

  function isUnresolvedFacet(
    call: ts.CallExpression,
    receiver: ts.Expression,
    candidates: ts.Type[],
  ) {
    const signature = checker.getResolvedSignature(call)?.declaration;
    if (signature && ts.isFunctionLike(signature) && bodyOf(signature)) return false;
    const type = checker.getNonNullableType(checker.getTypeAtLocation(receiver));
    return candidates.some((facet) => checker.isTypeAssignableTo(facet, type));
  }
}
