/** Counts the sites in one source file that hand work back to Python, from its AST. */
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

/** Calls that hand off. A new helper name counts once, at the primitive in its body. */
export const HANDOFF_CALLS = new Set([
  "conflictDefer",
  "Defer",
  "defer",
  "deferKeepingReason",
  "deferNow",
  "orDefer",
  "realpathOrDefer",
  "wrapDefer",
]);
// Cheap prefilter: a file without any of these (or an escape that could spell one) has no site.
const MAY_HAND_OFF = /defer|python3|bridge\.py|\\[ux]/iu;
export type AstNode = { type: string; [key: string]: unknown };
type ParseSyncFn = (
  filename: string,
  sourceText: string,
) => { program: AstNode; errors: unknown[] };
function loadParseSync(): ParseSyncFn {
  const knipPkg = realpathSync(
    join(import.meta.dirname, "../../../node_modules/knip/package.json"),
  );
  return (createRequire(knipPkg)("oxc-parser") as { parseSync: ParseSyncFn }).parseSync;
}

const parseSync = loadParseSync();

export function isNode(value: unknown): value is AstNode {
  return (
    typeof value === "object" && value !== null && "type" in value && typeof value.type === "string"
  );
}

// Type syntax never runs, so nothing inside it is a site.
const TYPE_ONLY = new Set([
  "TSInterfaceDeclaration",
  "TSLiteralType",
  "TSTypeAliasDeclaration",
  "TSTypeAnnotation",
  "TSTypeLiteral",
  "TSTypeParameterDeclaration",
  "TSTypeParameterInstantiation",
]);
const WRAPPERS = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
]);
const TESTS = new Set(["endsWith", "includes", "indexOf", "lastIndexOf", "startsWith"]);

// Their value is one of their operands, so a display call receiving one prints the operand.
const PICKS = new Set(["ConditionalExpression", "LogicalExpression"]);
// A display argument is still only shown through these. An array is absent: it is a command vector.
const SHOWN = new Set([
  ...WRAPPERS,
  ...PICKS,
  "BinaryExpression",
  "ObjectExpression",
  "Property",
  "SpreadElement",
  "TemplateLiteral",
]);
// A `var` anywhere inside one of these, short of a nested one, binds in all of it.
const VAR_SCOPES = new Set([
  "ArrowFunctionExpression",
  "FunctionDeclaration",
  "FunctionExpression",
  "Program",
  "StaticBlock",
  "TSModuleDeclaration",
]);

export type Visit = { node: AstNode; up: Visit | undefined };

export function unwrap(value: unknown): AstNode | undefined {
  let node = isNode(value) ? value : undefined;
  while (node !== undefined && WRAPPERS.has(node.type))
    node = isNode(node["expression"]) ? node["expression"] : undefined;
  return node;
}

/** The value of a string literal or a template without expressions. */
export function staticString(value: unknown): string | undefined {
  const node = unwrap(value);
  if (node?.type === "Literal")
    return typeof node["value"] === "string" ? node["value"] : undefined;
  if (node?.type !== "TemplateLiteral" || (node["expressions"] as unknown[]).length > 0)
    return undefined;
  const [quasi] = node["quasis"] as Array<{ value: { cooked: string | null } }>;
  return quasi?.value.cooked ?? undefined;
}

/** A property or member name: written out, or a computed static string. Never a variable. */
export function nameOf(key: unknown, computed: unknown): string | undefined {
  if (computed !== true && isNode(key) && typeof key["name"] === "string") return key["name"];
  return staticString(key);
}

function calleeName(callee: unknown): string | undefined {
  const node = unwrap(callee);
  if (node?.type === "Identifier") return String(node["name"]);
  return node?.type === "MemberExpression" ? nameOf(node["property"], node["computed"]) : undefined;
}

function isCall(node: AstNode): boolean {
  return node.type === "CallExpression" || node.type === "NewExpression";
}

function isTransportText(text: string | undefined): boolean {
  return text === "python3" || /(?:^|[/\\])bridge\.py$/u.test(text ?? "");
}

/** `a.b.c` for an identifier or a chain of static member names. */
function pathOf(value: unknown): string | undefined {
  const node = unwrap(value);
  if (node?.type === "Identifier") return String(node["name"]);
  if (node?.type !== "MemberExpression") return undefined;
  const object = pathOf(node["object"]);
  const name = nameOf(node["property"], node["computed"]);
  return object === undefined || name === undefined ? undefined : `${object}.${name}`;
}

/** `console.*` and writes to the standard streams only show their arguments. */
function isDisplay(call: AstNode): boolean {
  const path = pathOf(call["callee"]) ?? "";
  return /^(?:console\.[^.]+|process\.std(?:out|err)\.write)$/u.test(path);
}

