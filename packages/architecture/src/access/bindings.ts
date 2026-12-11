import ts from "typescript";
import type { Binding } from "../conformance/wrangler";
import { BindingFlow, singleOrigin } from "./binding-flow";
import { runtimeType } from "./d1";
import { bodyOf, expressionIndex, member, unwrap } from "./expressions";
import { enclosingFunction } from "./ownership";
import { callableName, type SourceProgram, visit } from "./program";

const reads = new Set(["get", "getWithMetadata", "head", "list"]);
const writes = new Set(["put", "delete", "createMultipartUpload", "resumeMultipartUpload"]);
type BindingKind = Exclude<Binding["kind"], "rateLimiter" | "assets" | "d1">;

function supported(binding: Binding): binding is Extract<Binding, { kind: BindingKind }> {
  return binding.kind !== "rateLimiter" && binding.kind !== "assets" && binding.kind !== "d1";
}

function symbolTypes(type: ts.Type): ts.Symbol[] {
  const parts = type.isUnionOrIntersection() ? type.types : [type];
  return [
    ...new Set(
      parts
        .flatMap(({ aliasSymbol, symbol }) => [aliasSymbol, symbol])
        .filter((symbol): symbol is ts.Symbol => symbol !== undefined),
    ),
  ];
}

function methodOn(declaration: ts.Node | undefined, name: string): boolean {
  if (
    !declaration ||
    !(ts.isInterfaceDeclaration(declaration.parent) || ts.isClassLike(declaration.parent))
  )
    return false;
  return declaration.parent.name?.text === name;
}

const platformType: Record<BindingKind, string> = {
  kv: "KVNamespace",
  r2: "R2Bucket",
  queue: "Queue",
  durableObject: "DurableObjectNamespace",
  service: "Fetcher",
};

function envField(node: ts.Declaration): boolean {
  if (!ts.isPropertySignature(node) && !ts.isPropertyDeclaration(node)) return false;
  let container: ts.Node = node.parent;
  while (ts.isTypeLiteralNode(container) || ts.isIntersectionTypeNode(container)) {
    container = container.parent;
  }
  return (
    (ts.isInterfaceDeclaration(container) || ts.isTypeAliasDeclaration(container)) &&
    /(?:Env|Bindings)$/.test(container.name.text)
  );
}

function indexBindingTypes(
  { checker, files }: SourceProgram,
  byName: ReadonlyMap<string, Binding>,
  field: (expression: ts.Expression, name: string) => boolean,
) {
  const byType = new Map<ts.Symbol, Set<string>>();
  function record(name: string, node: ts.Node): void {
    if (!byName.has(name)) return;
    for (const symbol of symbolTypes(checker.getTypeAtLocation(node))) {
      const names = byType.get(symbol) ?? new Set();
      names.add(name);
      byType.set(symbol, names);
    }
  }
  function inspect(node: ts.Node): void {
    if (ts.isPropertySignature(node) && ts.isIdentifier(node.name)) record(node.name.text, node);
    if (ts.isPropertyAccessExpression(node) && field(node.expression, node.name.text)) {
      record(node.name.text, node);
    }
  }
  for (const file of files) visit(file, inspect);
  return (type: ts.Type) =>
    [...new Set(symbolTypes(type).flatMap((symbol) => [...(byType.get(symbol) ?? [])]))]
      .map((name) => byName.get(name))
      .filter((binding) => binding !== undefined);
}

function classify(
  name: string,
  type: ts.Type,
  declared: (kind: BindingKind) => boolean,
): BindingKind | undefined {
  const storage = storageKind(name, declared);
  if (storage) return storage;
  if (name === "send" || name === "sendBatch") return declared("queue") ? "queue" : undefined;
  if (isNamespaceOperation(name, type, declared("durableObject"))) return "durableObject";
  if (name === "fetch" || declared("service")) return "service";
  return undefined;
}

function storageKind(
  name: string,
  declared: (kind: BindingKind) => boolean,
): BindingKind | undefined {
  if (!reads.has(name) && !writes.has(name)) return;
  if (declared("kv")) return "kv";
  return declared("r2") ? "r2" : undefined;
}

function isNamespaceOperation(name: string, type: ts.Type, known: boolean): boolean {
  if (name === "getByName" || (name === "get" && type.getProperty("idFromName"))) return true;
  return known && !["idFromName", "idFromString", "newUniqueId", "jurisdiction"].includes(name);
}

function relationship(store: BindingKind, name: string): "reads" | "writes" | "enqueues" | "rpc" {
  if (store === "queue") return "enqueues";
  if (store === "service" || store === "durableObject") return "rpc";
  return writes.has(name) ? "writes" : "reads";
}

function transparentKvForwarder(call: ts.CallExpression, checker: ts.TypeChecker): boolean {
  const fn = enclosingFunction(call);
  const target = member(call.expression);
  if (!fn || !target || bodyOf(fn) !== call || callableName(fn)?.getText() !== target.name)
    return false;
  const object = ts.isPropertyAssignment(fn.parent) ? fn.parent.parent : fn.parent;
  return (
    ts.isObjectLiteralExpression(object) &&
    ts.isReturnStatement(object.parent) &&
    checker.getTypeAtLocation(target.receiver).symbol?.name === "KVNamespace"
  );
}

