import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join, posix } from "node:path";

type AstNode = { type: string; [key: string]: unknown };
type ParseSyncFn = (file: string, src: string) => { program: AstNode; errors: readonly unknown[] };

const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/iu;
const knipPkg = realpathSync(join(import.meta.dirname, "../node_modules/knip/package.json"));
const { parseSync } = createRequire(knipPkg)("oxc-parser") as { parseSync: ParseSyncFn };

const isNode = (v: unknown): v is AstNode =>
  typeof v === "object" && v !== null && typeof (v as AstNode).type === "string";

function readStr(node: unknown): string | undefined {
  if (!isNode(node)) return undefined;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type !== "TemplateLiteral") return undefined;
  const ex = node.expressions as unknown[] | undefined;
  const qs = node.quasis as unknown[] | undefined;
  if (ex?.length !== 0 || qs?.length !== 1 || !isNode(qs[0])) return undefined;
  const val = qs[0].value as { cooked?: string | null; raw?: string } | undefined;
  return val?.cooked ?? val?.raw;
}

function isMetaProp(node: unknown, prop: string): boolean {
  return (
    isNode(node) &&
    node.type === "MemberExpression" &&
    node.computed === false &&
    isNode(node.object) &&
    node.object.type === "MetaProperty" &&
    isNode(node.property) &&
    node.property.type === "Identifier" &&
    node.property.name === prop
  );
}

function isDirnameExpr(node: unknown): boolean {
  return (
    isMetaProp(node, "dirname") ||
    (isNode(node) && node.type === "Identifier" && node.name === "__dirname")
  );
}

function calleeName(callee: unknown): string | undefined {
  if (!isNode(callee)) return undefined;
  if (callee.type === "Identifier" && typeof callee.name === "string") return callee.name;
  if (
    callee.type === "MemberExpression" &&
    callee.computed === false &&
    isNode(callee.property) &&
    callee.property.type === "Identifier" &&
    typeof callee.property.name === "string"
  ) {
    return callee.property.name;
  }
  return undefined;
}

function readNewUrlRel(node: unknown): string | undefined {
  if (!isNode(node) || node.type !== "NewExpression" || calleeName(node.callee) !== "URL")
    return undefined;
  const args = Array.isArray(node.arguments) ? (node.arguments as unknown[]) : [];
  if (args.length !== 2 || !isMetaProp(args[1], "url")) return undefined;
  const spec = readStr(args[0]);
  if (spec === undefined || spec === "" || spec.startsWith("/") || URL_SCHEME.test(spec))
    return undefined;
  return spec;
}

function readJoinRel(node: unknown, roots: ReadonlyMap<string, string>): string | undefined {
  if (!isNode(node) || node.type !== "CallExpression") return undefined;
  const name = calleeName(node.callee);
  if (name !== "join" && name !== "resolve") return undefined;
  const args = Array.isArray(node.arguments) ? (node.arguments as unknown[]) : [];
  if (args.length < 2) return undefined;
  let base: string | undefined;
  if (isDirnameExpr(args[0])) base = ".";
  else if (isNode(args[0]) && args[0].type === "Identifier" && typeof args[0].name === "string")
    base = roots.get(args[0].name);
  if (base === undefined) return undefined;
  const segs: string[] = [];
  for (const arg of args.slice(1)) {
    const seg = readStr(arg);
    if (seg === undefined || seg === "") return undefined;
    segs.push(seg);
  }
  return posix.join(base, ...segs);
}

function readRootExpr(node: unknown, roots: ReadonlyMap<string, string>): string | undefined {
  if (!isNode(node)) return undefined;
  if (isDirnameExpr(node)) return ".";
  const directUrl = readNewUrlRel(node);
  if (directUrl !== undefined) return directUrl;
  if (
    node.type === "MemberExpression" &&
    node.computed === false &&
    isNode(node.property) &&
    node.property.type === "Identifier" &&
    node.property.name === "pathname"
  ) {
    return readNewUrlRel(node.object);
  }
  if (node.type === "CallExpression" && calleeName(node.callee) === "fileURLToPath") {
    const args = Array.isArray(node.arguments) ? (node.arguments as unknown[]) : [];
    return args.length === 1 ? readNewUrlRel(args[0]) : undefined;
  }
  return readJoinRel(node, roots);
}

function walkAst(node: unknown, visit: (current: AstNode) => void): void {
  if (Array.isArray(node)) {
    for (const item of node as unknown[]) walkAst(item, visit);
    return;
  }
  if (!isNode(node)) return;
  visit(node);
  for (const child of Object.values(node)) walkAst(child, visit);
}

const pathLiteralCache = new Map<string, { source: string; specs: readonly string[] }>();

export function extractPathLiteralSpecs(source: string, filename = "file.ts"): string[] {
  if (!source.includes("import.meta") && !source.includes("__dirname")) return [];
  if (!source.includes("URL") && !source.includes("join(") && !source.includes("resolve("))
    return [];
  const cached = pathLiteralCache.get(filename);
  if (cached !== undefined && cached.source === source) return [...cached.specs];
  const { program, errors } = parseSync(filename, source);
  if (errors.length > 0) return [];
  const roots = new Map<string, string>();
  walkAst(program, (node) => {
    if (node.type !== "VariableDeclaration" || node.kind !== "const") return;
    const decls = Array.isArray(node.declarations) ? (node.declarations as unknown[]) : [];
    for (const decl of decls) {
      if (!isNode(decl) || !isNode(decl.id) || decl.id.type !== "Identifier") continue;
      if (typeof decl.id.name !== "string") continue;
      const rel = readRootExpr(decl.init, roots);
      if (rel !== undefined) roots.set(decl.id.name, rel);
    }
  });
  const specs: string[] = [];
  walkAst(program, (node) => {
    const spec = node.type === "NewExpression" ? readNewUrlRel(node) : readJoinRel(node, roots);
    if (spec !== undefined && spec !== "" && !spec.startsWith("/") && !spec.endsWith("/")) {
      specs.push(spec);
    }
  });
  if (pathLiteralCache.size >= 4096) pathLiteralCache.clear();
  pathLiteralCache.set(filename, { source, specs });
  return [...specs];
}
