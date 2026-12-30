import { posix } from "node:path";

import {
  HANDOFF_CALLS,
  isNode,
  isSite,
  nameOf,
  parseVisits,
  runtimeVisits,
  scopeOf,
  staticString,
  unwrap,
  type AstNode,
  type Visit,
} from "./scan.ts";

const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
const ITERATORS = new Set([
  "every",
  "filter",
  "find",
  "findIndex",
  "flatMap",
  "forEach",
  "map",
  "reduce",
  "some",
  "sort",
]);

type Ref = { file: string; name: string };
type Module = {
  visits: Visit[];
  functions: Map<string, Map<AstNode | undefined, AstNode>>;
  imports: Map<string, Ref>;
  reexports: Map<string, Ref>;
  aliases: Set<string>;
  typeOnly: Set<string>;
};
type Site = { path: string; line: number };
type Flow = "next" | "stop" | "rethrow" | "defer";

function nodes(value: unknown): AstNode[] {
  return Array.isArray(value) ? value.filter(isNode) : [];
}

function member(node: AstNode): string | undefined {
  return nameOf(node["property"], node["computed"]);
}

function named(node: AstNode | undefined): string | undefined {
  return node?.type === "Identifier" ? nameOf(node, false) : undefined;
}

function addFunction(module: Module, visit: Visit): void {
  const { node, up } = visit;
  const name =
    node.type === "FunctionDeclaration"
      ? named(unwrap(node["id"]))
      : up?.node.type === "VariableDeclarator"
        ? named(unwrap(up.node["id"]))
        : undefined;
  if (name === undefined) return;
  const scope = scopeOf(name, visit);
  const byScope = module.functions.get(name) ?? new Map<AstNode | undefined, AstNode>();
  byScope.set(scope, node);
  module.functions.set(name, byScope);
}

function indexBindings(file: string, module: Module, { node, up }: Visit): void {
  const owner = up?.node;
  const source = staticString(owner?.["source"]);
  const local = nameOf(node["local"], false);
  const relative = source?.startsWith(".") === true;
  const target = relative ? posix.join(posix.dirname(file), source) : file;
  if (local === undefined) return;
  if (owner?.type === "ImportDeclaration") {
    if (node["importKind"] === "type" || owner["importKind"] === "type") {
      module.typeOnly.add(local);
      return;
    }
    const name =
      nameOf(node["imported"], false) ??
      (node.type === "ImportNamespaceSpecifier" ? "*" : "default");
    if (relative) module.imports.set(local, { file: target, name });
    if (HANDOFF_CALLS.has(name)) module.aliases.add(local);
  } else if (
    node.type === "ExportSpecifier" &&
    owner?.["exportKind"] !== "type" &&
    node["exportKind"] !== "type"
  ) {
    const name = nameOf(node["exported"], false);
    if (name !== undefined) module.reexports.set(name, { file: target, name: local });
  }
}

function indexModule(file: string, source: string): Module {
  const module: Module = {
    visits: parseVisits(file, source),
    functions: new Map(),
    imports: new Map(),
    reexports: new Map(),
    aliases: new Set(),
    typeOnly: new Set(),
  };
  for (const visit of module.visits) {
    if (FUNCTIONS.has(visit.node.type)) addFunction(module, visit);
    else if (visit.node.type.endsWith("Specifier")) indexBindings(file, module, visit);
  }
  return module;
}

function exported(
  ref: Ref,
  modules: ReadonlyMap<string, Module>,
  seen = new Set<Ref>(),
): AstNode | undefined {
  if (seen.has(ref)) return undefined;
  seen.add(ref);
  const module = modules.get(ref.file);
  const alias = module?.reexports.get(ref.name);
  const local = alias?.name ?? ref.name;
  const redirect =
    alias?.file !== undefined && alias.file !== ref.file ? alias : module?.imports.get(local);
  if (redirect !== undefined) return exported(redirect, modules, seen);
  const program = module?.visits[0]?.node;
  return module?.functions.get(local)?.get(program);
}

function resolve(
  value: unknown,
  visit: Visit,
  module: Module,
  modules: ReadonlyMap<string, Module>,
): AstNode | undefined {
  const node = unwrap(value);
  if (node === undefined) return undefined;
  if (FUNCTIONS.has(node.type)) return node;
  const name = named(node);
  if (name !== undefined) {
    const candidates = module.functions.get(name);
    const ref = module.imports.get(name);
    if (candidates === undefined && ref === undefined) return undefined;
    const scope = scopeOf(name, visit);
    return scope === undefined && ref !== undefined
      ? exported(ref, modules)
      : candidates?.get(scope);
  }
  if (node.type !== "MemberExpression") return undefined;
  const base = named(unwrap(node["object"]));
  const key = member(node);
  if (base === undefined || key === undefined) return undefined;
  const ref = module.imports.get(base);
  return ref?.name === "*" && scopeOf(base, visit) === undefined
    ? exported({ file: ref.file, name: key }, modules)
    : undefined;
}

