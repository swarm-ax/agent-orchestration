import { Buffer } from "node:buffer";
import { posix } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import { reviewPathKind, type ReviewDiff, type ReviewFile } from "./sieve.ts";

export interface PackInput extends ReviewDiff {
  /** Repository-relative globs with *, ?, and whole-segment **. Dots are ordinary characters. */
  highRiskGlobs?: readonly string[];
  rangeDiffLines?: readonly string[];
  /** Map the old, displayed range-diff SHA to a finding label. */
  rangeDiffLabels?: Readonly<Record<string, string>>;
  /** UTF-8 budget, with a floor for full high-risk names and the omission notice. */
  maxBytes?: number;
  /** Files whose blob a lineage donor certified; the pack collapses those that are not high-risk. */
  certified?: readonly { path: string; donorPrRef: string; verifiedHeadSha: string }[];
}

export interface PackedFile extends ReviewFile {
  highRisk: boolean;
}

export interface CollapsedFile extends Omit<ReviewFile, "hunks"> {
  highRisk: false;
  reason: "unchanged-rename" | "lockfile" | "certified";
  /** The donor PR and the head it certified this blob at, when `reason` is "certified". */
  certifiedBy?: { prRef: string; headSha: string };
}

export interface PackSections {
  production: PackedFile[];
  tests: PackedFile[];
  docs: PackedFile[];
  collapsed: CollapsedFile[];
}

export interface PackSummary {
  base: string;
  head: string;
  files: number;
  production: number;
  tests: number;
  docs: number;
  collapsed: number;
  highRisk: number;
}

export interface PackSymbol {
  file: string;
  line: number;
  declaration: string;
}

export interface PackCoverage {
  marker: "[NEW]" | "[UNCHANGED]" | `[FIX FOR ${string}]`;
  revision: string;
  hunks: string[];
}

export interface ReviewPack {
  summary: PackSummary;
  sections: PackSections;
  skeleton: PackSymbol[];
  coverage: PackCoverage[];
  verdictTemplate: string;
  markdown: string;
}

const maxSymbols = 80;
const defaultMaxBytes = 24_000;
const lockfiles = new Set([
  "pnpm-lock.yaml",
  "package-lock.json",
  "Cargo.lock",
  "uv.lock",
  "yarn.lock",
]);
const jsExtension = pythonRegex(String.raw`\.(?:[cm]?[jt]s|[jt]sx)$`, "i");
const pyExtension = pythonRegex(String.raw`\.pyi?$`, "i");
const jsDeclaration = pythonRegex(
  String.raw`^(?:export\b|(?:(?:async|abstract|declare)\s+)*(?:function\b|class\s|interface\s|type\s+\w+))`,
);
const pyDeclaration = pythonRegex(String.raw`^(?:(?:async\s+)?def|class)\s+\w`);
const revisionLine = pythonRegex(
  String.raw`^\s*(?:\d+|-):\s+([a-f0-9]+|-+)\s+([=!<>])\s+(\d+|-):\s+([a-f0-9]+|-+)(?:\s|$)`,
);
const verdictTemplate = [
  "VERDICT: clean|findings",
  "FINDINGS: CLASS=COUNT ...",
  "ITEMS: F1:<class>:<real|ci|contrived> ...",
].join("\n");

function matchWithStar(
  value: readonly string[],
  pattern: readonly string[],
  star: string,
  matches: (value: string, pattern: string) => boolean,
): boolean {
  let part = 0;
  let token = 0;
  let starToken = -1;
  let starEnd = 0;
  while (part < value.length) {
    const candidate = value[part];
    const expected = pattern[token];
    if (expected === star) {
      starToken = token++;
      starEnd = part;
    } else if (candidate !== undefined && expected !== undefined && matches(candidate, expected)) {
      part++;
      token++;
    } else if (starToken >= 0) {
      token = starToken + 1;
      part = ++starEnd;
    } else {
      return false;
    }
  }
  return pattern.slice(token).every((expected) => expected === star);
}

function matchSegment(value: string, pattern: string): boolean {
  if (!pattern.includes("*") && !pattern.includes("?")) return value === pattern;
  return matchWithStar(
    Array.from(value),
    Array.from(pattern),
    "*",
    (char, expected) => expected === "?" || char === expected,
  );
}

function isHighRisk(path: string, globs: readonly string[]): boolean {
  const parts = path.split("/");
  return (
    path.startsWith(".github/workflows/") ||
    path === "tools/pinned-rules.json" ||
    parts.includes("auth") ||
    parts.includes("security") ||
    globs.some((glob) => matchWithStar(parts, glob.split("/"), "**", matchSegment))
  );
}

