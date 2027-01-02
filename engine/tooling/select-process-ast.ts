import { parseAst } from "./engine-source-hash.ts";
import { extractPathLiteralSpecs } from "./select-process-paths.ts";

type AstNode = { type: string; [key: string]: unknown };
type NsState = { props: Set<string>; escaped: boolean };

export type RuntimeImport =
  | { kind: "named"; spec: string; names: readonly string[] }
  | { kind: "namespace"; spec: string; props: readonly string[]; escaped: boolean }
  | { kind: "all"; spec: string };

export type ModuleAnalysis = {
  allRelSpecs: readonly string[];
  pathLiteralSpecs: readonly string[];
  localExports: ReadonlySet<string>;
  namedReexports: ReadonlyMap<string, { spec: string; local: string }>;
  starSpecs: readonly string[];
  exportsExact: boolean;
  isBarrelCandidate: boolean;
  runtimeImports: readonly RuntimeImport[];
  isScriptcTest: boolean;
  scriptcStringEntries: readonly string[];
};

const SCRIPTC_TEST_RE =
  /node_modules\/\.bin\/scriptc|["'`]\.bin["'`]\s*,\s*["'`]scriptc["'`]|\bbuildNativeProbe\b|\bcompileNative\b|\bemitIr\b|tooling\/native-build(?:-exchange)?\.ts|\b(?:spawn|spawnSync|execFile|execFileSync)\s*\(\s*["'`]scriptc["'`]/u;
const SCRIPTC_ENTRY_STR_RE = /^(?:src|tooling)\/[^\s"'`]+\.(?:[cm]?ts|[cm]?js|tsx|jsx)$/u;
const RUNTIME_TS_NODES = new Set(
  "TSAsExpression TSSatisfiesExpression TSTypeAssertion TSNonNullExpression TSInstantiationExpression TSEnumDeclaration TSEnumBody TSEnumMember TSModuleDeclaration TSModuleBlock TSParameterProperty TSExportAssignment TSImportEqualsDeclaration".split(
    " ",
  ),
);
const VALUE_DECL_TYPES = new Set(
  "FunctionDeclaration ClassDeclaration TSEnumDeclaration TSModuleDeclaration".split(" "),
);
const SKIP_NS_NODES = new Set(
  "ImportDeclaration ExportAllDeclaration BreakStatement ContinueStatement".split(" "),
);
const PROP_KEY_NODES = new Set(["Property", "MethodDefinition", "PropertyDefinition"]);
const TYPE_KEYS = new Set(["typeAnnotation", "typeParameters", "typeArguments"]);

const isNode = (v: unknown): v is AstNode =>
  typeof v === "object" && v !== null && typeof (v as AstNode).type === "string";
const isRel = (s: unknown): s is string =>
  typeof s === "string" && (s.startsWith("./") || s.startsWith("../"));
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? (v as unknown[]) : []);
const relSpec = (stmt: AstNode): string | undefined =>
  isNode(stmt.source) && isRel(stmt.source.value) ? stmt.source.value : undefined;

function idName(node: unknown): string | undefined {
  if (!isNode(node)) return undefined;
  if (node.type === "Identifier" && typeof node.name === "string") return node.name;
  return node.type === "Literal" && typeof node.value === "string" ? node.value : undefined;
}

function readStaticString(node: unknown): string | undefined {
  if (!isNode(node)) return undefined;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type !== "TemplateLiteral") return undefined;
  const ex = asArray(node.expressions);
  const qs = asArray(node.quasis);
  if (ex.length !== 0 || qs.length !== 1 || !isNode(qs[0])) return undefined;
  const val = qs[0].value as { cooked?: string | null; raw?: string } | undefined;
  return val?.cooked ?? val?.raw;
}

function collectPatternNames(pat: unknown, out: Set<string>): boolean {
  if (!isNode(pat)) return false;
  if (pat.type === "Identifier" && typeof pat.name === "string") {
    out.add(pat.name);
    return true;
  }
  if (pat.type === "AssignmentPattern") return collectPatternNames(pat.left, out);
  if (pat.type === "RestElement") return collectPatternNames(pat.argument, out);
  if (pat.type === "ArrayPattern")
    return asArray(pat.elements).every((el) => el === null || collectPatternNames(el, out));
  if (pat.type === "ObjectPattern")
    return asArray(pat.properties).every(
      (p) => isNode(p) && collectPatternNames(p.type === "RestElement" ? p.argument : p.value, out),
    );
  return false;
}

function walkDynamicAndStrings(node: unknown, dynamic: string[], entries?: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node as unknown[]) walkDynamicAndStrings(item, dynamic, entries);
    return;
  }
  if (!isNode(node)) return;
  if (node.type === "ImportExpression") {
    const spec = readStaticString(node.source);
    if (isRel(spec)) dynamic.push(spec);
  } else if (entries !== undefined && node.type === "Literal" && typeof node.value === "string") {
    if (SCRIPTC_ENTRY_STR_RE.test(node.value)) entries.add(node.value);
  }
  for (const child of Object.values(node)) walkDynamicAndStrings(child, dynamic, entries);
}

