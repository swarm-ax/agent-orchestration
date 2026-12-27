import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

type AstNode = { type: string; start?: number; end?: number; [key: string]: unknown };
type ParseSyncFn = (filename: string, sourceText: string) => { program: AstNode };
export type ChildCall = { callee: string; usesHelper: boolean; line: number };

const ENGINE_ROOT = resolve(import.meta.dirname, "../..");
const CHILD_PROCESS_MODULES = new Set(["node:child_process", "child_process"]);
const MODULE_SPECIFIERS = new Set(["node:module", "module"]);
const CHILD_PROCESS_FNS = new Set([
  "spawn",
  "spawnSync",
  "exec",
  "execSync",
  "execFile",
  "execFileSync",
  "fork",
]);
const SKIP_KEYS = new Set(["type", "start", "end", "loc", "span"]);
const WRAPPERS = new Set([
  "ChainExpression",
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
]);

function loadParseSync(): ParseSyncFn {
  const knipPkg = realpathSync(join(ENGINE_ROOT, "node_modules", "knip", "package.json"));
  const req = createRequire(knipPkg);
  return (req("oxc-parser") as { parseSync: ParseSyncFn }).parseSync;
}

const parseSync = loadParseSync();

function isNode(value: unknown): value is AstNode {
  return (
    typeof value === "object" && value !== null && "type" in value && typeof value.type === "string"
  );
}

function unwrap(node: AstNode | undefined): AstNode | undefined {
  let current = node;
  while (current !== undefined && WRAPPERS.has(current.type)) {
    current = isNode(current.expression) ? current.expression : undefined;
  }
  return current;
}

function identName(node: unknown): string {
  return isNode(node) && node.type === "Identifier" && typeof node.name === "string"
    ? node.name
    : "";
}

function stringLiteral(node: unknown): string | undefined {
  const expr = unwrap(isNode(node) ? node : undefined);
  return expr?.type === "Literal" && typeof expr.value === "string" ? expr.value : undefined;
}

function propKeyName(node: unknown): string {
  if (!isNode(node)) return "";
  if (node.type === "Identifier" && typeof node.name === "string") return node.name;
  return node.type === "Literal" && typeof node.value === "string" ? node.value : "";
}

function walk(node: AstNode, visit: (current: AstNode) => void): void {
  visit(node);
  for (const [key, value] of Object.entries(node)) {
    if (SKIP_KEYS.has(key)) continue;
    if (isNode(value)) walk(value, visit);
    else if (Array.isArray(value)) {
      for (const item of value) {
        if (isNode(item)) walk(item, visit);
      }
    }
  }
}

type Bindings = {
  cpMods: Set<string>;
  cpFns: Set<string>;
  reqFns: Set<string>;
  createReqFns: Set<string>;
  testRunFns: Set<string>;
  supervisorFns: Set<string>;
  helperFns: Set<string>;
  helperMods: Set<string>;
};

function bindNamedImport(mod: string, imported: string, local: string, b: Bindings): void {
  if (CHILD_PROCESS_MODULES.has(mod) && CHILD_PROCESS_FNS.has(imported)) b.cpFns.add(local);
  else if (MODULE_SPECIFIERS.has(mod) && imported === "createRequire") b.createReqFns.add(local);
  else if (mod === "node:test" && imported === "run") b.testRunFns.add(local);
  else if (mod.endsWith("/lifecycle-supervisor.ts") && imported === "superviseCommand")
    b.supervisorFns.add(local);
  else if (
    (mod.endsWith("/scratch-root.ts") || mod.endsWith("/scratch-dir.ts")) &&
    imported === "scratchChildEnv"
  )
    b.helperFns.add(local);
}

function bindImportSpec(mod: string, spec: AstNode, b: Bindings): void {
  const local = identName(spec.local);
  if (local === "") return;
  if (spec.type === "ImportSpecifier") {
    bindNamedImport(mod, identName(spec.imported), local, b);
    return;
  }
  if (CHILD_PROCESS_MODULES.has(mod)) b.cpMods.add(local);
  else if (
    spec.type === "ImportNamespaceSpecifier" &&
    (mod.endsWith("/scratch-root.ts") || mod.endsWith("/scratch-dir.ts"))
  )
    b.helperMods.add(local);
}

function isModuleLoadOf(
  node: AstNode | undefined,
  modules: ReadonlySet<string>,
  b: Bindings,
): boolean {
  const expr = unwrap(node);
  if (expr?.type !== "CallExpression" || !Array.isArray(expr.arguments)) return false;
  const spec = stringLiteral(expr.arguments[0]);
  if (spec === undefined || !modules.has(spec)) return false;
  const callee = unwrap(isNode(expr.callee) ? expr.callee : undefined);
  if (callee?.type === "Identifier" && b.reqFns.has(identName(callee))) return true;
  if (callee?.type === "MemberExpression") {
    const obj = identName(unwrap(isNode(callee.object) ? callee.object : undefined));
    return obj === "process" && propKeyName(callee.property) === "getBuiltinModule";
  }
  return false;
}