/** A plain Error cannot take branches reserved for an error subclass. */
function errorTest(value: unknown, caught: string | undefined): boolean | undefined {
  const node = unwrap(value);
  if (node?.type === "UnaryExpression" && node["operator"] === "!") {
    const result = errorTest(node["argument"], caught);
    return result === undefined ? undefined : !result;
  }
  if (
    caught === undefined ||
    node?.type !== "BinaryExpression" ||
    node["operator"] !== "instanceof" ||
    named(unwrap(node["left"])) !== caught
  )
    return undefined;
  const type = named(unwrap(node["right"]));
  return type === undefined ? undefined : type === "Error" || type === "Object";
}

function callsDefer(value: unknown, module: Module, up: Visit): boolean {
  if (!isNode(value)) return false;
  return runtimeVisits(value, up.up).some(
    (visit) =>
      visit.node.type === "CallExpression" &&
      surroundingFunction(visit) === surroundingFunction(up) &&
      isSite(visit, module),
  );
}

function returnsDefer(value: unknown, module: Module): boolean {
  const node = unwrap(value);
  return (
    node?.type === "ObjectExpression" &&
    nodes(node["properties"]).some((property) => isSite({ node: property, up: undefined }, module))
  );
}

function catchFlow(visit: Visit, caught: string | undefined, module: Module): Flow[] {
  const { node } = visit;
  if (node.type === "BlockStatement") {
    let flow: Flow[] = ["next"];
    for (const child of nodes(node["body"])) {
      if (!flow.includes("next")) break;
      flow = [
        ...flow.filter((outcome) => outcome !== "next"),
        ...catchFlow({ node: child, up: visit }, caught, module),
      ];
    }
    return flow;
  }
  if (node.type === "IfStatement") {
    const result = errorTest(node["test"], caught);
    const branch = (value: unknown): Flow[] =>
      isNode(value) ? catchFlow({ node: value, up: visit }, caught, module) : ["next"];
    if (result === true) return branch(node["consequent"]);
    if (result === false) return branch(node["alternate"]);
    return [...branch(node["consequent"]), ...branch(node["alternate"])];
  }
  if (node.type === "ThrowStatement") {
    if (caught !== undefined && named(unwrap(node["argument"])) === caught) return ["rethrow"];
    const expression = unwrap(node["argument"]);
    return expression?.type === "NewExpression" && isSite({ node: expression, up: visit }, module)
      ? ["defer"]
      : ["stop"];
  }
  if (node.type === "ReturnStatement" && returnsDefer(node["argument"], module)) return ["defer"];
  if (callsDefer(node, module, visit)) return ["defer"];
  return [node.type === "ReturnStatement" ? "stop" : "next"];
}

function surroundingFunction(visit: Visit): Visit | undefined {
  for (let at = visit.up; at !== undefined; at = at.up) if (FUNCTIONS.has(at.node.type)) return at;
  return undefined;
}

type Destination = AstNode | "defer" | undefined;

function destination(visit: Visit, module: Module): Destination {
  for (let from = visit, at = visit.up; at !== undefined; from = at, at = at.up) {
    if (FUNCTIONS.has(at.node.type)) return at.node;
    if (at.node.type !== "TryStatement" || from.node !== at.node["block"]) continue;
    const handler = at.node["handler"];
    if (!isNode(handler) || !isNode(handler["body"])) continue;
    const caught = named(unwrap(handler["param"]));
    const flow = catchFlow(
      { node: handler["body"], up: { node: handler, up: at } },
      caught,
      module,
    );
    if (flow.includes("defer")) return "defer";
    if (!flow.includes("rethrow")) return undefined;
  }
  return undefined;
}

type Graph = Map<AstNode, Set<Exclude<Destination, undefined>>>;

function link(graph: Graph, fn: AstNode, to: Destination): void {
  if (to === undefined) return;
  const edges = graph.get(fn) ?? new Set<Exclude<Destination, undefined>>();
  edges.add(to);
  graph.set(fn, edges);
}

