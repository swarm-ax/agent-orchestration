import { pythonRegex } from "../parity/regex.ts";

export type ReviewLine =
  | { kind: "add" | "context"; text: string; line: number }
  | { kind: "delete"; text: string; line: number };

export interface ReviewHunk {
  header: string;
  lines: readonly ReviewLine[];
}

export interface ReviewFile {
  path: string;
  previousPath?: string;
  similarity?: number;
  hunks?: readonly ReviewHunk[];
}

export interface ReviewDiff {
  base: string;
  head: string;
  files: readonly ReviewFile[];
}

export interface SieveInput extends ReviewDiff {
  mergeTreeConflicts?: readonly string[];
  receiptPresent?: boolean;
  receiptError?: string;
  ciFailures?: readonly string[];
  lintFailures?: readonly string[];
  workflowFailures?: readonly string[];
  sizeBudgetLoc?: number;
  extraChecks?: readonly SieveCheck[];
}

export interface SieveFinding {
  file?: string;
  line?: number;
  rule: string;
  message: string;
  severity: "blocker" | "warning";
}

export type SieveCheck = (input: Readonly<SieveInput>) => readonly SieveFinding[];

export interface SieveResult {
  pass: boolean;
  blockers: SieveFinding[];
  warnings: SieveFinding[];
}

const testPath = pythonRegex(
  "(?:^|/)(?:tests?|__tests__|fixtures?|__fixtures__|testdata|__snapshots__)(?:/|$)|(?:^|/)(?:test_[^/]+\\.py|conftest\\.py)$|(?:\\.test|\\.spec|_test)\\.[^/]+$",
  "i",
);
const docPath = pythonRegex("(?:^|/)(?:docs?|documentation)(?:/|$)|\\.(?:md|mdx|rst|adoc)$", "i");
const cliPath = pythonRegex(
  "(?:^|/)(?:cli|bin)(?:/|$)|(?:^|/)(?:cli|cli-output|[^/]+-cli)\\.[^/]+$",
);
const markerStart = pythonRegex("^<{7,} [^ ]");
const markerEnd = pythonRegex("^>{7,} [^ ]");
const markerMiddle = pythonRegex("^={7,}$");
const DEFAULT_SIZE_BUDGET_LOC = 800;
const concurrencyLayers = [
  { name: "cache", pattern: pythonRegex("(?:cache|stale|\\bttl\\b|\\bswr\\b|\\betag\\b)", "i") },
  {
    name: "coordination",
    pattern: pythonRegex(
      "(?:semaphore|singleflight|coalesc|mutex|\\block\\b|barrier|inflight)",
      "i",
    ),
  },
  {
    name: "cancellation",
    pattern: pythonRegex("(?:abortcontroller|abortsignal|promise\\.race|cancel)", "i"),
  },
] as const;

export function reviewPathKind(path: string): "production" | "tests" | "docs" {
  if (docPath.test(path)) return "docs";
  return testPath.test(path) ? "tests" : "production";
}

function blocker(rule: string, message: string): SieveFinding {
  return { rule, message, severity: "blocker" };
}

function warning(rule: string, message: string): SieveFinding {
  return { rule, message, severity: "warning" };
}

function failureBlockers(
  rule: string,
  label: string,
  items: readonly string[] | undefined,
): SieveFinding[] {
  const findings: SieveFinding[] = [];
  for (const raw of items ?? []) {
    const detail = raw.trim();
    if (detail !== "") findings.push(blocker(rule, `${label}: ${detail}`));
  }
  return findings;
}

const tsJsPath = pythonRegex("\\.(?:ts|tsx|cts|mts|js|jsx|cjs|mjs)$", "i");

function isPythonPath(path: string): boolean {
  return path.endsWith(".py") || path.endsWith(".pyi");
}

function isTsJsPath(path: string): boolean {
  return tsJsPath.test(path);
}

function isVectorFixture(path: string): boolean {
  if (reviewPathKind(path) === "docs") return false;
  const lower = path.toLowerCase();
  return lower.includes("vector") && lower.endsWith(".json");
}

function scanProductionHunk(
  lines: readonly ReviewLine[],
  python: boolean,
  matchedLayers: Set<string>,
): number {
  let prodLoc = 0;
  const frames: LexFrame[] = [];
  for (const line of lines) {
    if (line.kind === "delete") {
      prodLoc++;
      continue;
    }
    if (line.kind === "context" && frames.length === 0 && contextDelimiter.test(line.text.trim())) {
      continue;
    }
    const { code } = stripNonCode(line.text, python, frames);
    if (line.kind !== "add") continue;
    prodLoc++;
    for (const layer of concurrencyLayers) {
      if (layer.pattern.test(code)) matchedLayers.add(layer.name);
    }
  }
  return prodLoc;
}

