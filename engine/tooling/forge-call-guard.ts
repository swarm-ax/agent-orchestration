import { globSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

/**
 * Approved direct forge callers outside `src/singleflight/forge-client.ts`.
 * Paths are POSIX-normalized relative to `engine/`.
 */
export const APPROVED_FORGE_CALLERS: Readonly<Record<string, string>> = {
  "src/singleflight/forge-client.ts": "Shared ForgeClient gateway.",
  "src/receipt-head.ts":
    "Legacy gh pr view head verification pending ForgeClient migration (#610).",
  "src/commands/plans/item-sync-forge.ts":
    "Synchronous item sync gh api graphql probe matching orch_item_refs.py (defers on returned states; honors PATH stubs).",
};

export type ForgeCallViolation = {
  file: string;
  line: number;
  kind: "direct-github-api-url" | "direct-gh-subprocess" | "direct-fetch-call";
  snippet: string;
};

type AstNode = { type: string; start?: number; end?: number; [key: string]: unknown };
type ParseSyncFn = (filename: string, sourceText: string) => { program: AstNode };
type BindingKind =
  | "cp_ns"
  | "cp_fn"
  | "mod_ns"
  | "mk_req"
  | "req_fn"
  | "fetch_fn"
  | "global_obj"
  | "other";
type ScanCtx = {
  file: string;
  source: string;
  lineStarts: number[];
  violations: ForgeCallViolation[];
};

const API_GITHUB_URL_PATTERN = /https?:\/\/api\.github\.com\b|\bapi\.github\.com\b/u;
const GH_COMMAND_PATTERN = /^gh(?:\s|$)/u;
const CHILD_PROCESS_MODULES = new Set(["node:child_process", "child_process"]);
const MODULE_SPECIFIERS = new Set(["node:module", "module"]);
const SUBPROCESS_FNS = new Set([
  "spawn",
  "spawnSync",
  "execFile",
  "execFileSync",
  "exec",
  "execSync",
]);
const GLOBAL_OBJECTS = new Set(["globalThis", "global", "window", "self"]);
const WRAPPERS = new Set([
  "ChainExpression",
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
]);
const SKIP_KEYS = new Set(["type", "start", "end", "loc", "span"]);
const SCOPES = new Set([
  "BlockStatement",
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "CatchClause",
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
]);

function loadParseSync(): ParseSyncFn {
  const engineRoot = join(import.meta.dirname, "..");
  const knipPkg = realpathSync(join(engineRoot, "node_modules", "knip", "package.json"));
  const req = createRequire(knipPkg);
  return (req("oxc-parser") as { parseSync: ParseSyncFn }).parseSync;
}

const parseSync = loadParseSync();

function isNode(value: unknown): value is AstNode {
  return (
    typeof value === "object" && value !== null && "type" in value && typeof value.type === "string"
  );
}

function asNodeArray(value: unknown): AstNode[] {
  return Array.isArray(value) ? value.filter(isNode) : [];
}

function unwrap(node: AstNode | undefined): AstNode | undefined {
  let current = node;
  while (current !== undefined) {
    if (WRAPPERS.has(current.type))
      current = isNode(current.expression) ? current.expression : undefined;
    else if (current.type === "AwaitExpression")
      current = isNode(current.argument) ? current.argument : undefined;
    else break;
  }
  return current;
}

function staticPropertyName(node: AstNode): string | undefined {
  const prop = isNode(node.property) ? node.property : undefined;
  if (node.computed !== true && prop?.type === "Identifier" && typeof prop.name === "string")
    return prop.name;
  return node.computed === true && prop?.type === "Literal" && typeof prop.value === "string"
    ? prop.value
    : undefined;
}

function staticStringValue(node: AstNode | undefined): string | undefined {
  const target = unwrap(node);
  if (target === undefined) return undefined;
  if (target.type === "Literal" && typeof target.value === "string") return target.value;
  if (target.type === "TemplateLiteral") {
    const quasis = asNodeArray(target.quasis);
    const first = quasis[0];
    if (first !== undefined && isNode(first.value) && typeof first.value.cooked === "string") {
      return first.value.cooked;
    }
  }
  return undefined;
}

function buildLineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineAt(starts: readonly number[], offset: number): number {
  let [lo, hi] = [0, starts.length - 1];
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((starts[mid] ?? 0) <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(1, hi + 1);
}

class Scope {
  readonly #parent: Scope | undefined;
  readonly #bindings = new Map<string, BindingKind>();
  constructor(parent?: Scope) {
    this.#parent = parent;
  }
  set(name: string, kind: BindingKind): void {
    this.#bindings.set(name, kind);
  }
  get(name: string): BindingKind | undefined {
    const local = this.#bindings.get(name);
    if (local !== undefined) return local;
    if (this.#parent !== undefined) return this.#parent.get(name);
    if (name === "fetch") return "fetch_fn";
    return GLOBAL_OBJECTS.has(name) ? "global_obj" : name === "require" ? "req_fn" : undefined;
  }
}

function resolveMemberKind(
  objKind: BindingKind | undefined,
  prop: string | undefined,
): BindingKind | undefined {
  if (prop === undefined) return undefined;
  if (objKind === "cp_ns" && SUBPROCESS_FNS.has(prop)) return "cp_fn";
  if (objKind === "global_obj" && prop === "fetch") return "fetch_fn";
  return objKind === "mod_ns" && prop === "createRequire" ? "mk_req" : undefined;
}

function resolveExprKind(node: AstNode | undefined, scope: Scope): BindingKind | undefined {
  const target = unwrap(node);
  if (target === undefined) return undefined;
  if (target.type === "Identifier" && typeof target.name === "string")
    return scope.get(target.name);
  if (target.type === "ImportExpression") {
    const arg = staticStringValue(isNode(target.source) ? target.source : undefined);
    return arg !== undefined && CHILD_PROCESS_MODULES.has(arg) ? "cp_ns" : undefined;
  }
  if (target.type === "MemberExpression") {
    return resolveMemberKind(
      resolveExprKind(isNode(target.object) ? target.object : undefined, scope),
      staticPropertyName(target),
    );
  }
  if (target.type !== "CallExpression") return undefined;
  const calleeKind = resolveExprKind(isNode(target.callee) ? target.callee : undefined, scope);
  if (calleeKind === "mk_req") return "req_fn";
  if (calleeKind !== "req_fn") return undefined;
  const arg = staticStringValue(asNodeArray(target.arguments)[0]);
  return arg !== undefined && CHILD_PROCESS_MODULES.has(arg) ? "cp_ns" : undefined;
}

function nodeKeyName(node: AstNode | undefined): string | undefined {
  if (node?.type === "Identifier" && typeof node.name === "string") return node.name;
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  return undefined;
}

function bindObjectPattern(pattern: AstNode, kind: BindingKind, scope: Scope): void {
  for (const prop of asNodeArray(pattern.properties)) {
    if (prop.type === "RestElement") {
      bindPattern(isNode(prop.argument) ? prop.argument : undefined, "other", scope);
      continue;
    }
    const keyName = nodeKeyName(isNode(prop.key) ? prop.key : undefined);
    const valKind = resolveMemberKind(kind, keyName) ?? "other";
    bindPattern(isNode(prop.value) ? prop.value : undefined, valKind, scope);
  }
}

function bindPattern(pattern: AstNode | undefined, kind: BindingKind, scope: Scope): void {
  if (pattern === undefined) return;
  if (pattern.type === "Identifier" && typeof pattern.name === "string") {
    scope.set(pattern.name, kind);
  } else if (pattern.type === "AssignmentPattern") {
    bindPattern(isNode(pattern.left) ? pattern.left : undefined, kind, scope);
  } else if (pattern.type === "ObjectPattern") {
    bindObjectPattern(pattern, kind, scope);
  } else if (pattern.type === "ArrayPattern") {
    for (const elem of asNodeArray(pattern.elements)) bindPattern(elem, "other", scope);
  }
}

function bindImportSpec(spec: AstNode, sourceKind: "cp" | "mod" | "other", scope: Scope): void {
  if (spec.importKind === "type") return;
  const local = nodeKeyName(isNode(spec.local) ? spec.local : undefined);
  if (local === undefined) return;
  if (sourceKind === "other") {
    scope.set(local, "other");
  } else if (spec.type === "ImportNamespaceSpecifier" || spec.type === "ImportDefaultSpecifier") {
    scope.set(local, sourceKind === "cp" ? "cp_ns" : "mod_ns");
  } else {
    const imported =
      spec.type === "ImportSpecifier"
        ? nodeKeyName(isNode(spec.imported) ? spec.imported : undefined)
        : undefined;
    if (sourceKind === "cp" && imported !== undefined && SUBPROCESS_FNS.has(imported))
      scope.set(local, "cp_fn");
    else if (sourceKind === "mod" && imported === "createRequire") scope.set(local, "mk_req");
    else scope.set(local, "other");
  }
}

function registerImport(node: AstNode, scope: Scope): void {
  if (node.importKind === "type") return;
  const source = isNode(node.source) ? node.source.value : undefined;
  if (typeof source !== "string") return;
  const sourceKind = CHILD_PROCESS_MODULES.has(source)
    ? "cp"
    : MODULE_SPECIFIERS.has(source)
      ? "mod"
      : "other";
  for (const spec of asNodeArray(node.specifiers)) bindImportSpec(spec, sourceKind, scope);
}

function collectScopeBindings(stmts: readonly AstNode[], scope: Scope): void {
  for (const stmt of stmts) {
    if (stmt.type === "ImportDeclaration") registerImport(stmt, scope);
    else if (
      stmt.type === "FunctionDeclaration" &&
      isNode(stmt.id) &&
      typeof stmt.id.name === "string"
    )
      scope.set(stmt.id.name, "other");
    else if (stmt.type === "VariableDeclaration") {
      for (const decl of asNodeArray(stmt.declarations)) {
        const initKind =
          resolveExprKind(isNode(decl.init) ? decl.init : undefined, scope) ?? "other";
        bindPattern(isNode(decl.id) ? decl.id : undefined, initKind, scope);
      }
    } else if (stmt.type === "ExportNamedDeclaration" && isNode(stmt.declaration))
      collectScopeBindings([stmt.declaration], scope);
  }
}

function snippetAt(src: string, n: AstNode): string {
  const s = typeof n.start === "number" ? n.start : 0;
  return src
    .slice(s, typeof n.end === "number" ? n.end : s)
    .replaceAll(/\s+/gu, " ")
    .trim()
    .slice(0, 120);
}

function checkNode(node: AstNode, scope: Scope, ctx: ScanCtx): void {
  const report = (kind: ForgeCallViolation["kind"], target: AstNode): void => {
    const start = typeof target.start === "number" ? target.start : 0;
    ctx.violations.push({
      file: ctx.file,
      line: lineAt(ctx.lineStarts, start),
      kind,
      snippet: snippetAt(ctx.source, target),
    });
  };
  const str =
    node.type === "Literal" && typeof node.value === "string"
      ? node.value
      : node.type === "TemplateElement" &&
          isNode(node.value) &&
          typeof node.value.cooked === "string"
        ? node.value.cooked
        : undefined;
  if (str !== undefined && API_GITHUB_URL_PATTERN.test(str)) report("direct-github-api-url", node);
  else if (node.type === "CallExpression") {
    const calleeKind = resolveExprKind(isNode(node.callee) ? node.callee : undefined, scope);
    if (calleeKind === "fetch_fn") report("direct-fetch-call", node);
    else if (calleeKind === "cp_fn") {
      const cmd = staticStringValue(asNodeArray(node.arguments)[0]);
      if (cmd !== undefined && GH_COMMAND_PATTERN.test(cmd)) report("direct-gh-subprocess", node);
    }
  }
}

function enterScope(node: AstNode, parentScope: Scope): Scope {
  if (!SCOPES.has(node.type)) return parentScope;
  const scope = new Scope(parentScope);
  for (const param of asNodeArray(node.params)) bindPattern(param, "other", scope);
  if (isNode(node.param)) bindPattern(node.param, "other", scope);
  if (node.type === "ForOfStatement" || node.type === "ForInStatement") {
    const left = isNode(node.left) ? node.left : undefined;
    if (left?.type === "VariableDeclaration") {
      for (const decl of asNodeArray(left.declarations)) {
        bindPattern(isNode(decl.id) ? decl.id : undefined, "other", scope);
      }
    }
  }
  if (node.type === "BlockStatement") collectScopeBindings(asNodeArray(node.body), scope);
  return scope;
}

function walkNode(node: AstNode, parentScope: Scope, ctx: ScanCtx): void {
  if (node.type.startsWith("TSType") || node.type === "TSInterfaceDeclaration") return;
  const scope = enterScope(node, parentScope);
  if (node.type === "VariableDeclarator") {
    const initKind = resolveExprKind(isNode(node.init) ? node.init : undefined, scope) ?? "other";
    bindPattern(isNode(node.id) ? node.id : undefined, initKind, scope);
  }
  checkNode(node, scope, ctx);
  for (const [key, value] of Object.entries(node)) {
    if (SKIP_KEYS.has(key)) continue;
    for (const child of Array.isArray(value) ? value : [value]) {
      if (isNode(child)) walkNode(child, scope, ctx);
    }
  }
}

function normalizePath(path: string): string {
  return path.replaceAll("\\", "/");
}

export function scanSourceForDirectForgeCalls(
  file: string,
  source: string,
  allowlist: Readonly<Record<string, string>> = APPROVED_FORGE_CALLERS,
): ForgeCallViolation[] {
  const normalized = normalizePath(file);
  if (/\.test\.[cm]?[jt]s$/u.test(normalized)) return [];
  if (Object.hasOwn(allowlist, normalized)) return [];
  const { program } = parseSync(normalized, source);
  const rootScope = new Scope();
  collectScopeBindings(asNodeArray(program.body), rootScope);
  const ctx: ScanCtx = {
    file: normalized,
    source,
    lineStarts: buildLineStarts(source),
    violations: [],
  };
  walkNode(program, rootScope, ctx);
  return ctx.violations;
}

export function scanEngineForDirectForgeCalls(
  engineRoot: string,
  allowlist: Readonly<Record<string, string>> = APPROVED_FORGE_CALLERS,
): ForgeCallViolation[] {
  const opts = { cwd: engineRoot, exclude: ["**/node_modules/**", "**/*.test.*"] };
  const files = globSync("src/**/*.{ts,mts,cts,tsx,mjs}", opts).sort();
  return files.flatMap((f) =>
    scanSourceForDirectForgeCalls(f, readFileSync(join(engineRoot, f), "utf8"), allowlist),
  );
}

if (import.meta.main) {
  const root = join(import.meta.dirname, "..");
  const violations = scanEngineForDirectForgeCalls(root);
  if (violations.length > 0) {
    for (const v of violations) {
      console.error(`forge-call-guard: ${v.file}:${v.line} ${v.kind}: ${v.snippet}`);
    }
    console.error(
      "Route forge calls through src/singleflight/forge-client.ts or add an entry in tooling/forge-call-guard.ts.",
    );
    process.exitCode = 1;
  }
}
