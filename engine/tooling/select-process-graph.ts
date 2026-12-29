import { posix } from "node:path";

import { analyzeModule, type ModuleAnalysis, type RuntimeImport } from "./select-process-ast.ts";

type ResolvedBinding = { canonical: string; via: Set<string> };
type ResolvedExports = {
  exact: boolean;
  collision: boolean;
  bindings: Map<string, ResolvedBinding>;
};

export type ProcessImportGraph = {
  runtimeReverse: Map<string, Set<string>>;
  fullReverse: Map<string, Set<string>>;
  scriptcTests: Set<string>;
  crossDirBarrelsByTarget: Map<string, Set<string>>;
  barrelParents: Map<string, Set<string>>;
};

const SOURCE_EXT = /\.(?:[cm]?ts|[cm]?js|tsx|jsx)$/u;
const SCRIPTC_HELPERS = [
  "tooling/native-build.ts",
  "tooling/native-build-exchange.ts",
  "tooling/parity/native-probe.ts",
];

function addEdge(map: Map<string, Set<string>>, key: string, value: string): void {
  const bucket = map.get(key);
  if (bucket === undefined) map.set(key, new Set([value]));
  else bucket.add(value);
}

function resolveTarget(from: string, spec: string, fileSet: ReadonlySet<string>): string {
  const normalized = posix.normalize(posix.join(posix.dirname(from), spec));
  if (fileSet.has(normalized)) return normalized;
  if (normalized.endsWith(".js")) {
    const ts = normalized.slice(0, -3) + ".ts";
    if (fileSet.has(ts)) return ts;
  }
  return normalized;
}

type ExportCtx = {
  analyses: ReadonlyMap<string, ModuleAnalysis>;
  fileSet: ReadonlySet<string>;
  cache: Map<string, ResolvedExports>;
  stack: Set<string>;
};

function mergeNamedExports(
  file: string,
  info: ModuleAnalysis,
  ctx: ExportCtx,
  bindings: Map<string, ResolvedBinding>,
): boolean {
  let exact = info.exportsExact;
  for (const name of info.localExports) {
    bindings.set(name, { canonical: `${file}:${name}`, via: new Set([file]) });
  }
  for (const [exp, { spec, local }] of info.namedReexports) {
    const target = resolveTarget(file, spec, ctx.fileSet);
    const sub = ctx.fileSet.has(target) ? resolveExports(target, ctx) : undefined;
    const hit = sub?.bindings.get(local);
    if (sub === undefined || !sub.exact || sub.collision || hit === undefined) exact = false;
    bindings.set(
      exp,
      hit === undefined
        ? { canonical: `${target}:${local}`, via: new Set([file, target]) }
        : { canonical: hit.canonical, via: new Set([file, ...hit.via]) },
    );
  }
  return exact;
}

function mergeStarExports(
  file: string,
  info: ModuleAnalysis,
  ctx: ExportCtx,
  bindings: Map<string, ResolvedBinding>,
): { exact: boolean; collision: boolean } {
  let exact = true;
  let collision = false;
  const starOwners = new Map<string, ResolvedBinding>();
  for (const spec of info.starSpecs) {
    const target = resolveTarget(file, spec, ctx.fileSet);
    const sub = ctx.fileSet.has(target) ? resolveExports(target, ctx) : undefined;
    if (sub === undefined || !sub.exact || sub.collision) exact = false;
    if (sub === undefined) continue;
    for (const [sym, b] of sub.bindings) {
      if (sym === "default" || info.localExports.has(sym) || info.namedReexports.has(sym)) continue;
      const prev = starOwners.get(sym);
      if (prev === undefined) {
        const entry = { canonical: b.canonical, via: new Set([file, ...b.via]) };
        starOwners.set(sym, entry);
        bindings.set(sym, entry);
      } else if (prev.canonical !== b.canonical) collision = true;
      else for (const v of b.via) prev.via.add(v);
    }
  }
  return { exact, collision };
}

function resolveExports(file: string, ctx: ExportCtx): ResolvedExports {
  const cached = ctx.cache.get(file);
  if (cached !== undefined) return cached;
  const info = ctx.stack.has(file) ? undefined : ctx.analyses.get(file);
  if (info === undefined) return { exact: false, collision: false, bindings: new Map() };
  ctx.stack.add(file);
  const bindings = new Map<string, ResolvedBinding>();
  const namedExact = mergeNamedExports(file, info, ctx, bindings);
  const star = mergeStarExports(file, info, ctx, bindings);
  ctx.stack.delete(file);
  const result = { exact: namedExact && star.exact, collision: star.collision, bindings };
  ctx.cache.set(file, result);
  return result;
}