function walkMemberNs(node: AstNode, tracked: ReadonlyMap<string, NsState>): void {
  const obj = node.object;
  const objName = isNode(obj) && obj.type === "Identifier" ? obj.name : undefined;
  const state =
    node.computed === false && typeof objName === "string" ? tracked.get(objName) : undefined;
  if (state !== undefined) {
    if (isNode(node.property) && node.property.type === "Identifier") {
      state.props.add(node.property.name as string);
    } else state.escaped = true;
    return;
  }
  walkNs(obj, tracked);
  if (node.computed === true) walkNs(node.property, tracked);
}

function walkExportNamedNs(node: AstNode, tracked: ReadonlyMap<string, NsState>): void {
  if (node.exportKind === "type" || node.source !== null) return;
  if (node.declaration !== null) walkNs(node.declaration, tracked);
  for (const s of asArray(node.specifiers))
    if (isNode(s) && s.exportKind !== "type") walkNs(s.local, tracked);
}

function walkNs(node: unknown, tracked: ReadonlyMap<string, NsState>): void {
  if (Array.isArray(node)) {
    for (const item of node as unknown[]) walkNs(item, tracked);
    return;
  }
  if (!isNode(node) || node.declare === true || SKIP_NS_NODES.has(node.type)) return;
  if (node.type.startsWith("TS") && !RUNTIME_TS_NODES.has(node.type)) return;
  if (node.type === "ExportNamedDeclaration") return walkExportNamedNs(node, tracked);
  if (node.type === "MemberExpression") return walkMemberNs(node, tracked);
  if (PROP_KEY_NODES.has(node.type)) {
    if (node.computed === true) walkNs(node.key, tracked);
    return walkNs(node.value, tracked);
  }
  if (node.type === "LabeledStatement") return walkNs(node.body, tracked);
  if (node.type === "Identifier" && typeof node.name === "string") {
    const state = tracked.get(node.name);
    if (state !== undefined) state.escaped = true;
    return;
  }
  for (const [key, child] of Object.entries(node)) if (!TYPE_KEYS.has(key)) walkNs(child, tracked);
}

function collectDeclExports(decl: AstNode, localExports: Set<string>): boolean {
  const t = decl.type;
  if (t === "TSTypeAliasDeclaration" || t === "TSInterfaceDeclaration" || decl.declare === true)
    return true;
  if (t === "VariableDeclaration")
    return asArray(decl.declarations).every(
      (d) => isNode(d) && collectPatternNames(d.id, localExports),
    );
  if (VALUE_DECL_TYPES.has(t) && isNode(decl.id) && typeof decl.id.name === "string") {
    localExports.add(decl.id.name);
    return true;
  }
  return false;
}

type ParseCtx = {
  allRelSpecs: string[];
  localExports: Set<string>;
  importedLocals: Map<string, { spec: string; imported: string }>;
  namedReexports: Map<string, { spec: string; local: string }>;
  starSpecs: string[];
  nsImports: { local: string; spec: string }[];
  runtimeImports: RuntimeImport[];
  pure: boolean;
  exact: boolean;
};

