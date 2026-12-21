import { createHash } from "node:crypto";

import { pythonRegex } from "../parity/regex.ts";
import { assertNonEmptyText, readText } from "./store.ts";

const STANDARD_GENERATED_RE = pythonRegex(
  "(?:^|/)(?:go\\.sum|[^/]*-lock\\.[^/]+|[^/]+\\.lock|[^/]+\\.pb\\.[^/]+|[^/]+\\.generated\\.[^/]+|[^/]+\\.min\\.[^/]+|[^/]+\\.snap)$",
  "i",
);

const MONOREPO_ROOTS = new Set(["packages", "apps"]);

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

export function computeDepsFingerprint(
  filePath: string,
  siblingBlobs: Readonly<Record<string, string>>,
): string {
  const entries = Object.entries(siblingBlobs).sort(([a], [b]) => a.localeCompare(b));
  return createHash("sha256")
    .update(JSON.stringify([filePath, entries]))
    .digest("hex");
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

export function suggestSplitGroups(files: readonly string[]): SplitGroup[] {
  const buckets = new Map<string, string[]>();
  for (const file of files) {
    const prefix = groupPrefix(file);
    let bucket = buckets.get(prefix);
    if (bucket === undefined) {
      bucket = [];
      buckets.set(prefix, bucket);
    }
    bucket.push(file);
  }
  return [...buckets.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([prefix, groupFiles]) => ({
      prefix,
      files: [...new Set(groupFiles)].sort(),
    }));
}