function collectBarrelOutgoing(
  barrel: string,
  analyses: ReadonlyMap<string, ModuleAnalysis>,
  pureBarrels: ReadonlySet<string>,
  fileSet: ReadonlySet<string>,
): Set<string> {
  const out = new Set<string>();
  const stack = [barrel];
  const seen = new Set<string>([barrel]);
  while (stack.length > 0) {
    const cur = stack.pop();
    const info = cur === undefined ? undefined : analyses.get(cur);
    if (cur === undefined || info === undefined) continue;
    const specs = [...[...info.namedReexports.values()].map((v) => v.spec), ...info.starSpecs];
    for (const spec of specs) {
      const target = resolveTarget(cur, spec, fileSet);
      out.add(target);
      if (pureBarrels.has(target) && !seen.has(target)) {
        seen.add(target);
        stack.push(target);
      }
    }
  }
  return out;
}

function addBarrelConsumerEdges(
  imp: RuntimeImport,
  barrel: string,
  consumer: string,
  runtimeReverse: Map<string, Set<string>>,
  bindings: ReadonlyMap<string, ResolvedBinding> | undefined,
  outgoing: ReadonlySet<string>,
): void {
  addEdge(runtimeReverse, barrel, consumer);
  const connectAll = () => {
    for (const target of outgoing) addEdge(runtimeReverse, target, consumer);
  };
  const requested =
    imp.kind === "named"
      ? imp.names
      : imp.kind === "namespace" && !imp.escaped && imp.props.length > 0
        ? imp.props
        : undefined;
  if (bindings === undefined || requested === undefined) return connectAll();
  for (const name of requested) {
    const resolved = bindings.get(name);
    if (resolved === undefined) return connectAll();
    for (const via of resolved.via) addEdge(runtimeReverse, via, consumer);
  }
}

function collectPureBarrels(
  analyses: ReadonlyMap<string, ModuleAnalysis>,
  fileSet: ReadonlySet<string>,
) {
  const ctx: ExportCtx = { analyses, fileSet, cache: new Map(), stack: new Set() };
  const pureBarrels = new Set<string>();
  const barrelExports = new Map<string, ResolvedExports>();
  for (const [file, info] of analyses) {
    if (!info.isBarrelCandidate) continue;
    const resolved = resolveExports(file, ctx);
    if (resolved.exact && !resolved.collision) {
      pureBarrels.add(file);
      barrelExports.set(file, resolved);
    }
  }
  const outgoingMap = new Map<string, Set<string>>();
  const crossDirBarrelsByTarget = new Map<string, Set<string>>();
  const barrelParents = new Map<string, Set<string>>();
  for (const barrel of pureBarrels) {
    const outgoing = collectBarrelOutgoing(barrel, analyses, pureBarrels, fileSet);
    outgoingMap.set(barrel, outgoing);
    const barrelDir = posix.dirname(barrel);
    for (const target of outgoing) {
      if (posix.dirname(target) !== barrelDir) addEdge(crossDirBarrelsByTarget, target, barrel);
      if (pureBarrels.has(target)) addEdge(barrelParents, target, barrel);
    }
  }
  return { pureBarrels, barrelExports, outgoingMap, crossDirBarrelsByTarget, barrelParents };
}

function wirePathLiterals(
  file: string,
  specs: readonly string[],
  fileSet: ReadonlySet<string>,
  isGlobalInput: (repoPath: string) => boolean,
  outgoingMap: ReadonlyMap<string, ReadonlySet<string>>,
  fullReverse: Map<string, Set<string>>,
  runtimeReverse: Map<string, Set<string>>,
): void {
  const repoDir = posix.dirname(`engine/${file}`);
  for (const spec of specs) {
    const resolved = posix.normalize(posix.join(repoDir, spec));
    if (!resolved.startsWith("engine/")) continue;
    const target = resolved.slice("engine/".length);
    if (!fileSet.has(target) || isGlobalInput(resolved)) continue;
    addEdge(fullReverse, target, file);
    addEdge(runtimeReverse, target, file);
    for (const member of outgoingMap.get(target) ?? []) addEdge(runtimeReverse, member, file);
  }
}

function markScriptcHelperTests(
  fileSet: ReadonlySet<string>,
  fullReverse: ReadonlyMap<string, ReadonlySet<string>>,
  scriptcTests: Set<string>,
): void {
  const stack = SCRIPTC_HELPERS.filter((f) => fileSet.has(f));
  const seen = new Set(stack);
  while (stack.length > 0) {
    const cur = stack.pop();
    if (cur === undefined) continue;
    if (cur.endsWith(".process.test.ts")) scriptcTests.add(cur);
    for (const imp of fullReverse.get(cur) ?? []) {
      if (!seen.has(imp)) {
        seen.add(imp);
        stack.push(imp);
      }
    }
  }
}