function indexedBindings(
  checker: ts.TypeChecker,
  expression: ts.ElementAccessExpression,
  names: Iterable<string>,
) {
  // A patterned Env index can address any deployed binding matching the computed key.
  const receiver = checker.getTypeAtLocation(expression.expression);
  const key = checker.getTypeAtLocation(expression.argumentExpression);
  const typeName = receiver.aliasSymbol?.name ?? receiver.symbol?.name ?? "";
  if (!(key.flags & ts.TypeFlags.TemplateLiteral) || !/(?:Env|Bindings)$/.test(typeName)) return;
  const indices = checker.getIndexInfosOfType(receiver);
  if (!indices.some(({ keyType }) => checker.isTypeAssignableTo(key, keyType))) return;
  return [...names].filter((binding) =>
    checker.isTypeAssignableTo(checker.getStringLiteralType(binding), key),
  );
}

export function bindingOperations(
  program: SourceProgram,
  bindings: readonly Binding[],
  index = expressionIndex(program),
) {
  const { checker } = program;
  const byName = new Map(bindings.filter(supported).map((binding) => [binding.name, binding]));
  function field(expression: ts.Expression, name: string): boolean {
    if (!byName.has(name)) return false;
    const receiver = checker.getNonNullableType(checker.getTypeAtLocation(expression));
    return receiver.getProperty(name)?.declarations?.some(envField) === true;
  }
  const flow = new BindingFlow(program, index, (expression, path) => {
    const [name] = path;
    if (path.length === 1 && name && field(expression, name)) return name;
    if (path.length || !ts.isElementAccessExpression(expression)) return;
    return indexedBindings(checker, expression, byName.keys());
  });
  const candidatesOf = indexBindingTypes(program, byName, field);

  function operations(call: ts.CallExpression) {
    const target = member(unwrap(call.expression));
    if (!target) return [];
    const { receiver, name } = target;
    const type = checker.getNonNullableType(checker.getTypeAtLocation(receiver));
    const signature = checker.getResolvedSignature(call)?.declaration;
    const candidates = candidatesOf(type);
    const declared = (kind: BindingKind) =>
      candidates.some((binding) => binding.kind === kind) ||
      runtimeType(type, platformType[kind]) ||
      methodOn(signature, platformType[kind]);
    const store = classify(name, type, declared);
    const origins = resolveOrigins(call, target, candidates, store, declared);
    return origins.map(({ binding, site }) => ({
      binding,
      site,
      method: name,
      store: store ?? "kv",
      kind: relationship(store ?? "kv", name),
    }));
  }

  function resolveOrigins(
    call: ts.CallExpression,
    { receiver, name }: NonNullable<ReturnType<typeof member>>,
    candidates: readonly Binding[],
    store: BindingKind | undefined,
    declared: (kind: BindingKind) => boolean,
  ) {
    if (!store) return narrowedKv(call, receiver, name);
    const deployed = bindings.filter(({ kind }) => kind === store);
    const inferred = bindingOrigins(call, receiver, name, candidates, store);
    if (store === "service" || store === "durableObject") {
      return rpcOrigins(call, store, inferred, deployed, declared);
    }
    const [sole] = deployed;
    const fallback = deployed.length === 1 && sole ? [{ binding: sole.name, site: call }] : [];
    return singleOrigin(call, inferred.length ? inferred : fallback, store);
  }

  function rpcOrigins(
    call: ts.CallExpression,
    store: BindingKind,
    inferred: ReturnType<typeof flow.resolve>,
    deployed: readonly Binding[],
    declared: (kind: BindingKind) => boolean,
  ) {
    if (!inferred.length && !declared(store)) return [];
    if (store === "service" && !deployed.length) return [];
    return singleOrigin(call, inferred, store);
  }

  function bindingOrigins(
    call: ts.CallExpression,
    receiver: ts.Expression,
    method: string,
    candidates: readonly Binding[],
    store: BindingKind,
  ) {
    const sameType = candidates.filter(({ kind }) => kind === store);
    const [typed] = sameType;
    const exact = typed && sameType.length === 1 && store !== "kv" && store !== "queue";
    const parameter = program.symbolOf(unwrap(receiver))?.valueDeclaration;
    const local =
      parameter && ts.isParameter(parameter) && parameter.parent === enclosingFunction(call);
    if (exact && !local) return [{ binding: typed.name, site: call }];
    const origins = flow
      .resolve(call, receiver, method)
      .filter(({ binding }) => byName.get(binding)?.kind === store);
    return !origins.length && exact ? [{ binding: typed.name, site: call }] : origins;
  }

  // Application interfaces often narrow a binding to just the methods they need.
  function narrowedKv(call: ts.CallExpression, receiver: ts.Expression, name: string) {
    if (!reads.has(name) && !writes.has(name)) return [];
    const resolved = flow
      .resolve(call, receiver, name)
      .filter(({ binding }) => byName.get(binding)?.kind === "kv");
    return resolved.length ? singleOrigin(call, resolved, "kv") : [];
  }

  return {
    operations,
    forwarded: (call: ts.CallExpression) =>
      flow.forwarded.has(call) || transparentKvForwarder(call, checker),
  };
}
