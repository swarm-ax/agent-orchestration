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

export function reviewPathKind(path: string): "production" | "tests" | "docs" {
  if (docPath.test(path)) return "docs";
  return testPath.test(path) ? "tests" : "production";
}

function blocker(rule: string, message: string): SieveFinding {
  return { rule, message, severity: "blocker" };
}

const jsToken = pythonRegex(String.raw`/(?:/.*|\*)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|` + "`");
const pythonToken = pythonRegex(String.raw`#.*|"""|'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'`);
const suppression = pythonRegex(String.raw`(?:^|\s)review-sieve: allow-debug(?:\s|$)`);
const debugPatterns = [
  { name: "debugger;", pattern: pythonRegex(String.raw`(?<![\w$.])debugger\s*;`) },
  { name: "breakpoint()", pattern: pythonRegex(String.raw`(?<![\w$.])breakpoint\(\s*\)`) },
  { name: "pdb.set_trace()", pattern: pythonRegex(String.raw`(?<![\w$.])pdb\.set_trace\(\s*\)`) },
  { name: "console.log(", pattern: pythonRegex(String.raw`(?<![\w$.])console\.log\s*\(`) },
];

function stripNonCode(
  text: string,
  python: boolean,
  state: { end: string },
): { code: string; allowed: boolean } {
  const tokens = python ? pythonToken : jsToken;
  let offset = 0;
  let code = "";
  for (;;) {
    if (state.end) {
      const end = text.indexOf(state.end, offset);
      if (end < 0) break;
      offset = end + state.end.length;
      state.end = "";
      code += " ";
    }
    const match = tokens.exec(text.slice(offset));
    if (!match) return { code: code + text.slice(offset), allowed: false };
    const token = match[0];
    const start = offset + match.index;
    code += text.slice(offset, start);
    offset = start + token.length;
    if (token.startsWith("//") || token.startsWith("#")) {
      return { code, allowed: suppression.test(token.slice(python ? 1 : 2)) };
    }
    if (token === "/*") {
      state.end = "*/";
      continue;
    }
    code += '"';
    if (token === "`" || token === '"""' || token === "'''") state.end = token;
  }
  return { code, allowed: false };
}

function debugFindings(file: string, lines: readonly ReviewLine[]): SieveFinding[] {
  const findings: SieveFinding[] = [];
  const state = { end: "" };
  const python = file.endsWith(".py") || file.endsWith(".pyi");
  const cli = cliPath.test(file);
  for (const line of lines) {
    if (line.kind === "delete") continue;
    const { code, allowed } = stripNonCode(line.text, python, state);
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
  for (const check of input.extraChecks ?? []) findings.push(...check(input));
  const blockers = findings.filter(({ severity }) => severity === "blocker");
  const warnings = findings.filter(({ severity }) => severity === "warning");
  return { pass: blockers.length === 0, blockers, warnings };
}