function isCpModuleExpr(node: AstNode | undefined, b: Bindings): boolean {
  const expr = unwrap(node);
  if (expr === undefined) return false;
  return expr.type === "Identifier"
    ? b.cpMods.has(identName(expr))
    : isModuleLoadOf(expr, CHILD_PROCESS_MODULES, b);
}

function isCpFnExpr(node: AstNode | undefined, b: Bindings): boolean {
  const expr = unwrap(node);
  if (expr === undefined) return false;
  if (expr.type === "Identifier") return b.cpFns.has(identName(expr));
  return (
    expr.type === "MemberExpression" &&
    isCpModuleExpr(isNode(expr.object) ? expr.object : undefined, b) &&
    CHILD_PROCESS_FNS.has(propKeyName(expr.property))
  );
}

function recordDeclaratorBindings(decl: AstNode, b: Bindings): void {
  const init = isNode(decl.init) ? decl.init : undefined;
  if (init === undefined || !isNode(decl.id)) return;
  if (decl.id.type === "Identifier") {
    const name = identName(decl.id);
    if (name === "") return;
    const initExpr = unwrap(init);
    if (
      initExpr?.type === "CallExpression" &&
      b.createReqFns.has(identName(unwrap(isNode(initExpr.callee) ? initExpr.callee : undefined)))
    )
      b.reqFns.add(name);
    else if (isCpModuleExpr(init, b)) b.cpMods.add(name);
    else if (isCpFnExpr(init, b)) b.cpFns.add(name);
    return;
  }
  if (
    decl.id.type === "ObjectPattern" &&
    Array.isArray(decl.id.properties) &&
    isCpModuleExpr(init, b)
  ) {
    for (const prop of decl.id.properties) {
      if (!isNode(prop) || prop.type !== "Property") continue;
      const local = identName(prop.value);
      if (CHILD_PROCESS_FNS.has(propKeyName(prop.key)) && local !== "") b.cpFns.add(local);
    }
  }
}

function collectBindings(program: AstNode): Bindings {
  const b: Bindings = {
    cpMods: new Set(),
    cpFns: new Set(),
    reqFns: new Set(["require"]),
    createReqFns: new Set(),
    testRunFns: new Set(),
    supervisorFns: new Set(),
    helperFns: new Set(),
    helperMods: new Set(),
  };
  for (const stmt of Array.isArray(program.body) ? program.body : []) {
    if (!isNode(stmt) || stmt.type !== "ImportDeclaration") continue;
    const mod = stringLiteral(stmt.source) ?? "";
    for (const spec of Array.isArray(stmt.specifiers) ? stmt.specifiers : []) {
      if (isNode(spec)) bindImportSpec(mod, spec, b);
    }
  }
  for (let pass = 0; pass < 3; pass++) {
    walk(program, (node) => {
      if (node.type === "VariableDeclarator") recordDeclaratorBindings(node, b);
    });
  }
  return b;
}

function isDirectHelperCall(node: AstNode | undefined, b: Bindings): boolean {
  const expr = unwrap(node);
  if (expr?.type !== "CallExpression") return false;
  const callee = unwrap(isNode(expr.callee) ? expr.callee : undefined);
  if (callee?.type === "Identifier") return b.helperFns.has(identName(callee));
  return (
    callee?.type === "MemberExpression" &&
    b.helperMods.has(identName(callee.object)) &&
    propKeyName(callee.property) === "scratchChildEnv"
  );
}

function isValidHelperEnvExpr(
  node: AstNode | undefined,
  b: Bindings,
  helperVars: ReadonlySet<string>,
  helperReturnFns: ReadonlySet<string>,
): boolean {
  const expr = unwrap(node);
  if (expr === undefined) return false;
  if (isDirectHelperCall(expr, b)) return true;
  if (expr.type === "Identifier") return helperVars.has(identName(expr));
  if (expr.type === "CallExpression") {
    const fnName = identName(unwrap(isNode(expr.callee) ? expr.callee : undefined));
    if (fnName !== "" && helperReturnFns.has(fnName)) return true;
  }
  if (
    expr.type === "ObjectExpression" &&
    Array.isArray(expr.properties) &&
    expr.properties.length > 0
  ) {
    const last: unknown = (expr.properties as unknown[]).at(-1);
    if (isNode(last) && last.type === "SpreadElement" && isNode(last.argument)) {
      return isValidHelperEnvExpr(last.argument, b, helperVars, helperReturnFns);
    }
  }
  return false;
}

function paramName(param: unknown): string {
  if (!isNode(param)) return "";
  if (param.type === "Identifier") return identName(param);
  return param.type === "AssignmentPattern" ? identName(param.left) : "";
}

function collectReturnExpressions(fnBody: AstNode): AstNode[] {
  const returns: AstNode[] = [];
  const visit = (node: AstNode) => {
    if (node.type === "ReturnStatement") {
      if (isNode(node.argument)) returns.push(node.argument);
      return;
    }
    if (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression"
    )
      return;
    for (const [key, value] of Object.entries(node)) {
      if (SKIP_KEYS.has(key)) continue;
      if (isNode(value)) visit(value);
      else if (Array.isArray(value)) {
        for (const item of value) {
          if (isNode(item)) visit(item);
        }
      }
    }
  };
  visit(fnBody);
  return returns;
}