function heuristicWarnings(input: SieveInput): SieveFinding[] {
  const warnings: SieveFinding[] = [];
  const budget = input.sizeBudgetLoc ?? DEFAULT_SIZE_BUDGET_LOC;
  let prodLoc = 0;
  let touchesPython = false;
  let touchesTsJs = false;
  const matchedLayers = new Set<string>();
  for (const file of input.files) {
    if (reviewPathKind(file.path) !== "production") continue;
    const python = isPythonPath(file.path);
    if (python) touchesPython = true;
    if (isTsJsPath(file.path)) touchesTsJs = true;
    for (const hunk of file.hunks ?? []) {
      prodLoc += scanProductionHunk(hunk.lines, python, matchedLayers);
    }
  }
  if (prodLoc > budget) {
    warnings.push(
      warning(
        "size-budget",
        `Production diff has ${prodLoc} added/deleted lines (budget: ${budget}).`,
      ),
    );
  }
  if (touchesPython && touchesTsJs && !input.files.some((file) => isVectorFixture(file.path))) {
    warnings.push(
      warning(
        "dual-engine-smell",
        "Production diff touches both Python and TypeScript/JavaScript without a shared vector fixture.",
      ),
    );
  }
  if (matchedLayers.size >= 2) {
    warnings.push(
      warning(
        "multi-layer-concurrency-smell",
        `Added production lines combine concurrency/caching layers (${[...matchedLayers].join(", ")}).`,
      ),
    );
  }
  return warnings;
}

const regexLiteral = pythonRegex(String.raw`^/(?:\\.|\[(?:\\.|[^\\\]])*\]|[^/\\\[])+/[a-z]*`);
const regexPrefix = pythonRegex(
  String.raw`(?:^|[=(\[{:;,!?&|~^%*/<>+\-]|\b(?:return|throw|yield|case))\s*$`,
);
const contextDelimiter = pythonRegex("^(`|\x22{3}|''')\\s*[;,)]*$");
const suppression = pythonRegex(String.raw`(?:^|\s)review-sieve: allow-debug(?:\s|$)`);
const debugPatterns = [
  { name: "debugger;", pattern: pythonRegex(String.raw`(?<![\w$.])debugger\s*;`) },
  { name: "breakpoint()", pattern: pythonRegex(String.raw`(?<![\w$.])breakpoint\(\s*\)`) },
  { name: "pdb.set_trace()", pattern: pythonRegex(String.raw`(?<![\w$.])pdb\.set_trace\(\s*\)`) },
  { name: "console.log(", pattern: pythonRegex(String.raw`(?<![\w$.])console\.log\s*\(`) },
];

type LexFrame = { delimiter: string } | { braces: number };

function literalStep(text: string, offset: number, delimiter: string, frames: LexFrame[]): number {
  if (delimiter !== "*/" && text[offset] === "\\") return 2;
  if (text.startsWith(delimiter, offset)) {
    frames.pop();
    return delimiter.length;
  }
  if (delimiter === "`" && text.startsWith("${", offset)) {
    frames.push({ braces: 1 });
    return 2;
  }
  return 1;
}

function quoteAt(text: string, offset: number, python: boolean): string | undefined {
  const char = text[offset];
  if (char === "`" && !python) return char;
  if (char !== '"' && char !== "'") return undefined;
  const triple = char.repeat(3);
  return python && text.startsWith(triple, offset) ? triple : char;
}

function adjustBraces(
  frame: { braces: number } | undefined,
  char: string,
  frames: LexFrame[],
): string {
  if (!frame) return char;
  if (char === "{") frame.braces++;
  if (char === "}") {
    frame.braces--;
    if (frame.braces === 0) {
      frames.pop();
      return " ";
    }
  }
  return char;
}

function regexLength(text: string, offset: number, code: string): number {
  if (!regexPrefix.test(code)) return 0;
  return regexLiteral.exec(text.slice(offset))?.[0].length ?? 0;
}