/** A callback invoked directly by a wrapper inherits the wrapper's catch or its caller's catch. */
function linkCallbacks(
  graph: Graph,
  call: Visit,
  target: AstNode | undefined,
  to: Destination,
  module: Module,
  modules: ReadonlyMap<string, Module>,
  parameters: ReadonlyMap<AstNode, Map<string, Destination[]>>,
): void {
  const args = nodes(call.node["arguments"]);
  const callee = unwrap(call.node["callee"]);
  const iterator = callee?.type === "MemberExpression" && ITERATORS.has(member(callee) ?? "");
  const params = nodes(target?.["params"]);
  for (const [i, arg] of args.entries()) {
    const key = named(params[i]);
    const invocations =
      target === undefined || key === undefined ? [] : (parameters.get(target)?.get(key) ?? []);
    if (!(iterator && i === 0) && invocations.length === 0) continue;
    const callback = resolve(arg, call, module, modules);
    if (callback === undefined || callback["async"] === true || callback["generator"] === true)
      continue;
    if (iterator && i === 0) link(graph, callback, to);
    for (const effect of invocations) link(graph, callback, effect === target ? to : effect);
  }
}

function parameterCalls(
  modules: ReadonlyMap<string, Module>,
): Map<AstNode, Map<string, Destination[]>> {
  const parameters = new Map<AstNode, Map<string, Destination[]>>();
  for (const module of modules.values()) {
    for (const visit of module.visits) {
      if (visit.node.type !== "CallExpression") continue;
      const name = named(unwrap(visit.node["callee"]));
      const fn = surroundingFunction(visit)?.node;
      if (
        name === undefined ||
        fn === undefined ||
        !nodes(fn["params"]).some((param) => named(param) === name) ||
        scopeOf(name, visit) !== fn
      )
        continue;
      const byName = parameters.get(fn) ?? new Map<string, Destination[]>();
      byName.set(name, [...(byName.get(name) ?? []), destination(visit, module)]);
      parameters.set(fn, byName);
    }
  }
  return parameters;
}

function callGraph(modules: ReadonlyMap<string, Module>): Graph {
  const graph: Graph = new Map();
  const parameters = parameterCalls(modules);
  for (const module of modules.values()) {
    for (const visit of module.visits) {
      if (visit.node.type !== "CallExpression") continue;
      const target = resolve(visit.node["callee"], visit, module, modules);
      const to = destination(visit, module);
      if (
        target !== undefined &&
        target["generator"] !== true &&
        (target["async"] !== true || visit.up?.node.type === "AwaitExpression")
      )
        link(graph, target, to);
      linkCallbacks(graph, visit, target, to, module, modules, parameters);
    }
  }
  return graph;
}

function reachesPython(start: Destination, graph: Graph): boolean {
  const seen = new Set<AstNode>();
  const todo = start === undefined ? [] : [start];
  for (const node of todo) {
    if (node === "defer") return true;
    if (seen.has(node)) continue;
    seen.add(node);
    todo.push(...(graph.get(node) ?? []));
  }
  return false;
}

function actionMessage(value: unknown): boolean {
  const node = unwrap(value);
  if (node?.type === "TemplateLiteral") {
    return nodes(node["quasis"]).some((quasi) =>
      /\baction:/u.test((quasi["value"] as { cooked: string | null }).cooked ?? ""),
    );
  }
  if (node?.type === "BinaryExpression" && node["operator"] === "+")
    return actionMessage(node["left"]) || actionMessage(node["right"]);
  return /\baction:/u.test(staticString(node) ?? "");
}

function throwsAction(visit: Visit, module: Module): boolean {
  if (visit.node.type !== "ThrowStatement") return false;
  const expression = unwrap(visit.node["argument"]);
  return (
    expression?.type === "NewExpression" &&
    named(unwrap(expression["callee"])) === "Error" &&
    scopeOf("Error", visit) === undefined &&
    !module.imports.has("Error") &&
    actionMessage(nodes(expression["arguments"])[0])
  );
}

/**
 * Audit plain action-bearing Errors across direct calls, named imports and synchronous callbacks.
 * Dynamic dispatch and promise chains need runtime evidence, so this is an advisory.
 */
export function scanActionErrors(sources: ReadonlyMap<string, string>): {
  all: Site[];
  hidden: Site[];
} {
  const modules = new Map([...sources].map(([file, source]) => [file, indexModule(file, source)]));
  const graph = callGraph(modules);
  const all: Site[] = [];
  const hidden: Site[] = [];
  for (const [path, module] of modules) {
    const source = sources.get(path) ?? "";
    if (!/action:|\\[ux]/u.test(source)) continue;
    const throws = module.visits.filter((visit) => throwsAction(visit, module));
    throws.sort((a, b) => Number(a.node["start"]) - Number(b.node["start"]));
    for (const visit of throws) {
      const site = { path, line: source.slice(0, Number(visit.node["start"])).split("\n").length };
      all.push(site);
      if (reachesPython(destination(visit, module), graph)) hidden.push(site);
    }
  }
  return { all, hidden };
}
