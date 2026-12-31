import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join, posix } from "node:path";

type PinRule = readonly [string, RegExp, boolean?, boolean?];
export type SourceHashInput =
  | { kind: "closure"; entry: string }
  | { kind: "file"; path: string }
  | { kind: "prefix"; prefix: string; exclude?: RegExp }
  | { kind: "workflow-pins"; path: string; extractors: readonly PinRule[] };
export type RepoSnapshot = { readonly files: ReadonlyMap<string, () => string> };
export type SourceHashResult = { hash: string; fullHash: string; files: readonly string[] };

const WORKFLOW_PINS: readonly PinRule[] = [
  ["ziglang", /\bziglang==(\$\{\{[^}]*\}\}|[^\s"'`#]+)/gu, true],
  ["node-version", /^\s*node-version:\s*["']?([^"'\s#]+)["']?/gmu],
  ["node-version-file", /^\s*node-version-file:\s*["']?([^"'\s#]+)["']?/gmu],
  ["runs-on", /^\s*runs-on:\s*["']?([^"'\n#]+?)["']?\s*$/gmu],
];
export const RELEASE_PINS: readonly PinRule[] = [
  ...WORKFLOW_PINS,
  ["build-targets", /\bfor\s+target\s+in\s+([^;\n]+)/gu],
  [
    "native-build-cmd",
    /^\s*(node\s+tooling\/native-build\.ts(?:[^\n\\]|\\(?!\n))*(?:\\\n(?:[^\n\\]|\\(?!\n))*)*)/gmu,
  ],
  [
    "build-node-bundle-cmd",
    /^[ \t]*([^\n]*\bbuild-node-bundle\.ts(?![\w.-])[^\n]*)/gmu,
    false,
    true,
  ],
  [
    "compiler-env",
    /^\s*(?:export\s+)?((?:AO_BUILD_|ZIG_|SCRIPTC_|CC|CXX|CFLAGS|LDFLAGS)\w*=[^\n]+)/gmu,
  ],
];
const FIXED =
  "engine/bridge.py engine/contracts/wire-v1.json engine/package.json engine/pnpm-lock.yaml engine/pnpm-workspace.yaml engine/tsconfig.json .nvmrc".split(
    " ",
  );
export const SOURCE_HASH_INPUTS: readonly SourceHashInput[] = [
  { kind: "closure", entry: "engine/src/native.ts" },
  { kind: "closure", entry: "engine/src/cli.ts" },
  { kind: "closure", entry: "engine/tooling/native-build.ts" },
  { kind: "closure", entry: "engine/tooling/build-node-bundle.ts" },
  {
    kind: "prefix",
    prefix: "engine/tooling/cross/",
    exclude: /(?:^|\/)node_modules\/|\.test\.[^/]+$/u,
  },
  ...FIXED.map((path): SourceHashInput => ({ kind: "file", path })),
  { kind: "workflow-pins", path: ".github/workflows/native-engine.yml", extractors: WORKFLOW_PINS },
  { kind: "workflow-pins", path: ".github/workflows/engine-build.yml", extractors: RELEASE_PINS },
  { kind: "workflow-pins", path: ".github/workflows/engine-publish.yml", extractors: RELEASE_PINS },
  { kind: "workflow-pins", path: ".github/workflows/engine-release.yml", extractors: RELEASE_PINS },
];

type AstNode = { type: string; [key: string]: unknown };
type OxcResult = {
  program: AstNode;
  errors: readonly { message: string }[];
  module: {
    staticImports: readonly { moduleRequest: { value: string } }[];
    staticExports: readonly { entries: readonly { moduleRequest: { value: string } | null }[] }[];
    dynamicImports: readonly unknown[];
  };
};
type ParseSyncFn = (file: string, src: string) => OxcResult;

const SOURCE_EXT = /\.(?:[cm]?ts|[cm]?js|tsx|jsx)$/u;
const PREFETCH_RE = /^(?:engine\/(?:src|tooling\/(?:guard|cross))\/|(?!engine\/))/u;
const TEST_RE = /\.test\.[^/]+$/u;
let parseSync: ParseSyncFn | undefined;

export function parseAst(source: string, filename = "file.ts"): OxcResult {
  parseSync ??= (
    createRequire(realpathSync(join(import.meta.dirname, "../node_modules/knip/package.json")))(
      "oxc-parser",
    ) as { parseSync: ParseSyncFn }
  ).parseSync;
  const parsed = parseSync(filename, source);
  if (parsed.errors.length > 0)
    throw new Error(`parse error in ${filename}: ${parsed.errors[0]?.message ?? ""}`);
  return parsed;
}

export function runGit(root: string, args: readonly string[], env?: NodeJS.ProcessEnv): string {
  const res = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    env,
  });
  if (res.error !== undefined) throw res.error;
  if (res.status !== 0) throw new Error(`git ${args[0] ?? ""} failed: ${res.stderr.trim()}`);
  return res.stdout;
}

