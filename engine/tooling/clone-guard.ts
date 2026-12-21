import { createHash } from "node:crypto";
import { globSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

/** Minimum AST nodes and source lines for a function to count as a clone candidate. */
const MIN_NODES = 40;
const MIN_LINES = 12;

/**
 * Approved structural clones, keyed by the hash printed in the violation message.
 * The reason must name the files and symbols involved. Any edit to a clone changes
 * its hash, so an approval never silently outlives the code it covered.
 */
export const APPROVED_CLONES: Readonly<Record<string, string>> = {};

type CloneSite = { file: string; line: number; endLine: number };
export type CloneViolation = { hash: string; first: CloneSite; second: CloneSite };

type AstNode = { type: string; start?: number; end?: number; [key: string]: unknown };
type ParseSyncFn = (filename: string, sourceText: string) => { program: AstNode };
type Candidate = CloneSite & { hash: string };

const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
// Spans and type-only syntax never make two bodies different code.
const SKIP_KEYS = new Set([
  "start",
  "end",
  "loc",
  "span",
  "range",
  "raw",
  "decorators",
  "typeAnnotation",
  "returnType",
  "typeParameters",
  "typeArguments",
  "superTypeArguments",
]);
// Property names carry meaning (`a.send` vs `a.save`); binding and reference names do not.
const NAME_KEYS = new Set(["property", "key"]);

function loadParseSync(): ParseSyncFn {
  const engineRoot = join(import.meta.dirname, "..");
  const knipPkg = realpathSync(join(engineRoot, "node_modules", "knip", "package.json"));
  return (createRequire(knipPkg)("oxc-parser") as { parseSync: ParseSyncFn }).parseSync;
}

const parseSync = loadParseSync();

function isNode(value: unknown): value is AstNode {
  return (
    typeof value === "object" && value !== null && "type" in value && typeof value.type === "string"
  );
}

function literalToken(node: AstNode): string {
  if (node.type === "TemplateElement" && isNode(node.value)) return `T:${String(node.value.raw)}`;
  return `L:${typeof node.value}:${String(node.raw ?? node.value)}`;
}

/** Appends a span-free token stream for `node` to `out` and returns its node count. */
function canonicalize(node: AstNode, keepName: boolean, out: string[]): number {
  if (node.type === "Identifier") {
    out.push(keepName ? `I:${String(node.name)}` : "$");
    return 1;
  }
  if (node.type === "Literal" || node.type === "TemplateElement") {
    out.push(literalToken(node));
    return 1;
  }
  out.push(`(${node.type}`);
  let count = 1;
  for (const [key, value] of Object.entries(node)) {
    if (key === "type" || SKIP_KEYS.has(key) || value === null || value === undefined) continue;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      out.push(`${key}=${String(value)}`);
      continue;
    }
    const keep = NAME_KEYS.has(key) && node.computed !== true;
    for (const child of Array.isArray(value) ? value : [value]) {
      if (isNode(child)) count += canonicalize(child, keep, out);
    }
  }
  out.push(")");
  return count;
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

function isScannable(file: string): boolean {
  return !/\.test\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/u.test(file);
}

function collectCandidates(file: string, source: string): Candidate[] {
  let program: AstNode;
  try {
    program = parseSync(file, source).program;
  } catch {
    return [];
  }
  const starts = [0];
  for (let i = 0; i < source.length; i++) if (source.charCodeAt(i) === 10) starts.push(i + 1);
  const found: Candidate[] = [];
  const visit = (node: AstNode): void => {
    if (
      FUNCTIONS.has(node.type) &&
      typeof node.start === "number" &&
      typeof node.end === "number"
    ) {
      const tokens: string[] = [];
      const nodes = canonicalize(node, false, tokens);
      const line = lineAt(starts, node.start);
      const endLine = lineAt(starts, node.end);
      if (nodes >= MIN_NODES && endLine - line + 1 >= MIN_LINES) {
        const hash = createHash("sha256").update(tokens.join(" ")).digest("hex").slice(0, 12);
        found.push({ file, line, endLine, hash });
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (SKIP_KEYS.has(key)) continue;
      for (const child of Array.isArray(value) ? value : [value]) if (isNode(child)) visit(child);
    }
  };
  visit(program);
  return found;
}

function groupByHash(candidates: readonly Candidate[]): Map<string, Candidate[]> {
  const groups = new Map<string, Candidate[]>();
  for (const c of candidates) groups.set(c.hash, [...(groups.get(c.hash) ?? []), c]);
  return groups;
}

/**
 * Finds functions whose normalized AST repeats elsewhere (another file or another
 * function in the same file). Only the outermost clone is reported, so a cloned
 * function does not also report every cloned helper nested inside it.
 */
export function scanSourceForClones(
  sources: Readonly<Record<string, string>>,
  allowlist: Readonly<Record<string, string>> = APPROVED_CLONES,
): CloneViolation[] {
  const all = Object.entries(sources)
    .filter(([file]) => isScannable(file))
    .flatMap(([file, source]) => collectCandidates(file, source));
  const repeated = new Set(
    [...groupByHash(all)].filter(([, group]) => group.length > 1).map(([hash]) => hash),
  );
  const inRepeated = all.filter((c) => repeated.has(c.hash));
  const outermost = inRepeated.filter(
    (c) =>
      !inRepeated.some(
        (o) =>
          o !== c &&
          o.file === c.file &&
          o.line <= c.line &&
          c.endLine <= o.endLine &&
          (o.line < c.line || c.endLine < o.endLine),
      ),
  );
  return [...groupByHash(outermost)].flatMap(([hash, [first, ...rest]]) =>
    first === undefined || Object.hasOwn(allowlist, hash)
      ? []
      : rest.map((second) => ({ hash, first, second })),
  );
}

export function scanEngineForClones(
  engineRoot: string,
  allowlist: Readonly<Record<string, string>> = APPROVED_CLONES,
): CloneViolation[] {
  const opts = { cwd: engineRoot, exclude: ["**/node_modules/**", "**/*.test.*", "**/*.d.*"] };
  const files = globSync("src/**/*.{ts,mts,cts,tsx,mjs}", opts).sort();
  const sources = Object.fromEntries(
    files.map((f) => [f.replaceAll("\\", "/"), readFileSync(join(engineRoot, f), "utf8")]),
  );
  return scanSourceForClones(sources, allowlist);
}

if (import.meta.main) {
  const violations = scanEngineForClones(join(import.meta.dirname, ".."));
  for (const { hash, first, second } of violations) {
    console.error(
      `clone-guard: ${first.file}:${first.line} <-> ${second.file}:${second.line} (${hash})`,
    );
  }
  if (violations.length > 0) {
    console.error(
      "Extract the shared code, or add the hash with a reason to APPROVED_CLONES in tooling/clone-guard.ts.",
    );
    process.exitCode = 1;
  }
}
