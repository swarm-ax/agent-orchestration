import { createHash } from "node:crypto";
import { posix } from "node:path";

type PinExtractor = { readonly name: string; readonly pattern: RegExp };

export type SourceHashInput =
  | { readonly kind: "closure"; readonly entry: string }
  | { readonly kind: "file"; readonly path: string }
  | { readonly kind: "prefix"; readonly prefix: string; readonly exclude?: RegExp }
  | {
      readonly kind: "workflow-pins";
      readonly path: string;
      readonly extractors: readonly PinExtractor[];
    };

export type RepoSnapshot = { readonly files: ReadonlyMap<string, () => string> };
export type SourceHashResult = {
  readonly hash: string;
  readonly fullHash: string;
  readonly files: readonly string[];
};

const WORKFLOW_PINS: readonly PinExtractor[] = [
  { name: "ziglang", pattern: /\bziglang==([^\s"'`#]+)/gu },
  { name: "node-version", pattern: /^\s*node-version:\s*["']?([^"'\s#]+)["']?/gmu },
  { name: "node-version-file", pattern: /^\s*node-version-file:\s*["']?([^"'\s#]+)["']?/gmu },
];

export const SOURCE_HASH_INPUTS: readonly SourceHashInput[] = [
  { kind: "closure", entry: "engine/src/native.ts" },
  { kind: "closure", entry: "engine/tooling/native-build.ts" },
  {
    kind: "prefix",
    prefix: "engine/tooling/cross/",
    exclude: /(?:^|\/)node_modules\/|\.test\.[^/]+$/u,
  },
  ...[
    "engine/package.json",
    "engine/pnpm-lock.yaml",
    "engine/pnpm-workspace.yaml",
    "engine/tsconfig.json",
    ".nvmrc",
  ].map((path): SourceHashInput => ({ kind: "file", path })),
  ...[".github/workflows/native-engine.yml", ".github/workflows/engine-release.yml"].map(
    (path): SourceHashInput => ({ kind: "workflow-pins", path, extractors: WORKFLOW_PINS }),
  ),
];

const REGEX_AFTER = new Set(
  "return throw case delete void typeof instanceof in of yield await new".split(" "),
);
const SOURCE_EXT = /\.(?:[cm]?ts|[cm]?js|tsx|jsx)$/u;
const WS_COMMENT = /(?:\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/)+/uy;
const STR_LIT = /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/uy;
const REGEX_LIT = /\/(?:\\.|\[(?:\\.|[^\]\n])*\]|[^/\\\n])+\/[a-z]*/uy;
const IDENT = /[\w$]+/uy;
const TPL_CHUNK = /(?:\\[\s\S]|[^`\\$]|\$(?!\{))+/uy;

const asciiCompare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const matchAt = (re: RegExp, src: string, i: number): string | undefined => {
  re.lastIndex = i;
  return re.exec(src)?.[0];
};
type Lex = { i: number; regex: boolean; prev: string; prev2: string; specs: string[] };
const pushTok = (lex: Lex, tok: string, regex: boolean): void => {
  lex.prev2 = lex.prev;
  lex.prev = tok;
  lex.regex = regex;
};

function scanTemplate(src: string, lex: Lex, scanBlock: (nested: boolean) => void): void {
  lex.i += 1;
  while (lex.i < src.length) {
    lex.i += matchAt(TPL_CHUNK, src, lex.i)?.length ?? 0;
    if (src[lex.i] === "`") {
      lex.i += 1;
      break;
    }
    if (!src.startsWith("${", lex.i)) break;
    lex.i += 2;
    lex.regex = true;
    scanBlock(true);
  }
  pushTok(lex, "`", false);
}

function scanString(src: string, lex: Lex, quote: string): void {
  const raw = matchAt(STR_LIT, src, lex.i) ?? quote;
  lex.i += raw.length;
  const val = raw.slice(1, -1);
  const ok =
    lex.prev === "from" || lex.prev === "import" || (lex.prev2 === "import" && lex.prev === "(");
  if (ok && (val.startsWith("./") || val.startsWith("../"))) lex.specs.push(val);
  pushTok(lex, '"', false);
}

function consumeLexeme(
  src: string,
  lex: Lex,
  braces: { depth: number },
  nested: boolean,
  scanBlock: (inner: boolean) => void,
): boolean {
  const ch = src[lex.i] ?? "";
  if (ch === '"' || ch === "'") {
    scanString(src, lex, ch);
    return false;
  }
  if (ch === "`") {
    scanTemplate(src, lex, scanBlock);
    return false;
  }
  const hit =
    (ch === "/" && lex.regex ? matchAt(REGEX_LIT, src, lex.i) : undefined) ??
    matchAt(IDENT, src, lex.i);
  if (hit !== undefined) {
    lex.i += hit.length;
    pushTok(lex, hit.startsWith("/") ? "/" : hit, !hit.startsWith("/") && REGEX_AFTER.has(hit));
    return false;
  }
  lex.i += 1;
  if (ch === "{") braces.depth += 1;
  if (ch === "}" && nested && braces.depth === 0) return true;
  if (ch === "}") braces.depth -= 1;
  pushTok(lex, ch, ch !== ")" && ch !== "]" && ch !== "}");
  return false;
}

export function extractRelativeImports(source: string): string[] {
  const nl = source.startsWith("#!") ? source.indexOf("\n") : -1;
  const lex: Lex = {
    i: source.startsWith("#!") ? (nl < 0 ? source.length : nl + 1) : 0,
    regex: true,
    prev: "",
    prev2: "",
    specs: [],
  };
  const scanBlock = (nested: boolean): void => {
    const braces = { depth: 0 };
    while (lex.i < source.length) {
      lex.i += matchAt(WS_COMMENT, source, lex.i)?.length ?? 0;
      if (lex.i >= source.length || consumeLexeme(source, lex, braces, nested, scanBlock)) return;
    }
  };
  scanBlock(false);
  return lex.specs;
}

function extractWorkflowPins(
  path: string,
  src: string,
  extractors: readonly PinExtractor[],
): string[] {
  const cleaned = src.replaceAll("\r\n", "\n").replaceAll(/(?:^|[ \t])#[^\n]*/gmu, "");
  return extractors.map(({ name, pattern }) => {
    const vals = [
      ...new Set(
        [...cleaned.matchAll(new RegExp(pattern.source, pattern.flags))]
          .map((m) => m[1] ?? "")
          .filter((v) => v !== ""),
      ),
    ].sort(asciiCompare);
    return `pin\0${path}\0${name}\0${vals.join(",")}`;
  });
}

function walkClosure(entry: string, snapshot: RepoSnapshot, collected: Set<string>): void {
  const queue = snapshot.files.has(entry) ? [entry] : [];
  while (queue.length > 0) {
    const current = queue.pop();
    if (current === undefined || collected.has(current)) continue;
    collected.add(current);
    const reader = SOURCE_EXT.test(current) ? snapshot.files.get(current) : undefined;
    if (reader === undefined) continue;
    for (const spec of extractRelativeImports(reader())) {
      const target = posix.normalize(posix.join(posix.dirname(current), spec));
      if (snapshot.files.has(target) && !collected.has(target)) queue.push(target);
    }
  }
}

export function sourceInputSelectionPaths(
  inputs: readonly SourceHashInput[] = SOURCE_HASH_INPUTS,
): string[] {
  const raw = inputs.map((i) =>
    i.kind === "closure" ? i.entry : i.kind === "prefix" ? i.prefix : i.path,
  );
  return [...new Set(raw)].sort(asciiCompare);
}

export function computeSourceHash(
  snapshot: RepoSnapshot,
  inputs: readonly SourceHashInput[] = SOURCE_HASH_INPUTS,
): SourceHashResult {
  const fileSet = new Set<string>();
  const pinSet = new Set<string>();
  for (const input of inputs) {
    if (input.kind === "closure") walkClosure(input.entry, snapshot, fileSet);
    else if (input.kind === "file" && snapshot.files.has(input.path)) fileSet.add(input.path);
    else if (input.kind === "prefix") {
      for (const path of snapshot.files.keys()) {
        if (path.startsWith(input.prefix) && !(input.exclude?.test(path) ?? false))
          fileSet.add(path);
      }
    } else if (input.kind === "workflow-pins") {
      const reader = snapshot.files.get(input.path);
      if (reader !== undefined) {
        for (const pin of extractWorkflowPins(input.path, reader(), input.extractors))
          pinSet.add(pin);
      }
    }
  }
  const files = [...fileSet].sort(asciiCompare);
  const outer = createHash("sha256").update("ao-engine-source-hash-v1\n");
  for (const file of files) {
    const reader = snapshot.files.get(file);
    if (reader === undefined) continue;
    const digest = createHash("sha256")
      .update(reader().replaceAll("\r\n", "\n"), "utf8")
      .digest("hex");
    outer.update(`file\0${file}\0${digest}\n`);
  }
  for (const pin of [...pinSet].sort(asciiCompare)) outer.update(`${pin}\n`);
  const fullHash = outer.digest("hex");
  return { hash: fullHash.slice(0, 16), fullHash, files };
}