/** Comparisons, string tests, `case` labels and keys name a runtime without running it. */
function isMention(parent: AstNode, child: AstNode): boolean {
  if (parent.type === "SwitchCase") return true;
  if (parent.type === "BinaryExpression") return /^[!=]==?$/u.test(String(parent["operator"]));
  if (isCall(parent)) return TESTS.has(calleeName(parent["callee"]) ?? "");
  return parent.type === "Property" && parent["key"] === child;
}

/** Binding paths handed to a call or vector, each with the scopes that declare its first name. */
type Passed = ReadonlyMap<string, ReadonlySet<AstNode | undefined>>;

/** Whether a call or argument vector receives the binding or object property `parent` fills. */
function isReceived(parent: Visit, passed: Passed): boolean {
  const names: string[] = [];
  for (let above: Visit | undefined = parent; above !== undefined; above = above.up) {
    const { node } = above;
    if (node.type === "Property") {
      const name = nameOf(node["key"], node["computed"]);
      if (name === undefined) return false;
      names.unshift(name);
    } else if (node.type === "VariableDeclarator") {
      const bound = pathOf(node["id"]);
      if (bound === undefined) return false;
      // The whole binding, or any member on the way down to this value.
      const scope = scopeOf(bound.split(".")[0] ?? "", above);
      return [bound, ...names].some((_, at, all) =>
        Boolean(passed.get(all.slice(0, at + 1).join("."))?.has(scope)),
      );
    } else if (node.type !== "ObjectExpression" && !WRAPPERS.has(node.type)) {
      return false;
    }
  }
  return false;
}

/** A label is a binding or property value that no call or argument vector receives. */
function isLabel(parent: Visit, passed: Passed): boolean {
  const { type } = parent.node;
  if (type !== "VariableDeclarator" && type !== "Property" && type !== "PropertyDefinition")
    return false;
  if (isReceived(parent, passed)) return false;
  for (let above = parent.up; above !== undefined; above = above.up)
    if (isCall(above.node)) return false;
  return true;
}

/**
 * A `python3` or `bridge.py` string that can reach a process. Argument vectors count even when only
 * printed (replay and `--help` commands): each tells the reader to run Python, so each needs a
 * native replacement.
 */
function isTransport({ node, up }: Visit, passed: Passed): boolean {
  // A wrapper reads as its expression, which is visited and counted on its own.
  if (WRAPPERS.has(node.type) || !isTransportText(staticString(node))) return false;
  let child = node;
  let parent = up;
  while (parent !== undefined && WRAPPERS.has(parent.node.type)) {
    child = parent.node;
    parent = parent.up;
  }
  if (parent === undefined) return true;
  if (isMention(parent.node, child) || isLabel(parent, passed)) return false;
  while (parent !== undefined && SHOWN.has(parent.node.type)) parent = parent.up;
  return parent === undefined || !(isCall(parent.node) && isDisplay(parent.node));
}

/** The names a parameter or declaration pattern binds. */
function boundNames(pattern: unknown): string[] {
  if (Array.isArray(pattern)) return pattern.flatMap(boundNames);
  if (!isNode(pattern)) return [];
  if (pattern.type === "Identifier") return [String(pattern["name"])];
  if (pattern.type === "ObjectPattern") return boundNames(pattern["properties"]);
  if (pattern.type === "ArrayPattern") return boundNames(pattern["elements"]);
  if (pattern.type === "Property") return boundNames(pattern["value"]);
  if (pattern.type === "AssignmentPattern") return boundNames(pattern["left"]);
  if (pattern.type === "RestElement") return boundNames(pattern["argument"]);
  return pattern.type === "TSParameterProperty" ? boundNames(pattern["parameter"]) : [];
}

function declaredNames(statement: AstNode): string[] {
  return (statement["declarations"] as AstNode[]).flatMap((item) => boundNames(item["id"]));
}

/** The `var` names under `value` that hoist to the enclosing function or module. */
function hoisted(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(hoisted);
  if (!isNode(value) || VAR_SCOPES.has(value.type)) return [];
  const own =
    value.type === "VariableDeclaration" && value["kind"] === "var" ? declaredNames(value) : [];
  return [...own, ...Object.values(value).flatMap(hoisted)];
}

/**
 * The names `node` binds at run time whatever their value, as seen from its child `from`:
 * parameters, `catch` and `var`. A function's body `var` is invisible to its parameter defaults.
 */
function opaqueIn(node: AstNode, from?: AstNode): string[] {
  const inBody = !("params" in node) || from === node["body"];
  return [
    ...boundNames(node["params"]),
    ...boundNames(node["param"]),
    ...(VAR_SCOPES.has(node.type) && inBody ? hoisted(node["body"]) : []),
  ];
}