function collapse(
  { path, similarity, previousPath }: ReviewFile,
  reason: CollapsedFile["reason"],
  certifiedBy?: CollapsedFile["certifiedBy"],
): CollapsedFile {
  return {
    path,
    ...(similarity === undefined ? {} : { similarity }),
    ...(previousPath === undefined ? {} : { previousPath }),
    highRisk: false,
    reason,
    ...(certifiedBy === undefined ? {} : { certifiedBy }),
  };
}

function partition({ files, highRiskGlobs: globs = [], certified = [] }: PackInput): PackSections {
  const sections: PackSections = { production: [], tests: [], docs: [], collapsed: [] };
  const donors = new Map(certified.map((blob) => [blob.path, blob]));
  for (const file of files) {
    const highRisk =
      isHighRisk(file.path, globs) ||
      (file.previousPath !== undefined && isHighRisk(file.previousPath, globs));
    const { path, hunks, similarity, previousPath } = file;
    const packed = {
      path,
      ...(hunks === undefined ? {} : { hunks }),
      ...(similarity === undefined ? {} : { similarity }),
      ...(previousPath === undefined ? {} : { previousPath }),
      highRisk,
    };
    // A certified high-risk file stays expanded: certification never hides one.
    const donor = highRisk ? undefined : donors.get(file.path);
    if (!highRisk && file.previousPath !== undefined && file.similarity === 100) {
      sections.collapsed.push(collapse(file, "unchanged-rename"));
    } else if (!highRisk && lockfiles.has(posix.basename(file.path))) {
      sections.collapsed.push(collapse(file, "lockfile"));
    } else if (donor !== undefined) {
      const certifiedBy = { prRef: donor.donorPrRef, headSha: donor.verifiedHeadSha };
      sections.collapsed.push(collapse(file, "certified", certifiedBy));
    } else {
      sections[reviewPathKind(file.path)].push(packed);
    }
  }
  return sections;
}

function extractSymbols(files: readonly PackedFile[]): PackSymbol[] {
  const result: PackSymbol[] = [];
  for (const file of files) {
    const pattern = jsExtension.test(file.path)
      ? jsDeclaration
      : pyExtension.test(file.path)
        ? pyDeclaration
        : undefined;
    if (!pattern) continue;
    for (const hunk of file.hunks ?? []) {
      for (const line of hunk.lines) {
        if (line.kind === "delete") continue;
        const text = line.text.trim();
        if (pattern.test(text)) {
          const declaration = text.length > 180 ? text.slice(0, 179).toWellFormed() + "…" : text;
          result.push({ file: file.path, line: line.line, declaration });
          if (result.length === maxSymbols) return result;
        }
      }
    }
  }
  return result;
}

function coverageMarker(
  operator: string,
  oldSha: string,
  labels: PackInput["rangeDiffLabels"],
): PackCoverage["marker"] {
  if (operator === ">") return "[NEW]";
  if (operator === "=") return "[UNCHANGED]";
  const label = labels?.[oldSha]?.trim() ?? "";
  return `[FIX FOR ${label || oldSha}]`;
}

function parseCoverage(
  lines: readonly string[],
  labels: PackInput["rangeDiffLabels"],
): PackCoverage[] {
  const coverage: PackCoverage[] = [];
  let current: PackCoverage | undefined;
  for (const line of lines) {
    const match = revisionLine.exec(line);
    if (match) {
      const [, oldSha = "", operator = "", , revision = ""] = match;
      current =
        operator === "<"
          ? undefined
          : { marker: coverageMarker(operator, oldSha, labels), revision, hunks: [] };
      if (current) coverage.push(current);
    } else if (current && line.startsWith("    @@")) {
      current.hunks.push(line.trimStart());
    }
  }
  return coverage;
}

function oneLine(text: string): string {
  return text.replaceAll("\r", "\\r").replaceAll("\n", "\\n");
}

function collapsedWhy({ reason, certifiedBy }: CollapsedFile): string {
  if (certifiedBy === undefined) return reason;
  return `certified in PR ${oneLine(certifiedBy.prRef)} at ${oneLine(certifiedBy.headSha)}`;
}

function fileName(file: PackedFile | CollapsedFile): string {
  if (file.previousPath === undefined) return JSON.stringify(file.path);
  return `${JSON.stringify(file.previousPath)} → ${JSON.stringify(file.path)}`;
}