export function readGitBlobs(
  root: string,
  shas: readonly string[],
  cache: Map<string, string>,
  env?: NodeJS.ProcessEnv,
): void {
  const missing = [...new Set(shas)].filter((s) => !cache.has(s));
  if (missing.length === 0) return;
  const opts = { cwd: root, input: `${missing.join("\n")}\n`, maxBuffer: 64 * 1024 * 1024, env };
  const res = spawnSync("git", ["cat-file", "--batch"], opts);
  if (res.error !== undefined) throw res.error;
  if (res.status !== 0) throw new Error(`git cat-file: ${res.stderr.toString("utf8").trim()}`);
  let off = 0;
  for (const sha of missing) {
    const nl = res.stdout.indexOf(0x0a, off);
    if (nl < 0) throw new Error(`unexpected EOF reading git blob ${sha}`);
    const [, kind, rawLen] = res.stdout.subarray(off, nl).toString("utf8").split(" ");
    off = nl + 1;
    if (kind !== "blob") throw new Error(`missing or non-blob git object ${sha}`);
    const len = Number(rawLen);
    if (!Number.isSafeInteger(len) || len < 0) throw new Error(`invalid blob length: ${sha}`);
    cache.set(sha, res.stdout.subarray(off, off + len).toString("utf8"));
    off += len + 1;
  }
}

export function snapshotAtCommit(
  root: string,
  rev: string,
  cache: Map<string, string>,
  specs: readonly string[],
  fixed: ReadonlySet<string>,
  env?: NodeJS.ProcessEnv,
): RepoSnapshot {
  const tree = new Map<string, string>();
  const shas: string[] = [];
  for (const entry of runGit(root, ["ls-tree", "-r", "-z", rev, "--", ...specs], env).split("\0")) {
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const [, kind, sha] = entry.slice(0, tab).split(" ");
    const p = entry.slice(tab + 1);
    if (kind !== "blob" || sha === undefined) continue;
    tree.set(p, sha);
    if (!cache.has(sha) && (fixed.has(p) || (PREFETCH_RE.test(p) && !TEST_RE.test(p))))
      shas.push(sha);
  }
  readGitBlobs(root, shas, cache, env);
  const files = new Map<string, () => string>();
  for (const [p, sha] of tree) {
    files.set(p, () => {
      if (!cache.has(sha)) readGitBlobs(root, [sha], cache, env);
      return cache.get(sha) ?? "";
    });
  }
  return { files };
}
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const isRel = (s: string | undefined): s is string =>
  s !== undefined && (s.startsWith("./") || s.startsWith("../"));
const isNode = (v: unknown): v is AstNode =>
  typeof v === "object" && v !== null && typeof (v as AstNode).type === "string";

function readDynamicSpec(node: unknown): string | undefined {
  if (!isNode(node)) return undefined;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type !== "TemplateLiteral") return undefined;
  const ex = node.expressions as unknown[] | undefined;
  const qs = node.quasis as unknown[] | undefined;
  if (ex?.length !== 0 || qs?.length !== 1 || !isNode(qs[0])) return undefined;
  const val = qs[0].value as { cooked?: string | null; raw?: string } | undefined;
  return val?.cooked ?? val?.raw;
}

function walkDynamic(v: unknown, specs: string[]): void {
  if (Array.isArray(v)) {
    for (const item of v as unknown[]) walkDynamic(item, specs);
    return;
  }
  if (!isNode(v)) return;
  if (v.type === "ImportExpression") {
    const spec = readDynamicSpec(v.source);
    if (isRel(spec)) specs.push(spec);
  }
  for (const child of Object.values(v)) walkDynamic(child, specs);
}

const relativeImportCache = new Map<string, { source: string; specs: readonly string[] }>();