/** Every name `node` itself declares for the code inside its child `from`. */
function declaredIn(node: AstNode, from?: AstNode): string[] {
  const statements = [node["body"], node["consequent"], node["init"], node["left"]].flat();
  return [
    ...opaqueIn(node, from),
    ...(node.type === "FunctionExpression" ? boundNames(node["id"]) : []),
    // The cases share one scope, which the discriminant is outside of.
    ...(node.type === "SwitchStatement" && from !== node["discriminant"]
      ? (node["cases"] as AstNode[]).flatMap((item) => declaredIn(item))
      : []),
    ...statements.filter(isNode).flatMap((item) => {
      const exported = item.type === "ExportNamedDeclaration" ? item["declaration"] : undefined;
      const statement = isNode(exported) ? exported : item;
      if (statement.type === "VariableDeclaration")
        return statement["kind"] === "var" ? [] : declaredNames(statement);
      const named = ["ClassDeclaration", "FunctionDeclaration"].includes(statement.type);
      return named ? boundNames(statement["id"]) : [];
    }),
  ];
}

/** The nearest ancestor whose `names` include `name`. */
export function scopeOf(name: string, visit: Visit, names = declaredIn): AstNode | undefined {
  for (let from = visit, above = visit.up; above !== undefined; from = above, above = above.up)
    if (names(above.node, from.node).includes(name)) return above.node;
  return undefined;
}

type Imports = { aliases: ReadonlySet<string>; typeOnly: ReadonlySet<string> };

/**
 * Whether calling the bare `name` reaches a primitive. A local function or `const` with a primitive's
 * own name is that module's helper and counts; an alias counts only when nothing local shadows it.
 */
function isPrimitive(name: string, visit: Visit, { aliases, typeOnly }: Imports): boolean {
  const scope = scopeOf(name, visit);
  if (!HANDOFF_CALLS.has(name)) return aliases.has(name) && scope === undefined;
  // Only the nearest declaration decides; a `type` import matters when none is nearer.
  if (scope === undefined) return !typeOnly.has(name);
  return scopeOf(name, visit, opaqueIn) !== scope;
}

export function isSite(visit: Visit, imports: Imports): boolean {
  const { node } = visit;
  if (isCall(node)) {
    const callee = unwrap(node["callee"]);
    const name = calleeName(callee) ?? "";
    if (callee?.type === "Identifier") return isPrimitive(name, visit, imports);
    return HANDOFF_CALLS.has(name);
  }
  if (node.type !== "Property") return false;
  const name = nameOf(node["key"], node["computed"]);
  return (name === "status" || name === "kind") && staticString(node["value"]) === "defer";
}

/** Every runtime node with its ancestors. */
export function runtimeVisits(program: AstNode, parent?: Visit): Visit[] {
  const all: Visit[] = [];
  const stack: Array<{ value: unknown; up: Visit | undefined }> = [{ value: program, up: parent }];
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    const { value, up } = item;
    if (typeof value !== "object" || value === null) continue;
    let inner = up;
    if (isNode(value)) {
      if (TYPE_ONLY.has(value.type)) continue;
      inner = { node: value, up };
      all.push(inner);
    }
    for (const child of Object.values(value)) stack.push({ value: child, up: inner });
  }
  return all;
}

export function parseVisits(file: string, source: string): Visit[] {
  const { program, errors } = parseSync(file, source);
  if (errors.length > 0) throw new Error(`cannot parse ${file}; action: pnpm -C engine typecheck`);
  return runtimeVisits(program);
}

export function countHandoffs(file: string, source: string): number {
  if (!MAY_HAND_OFF.test(source)) return 0;
  const all = parseVisits(file, source);
  // Local names of imported primitives, and bindings handed to a call or an argument vector.
  const aliases = new Set<string>();
  const typeOnly = new Set<string>();
  const passed = new Map<string, Set<AstNode | undefined>>();
  for (const visit of all) {
    const { node, up } = visit;
    if (node.type.startsWith("Import") && node.type.endsWith("Specifier")) {
      // Only a named specifier has `imported`; default and namespace ones are never aliases.
      const imported = nameOf(node["imported"], false);
      const local = isNode(node["local"]) ? String(node["local"]["name"]) : "";
      if (node["importKind"] === "type" || up?.node["importKind"] === "type") typeOnly.add(local);
      else if (HANDOFF_CALLS.has(imported ?? "")) aliases.add(local);
    } else if (
      up !== undefined &&
      (up.node.type === "ArrayExpression" ||
        (isCall(up.node) && up.node["callee"] !== node && !isDisplay(up.node)))
    ) {
      const path = pathOf(node);
      if (path === undefined) continue;
      const scopes = passed.get(path) ?? new Set<AstNode | undefined>();
      passed.set(path, scopes.add(scopeOf(path.split(".")[0] ?? "", visit)));
    }
  }
  const imports = { aliases, typeOnly };
  return all.filter((visit) => isSite(visit, imports) || isTransport(visit, passed)).length;
}