export function buildProcessImportGraph(
  allFiles: readonly string[],
  readSource: (engineRelPath: string) => string,
  isGlobalInput: (repoPath: string) => boolean,
): ProcessImportGraph {
  const fileSet = new Set(allFiles);
  const analyses = new Map<string, ModuleAnalysis>();
  for (const file of allFiles) {
    if (SOURCE_EXT.test(file)) analyses.set(file, analyzeModule(readSource(file), file));
  }
  const { pureBarrels, barrelExports, outgoingMap, crossDirBarrelsByTarget, barrelParents } =
    collectPureBarrels(analyses, fileSet);
  const runtimeReverse = new Map<string, Set<string>>();
  const fullReverse = new Map<string, Set<string>>();
  const scriptcTests = new Set<string>();
  for (const [file, info] of analyses) {
    for (const spec of info.allRelSpecs)
      addEdge(fullReverse, resolveTarget(file, spec, fileSet), file);
    if (info.isScriptcTest) {
      scriptcTests.add(file);
      for (const entry of info.scriptcStringEntries) {
        if (fileSet.has(entry)) addEdge(fullReverse, entry, file);
      }
    }
    if (!pureBarrels.has(file)) {
      for (const imp of info.runtimeImports) {
        const target = resolveTarget(file, imp.spec, fileSet);
        const outgoing = outgoingMap.get(target);
        if (outgoing !== undefined) {
          addBarrelConsumerEdges(
            imp,
            target,
            file,
            runtimeReverse,
            barrelExports.get(target)?.bindings,
            outgoing,
          );
        } else addEdge(runtimeReverse, target, file);
      }
    }
    wirePathLiterals(
      file,
      info.pathLiteralSpecs,
      fileSet,
      isGlobalInput,
      outgoingMap,
      fullReverse,
      runtimeReverse,
    );
  }
  markScriptcHelperTests(fileSet, fullReverse, scriptcTests);
  return { runtimeReverse, fullReverse, scriptcTests, crossDirBarrelsByTarget, barrelParents };
}

export function expandBarrelParents(
  seeds: readonly string[],
  barrelParents: ReadonlyMap<string, ReadonlySet<string>>,
): string[] {
  const expanded = seeds.filter((seed) => barrelParents.has(seed));
  return expanded.length === 0
    ? [...seeds]
    : [...new Set([...seeds, ...reverseClosure(expanded, barrelParents)])];
}

export function reverseClosure(
  seeds: readonly string[],
  reverse: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> {
  const seen = new Set<string>(seeds);
  const stack = [...seeds];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) continue;
    for (const importer of reverse.get(node) ?? []) {
      if (!seen.has(importer)) {
        seen.add(importer);
        stack.push(importer);
      }
    }
  }
  return seen;
}

const cmpPath = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function pickLightestTest(
  tests: readonly string[],
  weights: ReadonlyMap<string, number>,
  defaultWeight: number,
): string | undefined {
  return [...tests].sort((a, b) => {
    const diff = (weights.get(a) ?? defaultWeight) - (weights.get(b) ?? defaultWeight);
    return diff !== 0 ? diff : cmpPath(a, b);
  })[0];
}

export type CrossDirGuardOptions = {
  visited: ReadonlySet<string>;
  candidates: readonly string[];
  candidateSet: ReadonlySet<string>;
  graph: ProcessImportGraph;
  weights: ReadonlyMap<string, number>;
  defaultWeight: number;
  subtreeTests: (engineRelPath: string, candidates: readonly string[]) => string[];
  selected: Set<string>;
};

export function addCrossDirBarrelGuards(opts: CrossDirGuardOptions): void {
  const barrels = new Set<string>();
  for (const node of opts.visited) {
    for (const b of opts.graph.crossDirBarrelsByTarget.get(node) ?? []) barrels.add(b);
  }
  for (const barrel of [...barrels].sort(cmpPath)) {
    const consumers = [...reverseClosure([barrel], opts.graph.runtimeReverse)].filter((f) =>
      opts.candidateSet.has(f),
    );
    if (consumers.some((f) => opts.selected.has(f))) continue;
    const pool = consumers.length > 0 ? consumers : opts.subtreeTests(barrel, opts.candidates);
    const guard = pickLightestTest(pool, opts.weights, opts.defaultWeight);
    if (guard !== undefined) opts.selected.add(guard);
  }
}