export function extractRelativeImports(source: string, filename = "file.ts"): string[] {
  const cached = relativeImportCache.get(filename);
  if (cached !== undefined && cached.source === source) return [...cached.specs];
  const { program, module: mod } = parseAst(source, filename);
  const specs: string[] = [];
  for (const imp of mod.staticImports)
    if (isRel(imp.moduleRequest.value)) specs.push(imp.moduleRequest.value);
  for (const exp of mod.staticExports)
    for (const e of exp.entries)
      if (isRel(e.moduleRequest?.value)) specs.push(e.moduleRequest.value);
  if (mod.dynamicImports.length > 0) walkDynamic(program, specs);
  if (relativeImportCache.size >= 4096) relativeImportCache.clear();
  relativeImportCache.set(filename, { source, specs });
  return [...specs];
}

export function extractWorkflowPins(
  path: string,
  src: string,
  rules: readonly PinRule[],
): string[] {
  const cleaned = src.replaceAll("\r\n", "\n").replaceAll(/(?:^|[ \t])#[^\n]*/gmu, "");
  const logical = cleaned.replaceAll(/\\\n[ \t]*/gu, " ");
  return rules.map(([name, pattern, noDynamic, foldContinuations]) => {
    const input = foldContinuations === true ? logical : cleaned;
    const matches = [...input.matchAll(new RegExp(pattern.source, pattern.flags))];
    const vals = [
      ...new Set(
        matches.map((m) => (m[1] ?? "").replaceAll(/\\\n\s*/gu, " ").trim()).filter(Boolean),
      ),
    ].sort(cmp);
    const dyn = noDynamic === true ? vals.find((v) => v.includes("$")) : undefined;
    if (dyn !== undefined) throw new Error(`dynamic ${name} pin in ${path}: ${dyn}`);
    return `pin\0${path}\0${name}\0${vals.join(",")}`;
  });
}

export function walkClosure(entry: string, snapshot: RepoSnapshot, collected: Set<string>): void {
  const queue = snapshot.files.has(entry) ? [entry] : [];
  while (queue.length > 0) {
    const cur = queue.pop();
    if (cur === undefined || collected.has(cur)) continue;
    collected.add(cur);
    const reader = SOURCE_EXT.test(cur) ? snapshot.files.get(cur) : undefined;
    if (reader === undefined) continue;
    for (const spec of extractRelativeImports(reader(), cur)) {
      const target = posix.normalize(posix.join(posix.dirname(cur), spec));
      if (snapshot.files.has(target) && !collected.has(target)) queue.push(target);
    }
  }
}

export function sourceInputSelectionPaths(inputs = SOURCE_HASH_INPUTS): string[] {
  return [
    ...new Set(
      inputs.map((i) => (i.kind === "closure" ? i.entry : i.kind === "prefix" ? i.prefix : i.path)),
    ),
  ].sort(cmp);
}

export function computeSourceHash(
  snapshot: RepoSnapshot,
  inputs = SOURCE_HASH_INPUTS,
): SourceHashResult {
  const fileSet = new Set<string>();
  const pinSet = new Set<string>();
  for (const input of inputs) {
    if (input.kind === "closure") walkClosure(input.entry, snapshot, fileSet);
    else if (input.kind === "file" && snapshot.files.has(input.path)) fileSet.add(input.path);
    else if (input.kind === "prefix") {
      for (const p of snapshot.files.keys())
        if (p.startsWith(input.prefix) && !(input.exclude?.test(p) ?? false)) fileSet.add(p);
    } else if (input.kind === "workflow-pins") {
      const r = snapshot.files.get(input.path);
      if (r !== undefined)
        for (const pin of extractWorkflowPins(input.path, r(), input.extractors)) pinSet.add(pin);
    }
  }
  const files = [...fileSet].sort(cmp);
  const outer = createHash("sha256").update("ao-engine-source-hash-v1\n");
  for (const f of files) {
    const r = snapshot.files.get(f);
    if (r === undefined) continue;
    outer.update(
      `file\0${f}\0${createHash("sha256").update(r().replaceAll("\r\n", "\n"), "utf8").digest("hex")}\n`,
    );
  }
  for (const pin of [...pinSet].sort(cmp)) outer.update(`${pin}\n`);
  const fullHash = outer.digest("hex");
  return { hash: fullHash.slice(0, 16), fullHash, files };
}