function handleImport(stmt: AstNode, ctx: ParseCtx): void {
  const rel = relSpec(stmt);
  if (rel !== undefined) ctx.allRelSpecs.push(rel);
  const specs = asArray(stmt.specifiers);
  const typeOnly =
    stmt.importKind === "type" ||
    (specs.length > 0 &&
      specs.every((s) => isNode(s) && s.type === "ImportSpecifier" && s.importKind === "type"));
  if (typeOnly) return;
  ctx.pure = false;
  if (rel === undefined) return;
  if (specs.length === 0) return void ctx.runtimeImports.push({ kind: "all", spec: rel });
  const names: string[] = [];
  for (const s of specs) {
    if (!isNode(s)) continue;
    const loc = idName(s.local);
    if (s.type === "ImportSpecifier" && s.importKind !== "type") {
      const imp = idName(s.imported);
      if (imp !== undefined) {
        names.push(imp);
        if (loc !== undefined) ctx.importedLocals.set(loc, { spec: rel, imported: imp });
      }
    } else if (s.type === "ImportDefaultSpecifier") {
      names.push("default");
      if (loc !== undefined) ctx.importedLocals.set(loc, { spec: rel, imported: "default" });
    } else if (s.type === "ImportNamespaceSpecifier") {
      if (loc !== undefined) ctx.nsImports.push({ local: loc, spec: rel });
      else ctx.runtimeImports.push({ kind: "all", spec: rel });
    }
  }
  if (names.length > 0) ctx.runtimeImports.push({ kind: "named", spec: rel, names });
}

function handleExportSpecifiers(
  stmt: AstNode,
  rel: string | undefined,
  valSpecs: AstNode[],
  ctx: ParseCtx,
): void {
  if (stmt.source !== null) {
    if (rel === undefined) {
      ctx.pure = ctx.exact = false;
      return;
    }
    const names: string[] = [];
    for (const s of valSpecs) {
      const exp = idName(s.exported);
      const loc = idName(s.local);
      if (exp === undefined || loc === undefined || ctx.namedReexports.has(exp)) {
        ctx.pure = ctx.exact = false;
      } else {
        ctx.namedReexports.set(exp, { spec: rel, local: loc });
        names.push(loc);
      }
    }
    if (names.length > 0) ctx.runtimeImports.push({ kind: "named", spec: rel, names });
    return;
  }
  ctx.pure = false;
  for (const s of valSpecs) {
    const exp = idName(s.exported);
    const loc = idName(s.local);
    if (exp === undefined || loc === undefined) ctx.exact = false;
    else {
      const imp = ctx.importedLocals.get(loc);
      if (imp !== undefined) ctx.namedReexports.set(exp, { spec: imp.spec, local: imp.imported });
      else ctx.localExports.add(exp);
    }
  }
}

function handleExportNamed(stmt: AstNode, ctx: ParseCtx): void {
  const rel = relSpec(stmt);
  if (rel !== undefined) ctx.allRelSpecs.push(rel);
  if (stmt.exportKind === "type") return;
  if (isNode(stmt.declaration)) {
    const declType = stmt.declaration.type;
    if (declType !== "TSTypeAliasDeclaration" && declType !== "TSInterfaceDeclaration") {
      ctx.pure = false;
    }
    if (!collectDeclExports(stmt.declaration, ctx.localExports)) ctx.exact = false;
    return;
  }
  const specs = asArray(stmt.specifiers);
  const valSpecs = specs.filter((s): s is AstNode => isNode(s) && s.exportKind !== "type");
  if (valSpecs.length > 0) return handleExportSpecifiers(stmt, rel, valSpecs, ctx);
  if (specs.length === 0 && stmt.source !== null) {
    if (rel !== undefined) ctx.runtimeImports.push({ kind: "all", spec: rel });
    ctx.pure = false;
  }
}

