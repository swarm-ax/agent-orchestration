import { createHash } from "node:crypto";

import { pythonRegex } from "../parity/regex.ts";
import { assertNonEmptyText, assertNonNegativeInt, readText } from "./store.ts";

const STANDARD_GENERATED_RE = pythonRegex(
  "(?:^|/)(?:go\\.sum|[^/]*-lock\\.[^/]+|[^/]+\\.lock(?:file)?|[^/]+\\.pb\\.[^/]+|[^/]+\\.generated\\.[^/]+|[^/]+\\.min\\.[^/]+|[^/]+\\.snap)$",
  "i",
);

const MONOREPO_ROOTS = new Set(["packages", "apps"]);

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
// Git's verify_path refuses a ".git" segment in any ASCII letter case.
const GIT_SEGMENT_RE = pythonRegex(String.raw`^\.[Gg][Ii][Tt]\Z`);

export function assertNonNegativeIntOrDefault(
  value: number | undefined,
  fallback: number,
  name: string,
): number {
  if (value === undefined) return fallback;
  return assertNonNegativeInt(value, name);
}

export function assertUnitRatio(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new RangeError(`${name} must be a finite number in [0, 1]`);
  }
  return value;
}

export type SplitGroup = {
  readonly prefix: string;
  readonly files: readonly string[];
};

export function isStandardGeneratedFile(path: string): boolean {
  return STANDARD_GENERATED_RE.test(path);
}

export function normalizeStringSet(values: readonly string[]): Set<string> {
  const result = new Set<string>();
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) result.add(value);
  }
  return result;
}

export function normalizeStringList(values: readonly string[], name: string): string[] {
  const input: unknown = values;
  if (!Array.isArray(input)) throw new TypeError(`${name} must be an array of strings`);
  const seen = new Set<string>();
  const sorted: string[] = [];
  for (const value of values) {
    assertNonEmptyText(value, `${name}[]`);
    if (!seen.has(value)) {
      seen.add(value);
      sorted.push(value);
    }
  }
  sorted.sort();
  return sorted;
}

export function parseStringArrayJson(raw: unknown, name: string): string[] {
  const text = readText(raw, name);
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new TypeError(`${name} must be a JSON array`);
  return parsed.map((item) => readText(item, `${name}[]`));
}

export function findSharedIssues(left: readonly string[], right: readonly string[]): string[] {
  const rightSet = normalizeStringSet(right);
  const shared: string[] = [];
  for (const issue of normalizeStringSet(left)) {
    if (rightSet.has(issue)) shared.push(issue);
  }
  shared.sort();
  return shared;
}

export function effectiveTrackedFiles(
  prodFiles: readonly string[],
  allFiles?: readonly string[],
): string[] {
  const prod = normalizeStringList(prodFiles, "prodFiles");
  if (prod.length > 0) return prod;
  return normalizeStringList(allFiles ?? [], "allFiles").filter(
    (path) => !isStandardGeneratedFile(path),
  );
}

export function computeDepsFingerprint(
  filePath: string,
  siblingBlobs: Readonly<Record<string, string>>,
  baseTreeOid?: string,
): string {
  const entries = Object.entries(siblingBlobs).sort(
    ([a, shaA], [b, shaB]) => compareText(a, b) || compareText(shaA, shaB),
  );
  const payload: unknown[] = [filePath, entries];
  if (baseTreeOid !== undefined) payload.push(baseTreeOid);
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

// The lexical part of Git's checkout rule: no NUL, and no empty, ".", ".." or ".git" segment (in
// any ASCII letter case), so neither absolute nor traversing. Only that: names Git also refuses by
// default through core.protectNTFS (".git ", ".git.", "git~1") or, on macOS, core.protectHFS
// (".g\u200cit") still get a group, which only affects split suggestions. Colons, backslashes,
// quotes and controls are valid names on Linux and macOS.
function isCheckoutPath(filePath: string): boolean {
  const refused = (part: string) => ["", ".", ".."].includes(part) || GIT_SEGMENT_RE.test(part);
  return !filePath.includes("\0") && !filePath.split("/").some(refused);
}

function groupPrefix(filePath: string): string {
  const parts = filePath.split("/").filter((part) => part.length > 0);
  if (parts.length <= 1) return ".";
  const first = parts[0] ?? ".";
  if (MONOREPO_ROOTS.has(first) && parts.length >= 3) {
    return `${first}/${parts[1]}`;
  }
  return first;
}

/** Groups paths Git can check out by top-level directory or monorepo package prefix; skips a
 * path with a NUL or an empty, `.`, `..` or `.git` (any case) segment. */
export function suggestSplitGroups(files: readonly string[]): SplitGroup[] {
  const buckets = new Map<string, string[]>();
  for (const file of files) {
    if (!isCheckoutPath(file)) continue;
    const prefix = groupPrefix(file);
    let bucket = buckets.get(prefix);
    if (bucket === undefined) {
      bucket = [];
      buckets.set(prefix, bucket);
    }
    bucket.push(file);
  }
  return [...buckets.entries()]
    .sort(([a], [b]) => compareText(a, b))
    .map(([prefix, groupFiles]) => ({
      prefix,
      files: [...new Set(groupFiles)].sort(compareText),
    }));
}
