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
};

export type ForgeCallViolation = {
  file: string;
  line: number;
  kind: "direct-github-api-url" | "direct-gh-subprocess" | "direct-fetch-call";
  snippet: string;
};

type AstNode = { type: string; start?: number; end?: number; [key: string]: unknown };
type ParseSyncFn = (filename: string, sourceText: string) => { program: AstNode };
type BindingKind = "cp_ns" | "cp_fn" | "mod_ns" | "req_fn" | "fetch_fn" | "global_obj" | "other";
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
const WRAPPER_TYPES = new Set([
  "ChainExpression",
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
]);
const SKIP_PROP_KEYS = new Set(["type", "start", "end", "loc", "span"]);
const SCOPE_NODE_TYPES = new Set([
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
  while (current !== undefined && WRAPPER_TYPES.has(current.type)) {
    const inner = current.expression;
    current = isNode(inner) ? inner : undefined;
  }
  return current;
}

function staticPropertyName(node: AstNode): string | undefined {
  const computed = node.computed === true;
  const prop = isNode(node.property) ? node.property : undefined;
  if (prop === undefined) return undefined;
  if (!computed && prop.type === "Identifier" && typeof prop.name === "string") return prop.name;
  if (computed && prop.type === "Literal" && typeof prop.value === "string") return prop.value;
  return undefined;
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
  let lo = 0;
  let hi = starts.length - 1;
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
  return objKind === "mod_ns" && prop === "createRequire" ? "req_fn" : undefined;
}

function resolveExprKind(node: AstNode | undefined, scope: Scope): BindingKind | undefined {
  const target = unwrap(node);
  if (target === undefined) return undefined;
  if (target.type === "Identifier" && typeof target.name === "string")
    return scope.get(target.name);
  if (target.type === "MemberExpression") {
    return resolveMemberKind(
      resolveExprKind(isNode(target.object) ? target.object : undefined, scope),
      staticPropertyName(target),
    );
  }
  if (target.type !== "CallExpression") return undefined;
  const callee = isNode(target.callee) ? target.callee : undefined;
  if (resolveExprKind(callee, scope) !== "req_fn") return undefined;
  const arg = staticStringValue(asNodeArray(target.arguments)[0]);
  if (arg !== undefined && CHILD_PROCESS_MODULES.has(arg)) return "cp_ns";
  return callee?.type === "MemberExpression" || callee?.name === "createRequire"
    ? "req_fn"
    : undefined;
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

function bindImportSpec(spec: AstNode, isChildProcess: boolean, scope: Scope): void {
  if (spec.importKind === "type") return;
  const local = nodeKeyName(isNode(spec.local) ? spec.local : undefined);
  if (local === undefined) return;
  if (spec.type === "ImportNamespaceSpecifier" || spec.type === "ImportDefaultSpecifier") {
    scope.set(local, isChildProcess ? "cp_ns" : "mod_ns");
  } else if (spec.type === "ImportSpecifier") {
    const imported = nodeKeyName(isNode(spec.imported) ? spec.imported : undefined);
    if (isChildProcess && imported !== undefined && SUBPROCESS_FNS.has(imported))
      scope.set(local, "cp_fn");
    else if (!isChildProcess && imported === "createRequire") scope.set(local, "req_fn");
  }
}

function registerImport(node: AstNode, scope: Scope): void {
  if (node.importKind === "type") return;
  const source = isNode(node.source) ? node.source.value : undefined;
  if (typeof source !== "string") return;
  const isChildProcess = CHILD_PROCESS_MODULES.has(source);
  if (!isChildProcess && !MODULE_SPECIFIERS.has(source)) return;
  for (const spec of asNodeArray(node.specifiers)) bindImportSpec(spec, isChildProcess, scope);
}

function collectScopeBindings(stmts: readonly AstNode[], scope: Scope): void {
  for (const stmt of stmts) {
    if (stmt.type === "ImportDeclaration") {
      registerImport(stmt, scope);
    } else if (
      stmt.type === "FunctionDeclaration" &&
      isNode(stmt.id) &&
      typeof stmt.id.name === "string"
    ) {
      scope.set(stmt.id.name, "other");
    } else if (stmt.type === "VariableDeclaration") {
      for (const decl of asNodeArray(stmt.declarations)) {
        const initKind =
          resolveExprKind(isNode(decl.init) ? decl.init : undefined, scope) ?? "other";
        bindPattern(isNode(decl.id) ? decl.id : undefined, initKind, scope);
      }
    } else if (stmt.type === "ExportNamedDeclaration" && isNode(stmt.declaration)) {
      collectScopeBindings([stmt.declaration], scope);
    }
  }
}

function snippetAt(source: string, node: AstNode): string {
  const start = typeof node.start === "number" ? node.start : 0;
  const end = typeof node.end === "number" ? node.end : start;
  return source.slice(start, end).replaceAll(/\s+/gu, " ").trim().slice(0, 120);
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
  if (
    node.type === "Literal" &&
    typeof node.value === "string" &&
    API_GITHUB_URL_PATTERN.test(node.value)
  ) {
    report("direct-github-api-url", node);
  } else if (node.type === "TemplateElement" && isNode(node.value)) {
    if (typeof node.value.cooked === "string" && API_GITHUB_URL_PATTERN.test(node.value.cooked)) {
      report("direct-github-api-url", node);
    }
  } else if (node.type === "CallExpression") {
    const calleeKind = resolveExprKind(isNode(node.callee) ? node.callee : undefined, scope);
    if (calleeKind === "fetch_fn") {
      report("direct-fetch-call", node);
    } else if (calleeKind === "cp_fn") {
      const cmd = staticStringValue(asNodeArray(node.arguments)[0]);
      if (cmd !== undefined && GH_COMMAND_PATTERN.test(cmd)) report("direct-gh-subprocess", node);
    }
  }
}

function enterScope(node: AstNode, parentScope: Scope): Scope {
  if (!SCOPE_NODE_TYPES.has(node.type)) return parentScope;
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
    if (SKIP_PROP_KEYS.has(key)) continue;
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
  const ctx = {
    file: normalized,
    source,
    lineStarts: buildLineStarts(source),
    violations: [] as ForgeCallViolation[],
  };
  walkNode(program, rootScope, ctx);
  return ctx.violations;
}

export function scanEngineForDirectForgeCalls(
  engineRoot: string,
  allowlist: Readonly<Record<string, string>> = APPROVED_FORGE_CALLERS,
): ForgeCallViolation[] {
  const files = globSync("src/**/*.{ts,mts,cts,tsx,mjs}", {
    cwd: engineRoot,
    exclude: ["**/node_modules/**", "**/*.test.*"],
  });
  const violations: ForgeCallViolation[] = [];
  for (const file of files.sort()) {
    const source = readFileSync(join(engineRoot, file), "utf8");
    violations.push(...scanSourceForDirectForgeCalls(file, source, allowlist));
  }
  return violations;
}

if (import.meta.main) {
  const root = join(import.meta.dirname, "..");
  const violations = scanEngineForDirectForgeCalls(root);
  if (violations.length > 0) {
    for (const violation of violations) {
      console.error(
        `forge-call-guard: ${violation.file}:${violation.line} ${violation.kind}: ${violation.snippet}`,
      );
    }
    console.error(
      "Route forge calls through src/singleflight/forge-client.ts or register an approved caller in tooling/forge-call-guard.ts.",
    );
    process.exitCode = 1;
  }
}