function handleExportAll(stmt: AstNode, ctx: ParseCtx): void {
  const rel = relSpec(stmt);
  if (rel !== undefined) ctx.allRelSpecs.push(rel);
  if (stmt.exportKind === "type") return;
  if (rel !== undefined) ctx.runtimeImports.push({ kind: "all", spec: rel });
  if (stmt.exported !== null) {
    ctx.pure = false;
    const exp = idName(stmt.exported);
    if (exp !== undefined) ctx.localExports.add(exp);
    else ctx.exact = false;
  } else if (rel !== undefined) ctx.starSpecs.push(rel);
  else ctx.pure = ctx.exact = false;
}

function handleStatement(stmt: AstNode, ctx: ParseCtx): void {
  if (stmt.type === "TSTypeAliasDeclaration" || stmt.type === "TSInterfaceDeclaration") return;
  if (stmt.type === "ImportDeclaration") return handleImport(stmt, ctx);
  if (stmt.type === "ExportNamedDeclaration") return handleExportNamed(stmt, ctx);
  if (stmt.type === "ExportAllDeclaration") return handleExportAll(stmt, ctx);
  if (stmt.type === "ExportDefaultDeclaration") {
    ctx.pure = false;
    return void ctx.localExports.add("default");
  }
  if (stmt.type === "TSImportEqualsDeclaration") {
    const ref = stmt.moduleReference;
    const spec =
      isNode(ref) && ref.type === "TSExternalModuleReference"
        ? readStaticString(ref.expression)
        : undefined;
    if (isRel(spec)) {
      ctx.allRelSpecs.push(spec);
      if (stmt.importKind !== "type") ctx.runtimeImports.push({ kind: "all", spec });
    }
    if (stmt.importKind !== "type") ctx.pure = false;
    return;
  }
  ctx.pure = false;
}

const analysisCache = new Map<string, { source: string; analysis: ModuleAnalysis }>();

export function analyzeModule(source: string, file: string): ModuleAnalysis {
  const cached = analysisCache.get(file);
  if (cached !== undefined && cached.source === source) return cached.analysis;
  const parsed = parseAst(source, file);
  const pathLiteralSpecs = extractPathLiteralSpecs(source, file);
  const isScriptcTest = file.endsWith(".process.test.ts") && SCRIPTC_TEST_RE.test(source);
  const scriptcEntries = isScriptcTest ? new Set<string>() : undefined;
  const dynamicSpecs: string[] = [];
  if (parsed.module.dynamicImports.length > 0 || scriptcEntries !== undefined) {
    walkDynamicAndStrings(parsed.program, dynamicSpecs, scriptcEntries);
  }
  const ctx: ParseCtx = {
    allRelSpecs: [...dynamicSpecs],
    localExports: new Set(),
    importedLocals: new Map(),
    namedReexports: new Map(),
    starSpecs: [],
    nsImports: [],
    runtimeImports: dynamicSpecs.map((spec) => ({ kind: "all", spec })),
    pure: dynamicSpecs.length === 0 && pathLiteralSpecs.length === 0,
    exact: true,
  };
  for (const stmt of asArray(parsed.program.body)) if (isNode(stmt)) handleStatement(stmt, ctx);
  if (ctx.nsImports.length > 0) {
    const tracked = new Map(
      ctx.nsImports.map((e) => [e.local, { props: new Set<string>(), escaped: false }]),
    );
    walkNs(parsed.program, tracked);
    for (const { local, spec } of ctx.nsImports) {
      const state = tracked.get(local);
      ctx.runtimeImports.push({
        kind: "namespace",
        spec,
        props: state ? [...state.props] : [],
        escaped: state?.escaped ?? true,
      });
    }
  }
  const analysis: ModuleAnalysis = {
    allRelSpecs: ctx.allRelSpecs,
    pathLiteralSpecs,
    localExports: ctx.localExports,
    namedReexports: ctx.namedReexports,
    starSpecs: ctx.starSpecs,
    exportsExact: ctx.exact,
    isBarrelCandidate: ctx.pure && (ctx.namedReexports.size > 0 || ctx.starSpecs.length > 0),
    runtimeImports: ctx.runtimeImports,
    isScriptcTest,
    scriptcStringEntries: scriptcEntries ? [...scriptcEntries] : [],
  };
  if (analysisCache.size >= 4096) analysisCache.clear();
  analysisCache.set(file, { source, analysis });
  return analysis;
}