function stripNonCode(
  text: string,
  python: boolean,
  frames: LexFrame[],
): { code: string; allowed: boolean } {
  let code = "";
  let offset = 0;
  while (offset < text.length) {
    const frame = frames.at(-1);
    if (frame && "delimiter" in frame) {
      const before = frames.length;
      offset += literalStep(text, offset, frame.delimiter, frames);
      if (frames.length !== before) code += frames.length > before ? " {" : " ";
      continue;
    }

    const char = text.charAt(offset);
    if (python ? char === "#" : text.startsWith("//", offset)) {
      return { code, allowed: suppression.test(text.slice(offset + (python ? 1 : 2))) };
    }
    if (!python && text.startsWith("/*", offset)) {
      frames.push({ delimiter: "*/" });
      code += " ";
      offset += 2;
      continue;
    }
    const quote = quoteAt(text, offset, python);
    if (quote !== undefined) {
      frames.push({ delimiter: quote });
      code += '"';
      offset += quote.length;
      continue;
    }
    if (!python && char === "/") {
      const length = regexLength(text, offset, code);
      if (length > 0) {
        code += '"';
        offset += length;
        continue;
      }
    }
    code += adjustBraces(frame, char, frames);
    offset++;
  }
  const last = frames.at(-1);
  if (last && "delimiter" in last && (last.delimiter === '"' || last.delimiter === "'")) {
    frames.pop();
  }
  return { code, allowed: false };
}

function debugFindings(file: string, lines: readonly ReviewLine[]): SieveFinding[] {
  const findings: SieveFinding[] = [];
  const frames: LexFrame[] = [];
  const python = file.endsWith(".py") || file.endsWith(".pyi");
  const cli = cliPath.test(file);
  for (const line of lines) {
    if (line.kind === "delete") continue;
    // An isolated delimiter can close a string that began before the hunk.
    if (line.kind === "context" && frames.length === 0 && contextDelimiter.test(line.text.trim())) {
      continue;
    }
    const { code, allowed } = stripNonCode(line.text, python, frames);
    if (line.kind !== "add" || allowed) continue;
    for (const { name, pattern } of debugPatterns) {
      if ((name !== "console.log(" || !cli) && pattern.test(code)) {
        findings.push({
          ...blocker("debug-leftover", `Remove debug code (${name}).`),
          file,
          line: line.line,
        });
      }
    }
  }
  return findings;
}

function conflictFindings(file: string, lines: readonly ReviewLine[]): SieveFinding[] {
  const findings: SieveFinding[] = [];
  let insideConflict = false;
  for (const line of lines) {
    if (line.kind === "delete") continue;
    const text = line.text.trimEnd();
    const start = markerStart.test(text);
    const end = markerEnd.test(text);
    if (line.kind === "add" && (start || end || (insideConflict && markerMiddle.test(text)))) {
      findings.push({
        ...blocker("conflict-marker", "Resolve the Git conflict marker."),
        file,
        line: line.line,
      });
    }
    if (start || end) insideConflict = start;
  }
  return findings;
}

export function runReviewSieve(input: SieveInput): SieveResult {
  const findings: SieveFinding[] = [];
  if (!input.base.trim() || !input.head.trim()) {
    findings.push(blocker("missing-scope", "Provide both base and head SHAs."));
  }
  if (input.files.length === 0) findings.push(blocker("empty-diff", "Provide a non-empty diff."));
  for (const file of input.files) {
    for (const hunk of file.hunks ?? []) {
      findings.push(...conflictFindings(file.path, hunk.lines));
      if (reviewPathKind(file.path) === "production") {
        findings.push(...debugFindings(file.path, hunk.lines));
      }
    }
  }
  for (const file of input.mergeTreeConflicts ?? []) {
    findings.push({ ...blocker("merge-tree-conflict", "Resolve the merge-tree conflict."), file });
  }
  const receiptError = input.receiptError?.trim() ?? "";
  if (input.receiptPresent === false || receiptError !== "") {
    findings.push(blocker("receipt", receiptError || "Provide the required review receipt."));
  }
  findings.push(...failureBlockers("ci-failure", "CI failure", input.ciFailures));
  findings.push(...failureBlockers("lint-failure", "Lint failure", input.lintFailures));
  findings.push(...failureBlockers("workflow-failure", "Workflow failure", input.workflowFailures));
  findings.push(...heuristicWarnings(input));
  for (const check of input.extraChecks ?? []) findings.push(...check(input));
  const blockers = findings.filter(({ severity }) => severity === "blocker");
  const warnings = findings.filter(({ severity }) => severity === "warning");
  return { pass: blockers.length === 0, blockers, warnings };
}