const prefix = { add: "+", delete: "-", context: " " };

function diffRows(file: PackedFile): string[] {
  return [
    `    ${fileName(file)}\n`,
    ...(file.hunks ?? []).flatMap((hunk) => [
      `    ${oneLine(hunk.header)}\n`,
      ...hunk.lines.map((line) => `    ${prefix[line.kind]}${oneLine(line.text)}\n`),
    ]),
  ];
}

function sectionRows(heading: string, rows: readonly string[]): string[] {
  return rows.length ? [`\n## ${heading}\n\n`, ...rows] : [];
}

function omission(count: number): string {
  return `\n… Omitted ${count} review pack rows.\n`;
}

function renderWithinBudget(required: string, rows: readonly string[], budget: number): string {
  const requiredBytes = Buffer.byteLength(required);
  const sizes = rows.map((row) => Buffer.byteLength(row));
  if (requiredBytes + sizes.reduce((sum, size) => sum + size, 0) <= budget) {
    return required + rows.join("");
  }

  let used = requiredBytes;
  let kept = 0;
  for (const size of sizes) {
    const footer = Buffer.byteLength(omission(rows.length - kept - 1));
    if (used + size + footer > budget) break;
    used += size;
    kept++;
  }
  return required + rows.slice(0, kept).join("") + omission(rows.length - kept);
}

function renderMarkdown(
  pack: Omit<ReviewPack, "markdown">,
  highRisk: readonly PackedFile[],
  budget: number,
): string {
  const { summary, sections, skeleton, coverage } = pack;
  const required = highRisk.length
    ? "# Review pack\n\n## High-risk paths\n\n" +
      highRisk.map((file) => `    ${fileName(file)}\n`).join("")
    : "";
  const rows = [
    required ? "\n" : "# Review pack\n\n",
    `    ${oneLine(summary.base)} → ${oneLine(summary.head)}\n`,
    `\n${summary.files} files · ${summary.production} production · ${summary.tests} tests · ${summary.docs} docs · ${summary.collapsed} collapsed\n`,
    ...sectionRows("Verdict template", [
      "Choose one verdict. Provide count by class for findings. The ITEMS line is optional.\n\n",
      ...pack.verdictTemplate.split("\n").map((line) => `    ${line}\n`),
    ]),
    ...sectionRows("High-risk diffs", highRisk.flatMap(diffRows)),
    ...sectionRows(
      "Range-diff coverage",
      coverage.flatMap(({ marker, revision, hunks }) => [
        `    ${oneLine(marker)} ${revision}\n`,
        ...hunks.map((hunk) => `    ${oneLine(marker)} ${oneLine(hunk)}\n`),
      ]),
    ),
    ...sectionRows(
      "Declaration skeleton",
      skeleton.map(
        ({ file, line, declaration }) =>
          `    ${JSON.stringify(file)}:${line} ${oneLine(declaration)}\n`,
      ),
    ),
    ...sectionRows(
      "Production",
      sections.production.filter((file) => !file.highRisk).flatMap(diffRows),
    ),
    ...sectionRows("Tests", sections.tests.filter((file) => !file.highRisk).flatMap(diffRows)),
    ...sectionRows("Docs", sections.docs.filter((file) => !file.highRisk).flatMap(diffRows)),
    ...sectionRows(
      "Collapsed",
      sections.collapsed.map((file) => `    ${fileName(file)} (${collapsedWhy(file)})\n`),
    ),
  ];
  return renderWithinBudget(required, rows, budget);
}

export function buildReviewPack(input: PackInput): ReviewPack {
  const sections = partition(input);
  const expanded = [...sections.production, ...sections.tests, ...sections.docs];
  const highRisk = expanded.filter((file) => file.highRisk);
  const pack = {
    summary: {
      base: input.base,
      head: input.head,
      files: input.files.length,
      production: sections.production.length,
      tests: sections.tests.length,
      docs: sections.docs.length,
      collapsed: sections.collapsed.length,
      highRisk: highRisk.length,
    },
    sections,
    skeleton: extractSymbols(expanded),
    coverage: parseCoverage(input.rangeDiffLines ?? [], input.rangeDiffLabels),
    verdictTemplate,
  };
  const budget = input.maxBytes ?? defaultMaxBytes;
  if (!Number.isSafeInteger(budget) || budget < 0) {
    throw new RangeError("maxBytes must be a non-negative safe integer.");
  }
  return { ...pack, markdown: renderMarkdown(pack, highRisk, budget) };
}