function collectHelperEnvBindings(program: AstNode, b: Bindings) {
  const helperVars = new Set<string>();
  const helperReturnFns = new Set<string>();
  const fnParams = new Map<string, string[]>();
  const fnBodies = new Map<string, AstNode>();

  walk(program, (node) => {
    if (node.type === "FunctionDeclaration" && Array.isArray(node.params) && isNode(node.body)) {
      const name = identName(node.id);
      if (name !== "") {
        fnParams.set(name, node.params.map(paramName));
        fnBodies.set(name, node.body);
      }
    }
  });

  for (let pass = 0; pass < 3; pass++) {
    walk(program, (node) => {
      if (
        node.type === "VariableDeclarator" &&
        isNode(node.init) &&
        isValidHelperEnvExpr(node.init, b, helperVars, helperReturnFns)
      ) {
        const name = identName(node.id);
        if (name !== "") helperVars.add(name);
      }
    });
    for (const [name, body] of fnBodies) {
      const returns = collectReturnExpressions(body);
      if (
        returns.length > 0 &&
        returns.every((ret) => isValidHelperEnvExpr(ret, b, helperVars, helperReturnFns))
      )
        helperReturnFns.add(name);
    }
  }

  const callCount = new Map<string, number>();
  const argOkCount = new Map<string, Map<number, number>>();
  walk(program, (node) => {
    if (node.type !== "CallExpression" || !Array.isArray(node.arguments)) return;
    const fnName = identName(unwrap(isNode(node.callee) ? node.callee : undefined));
    if (!fnParams.has(fnName)) return;
    callCount.set(fnName, (callCount.get(fnName) ?? 0) + 1);
    const counts = argOkCount.get(fnName) ?? new Map<number, number>();
    node.arguments.forEach((arg, index) => {
      if (isNode(arg) && isValidHelperEnvExpr(arg, b, helperVars, helperReturnFns))
        counts.set(index, (counts.get(index) ?? 0) + 1);
    });
    argOkCount.set(fnName, counts);
  });

  const boundParams = new Set<string>();
  for (const [fnName, total] of callCount) {
    const params = fnParams.get(fnName) ?? [];
    for (const [index, ok] of argOkCount.get(fnName) ?? []) {
      const param = params[index];
      if (ok === total && param !== undefined && param !== "")
        boundParams.add(`${fnName}:${param}`);
    }
  }
  return { helperVars, helperReturnFns, boundParams };
}

function lineAt(source: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

function envPropertyOfOptions(args: AstNode[]): AstNode | undefined {
  for (const arg of args) {
    const expr = unwrap(arg);
    if (expr?.type !== "ObjectExpression" || !Array.isArray(expr.properties)) continue;
    for (const prop of expr.properties) {
      if (
        isNode(prop) &&
        prop.type === "Property" &&
        propKeyName(prop.key) === "env" &&
        isNode(prop.value)
      )
        return prop.value;
    }
  }
  return undefined;
}

function matchChildCallee(node: AstNode, b: Bindings): string | undefined {
  const callee = unwrap(isNode(node.callee) ? node.callee : undefined);
  if (callee === undefined) return undefined;
  const direct = identName(callee);
  if (
    direct !== "" &&
    (b.cpFns.has(direct) || b.testRunFns.has(direct) || b.supervisorFns.has(direct))
  )
    return direct;
  if (isCpFnExpr(callee, b))
    return callee.type === "MemberExpression" ? propKeyName(callee.property) : direct;
  return undefined;
}

export function scanSource(filename: string, source: string): ChildCall[] {
  const { program } = parseSync(filename, source);
  const b = collectBindings(program);
  const { helperVars, helperReturnFns, boundParams } = collectHelperEnvBindings(program, b);
  const calls: ChildCall[] = [];

  const visit = (node: AstNode, currentFn: string) => {
    const fnId = node.type === "FunctionDeclaration" ? identName(node.id) : "";
    const nextFn = fnId !== "" ? fnId : currentFn;
    if (node.type === "CallExpression") {
      const matched = matchChildCallee(node, b);
      if (matched !== undefined) {
        const args = Array.isArray(node.arguments) ? node.arguments.filter(isNode) : [];
        const envExpr = envPropertyOfOptions(args);
        const envIdent = identName(unwrap(envExpr));
        const usesHelper =
          envExpr !== undefined &&
          (isValidHelperEnvExpr(envExpr, b, helperVars, helperReturnFns) ||
            (envIdent !== "" && boundParams.has(`${nextFn}:${envIdent}`)));
        calls.push({
          callee: matched,
          usesHelper,
          line: lineAt(source, typeof node.start === "number" ? node.start : 0),
        });
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (SKIP_KEYS.has(key)) continue;
      if (isNode(value)) visit(value, nextFn);
      else if (Array.isArray(value)) {
        for (const item of value) {
          if (isNode(item)) visit(item, nextFn);
        }
      }
    }
  };
  visit(program, "<module>");
  return calls;
}
