export type PrChangedFile = {
  readonly path: string;
  readonly previousPath?: string;
};

export type PrFileEntry = string | PrChangedFile;

export type CachedPrEntry = {
  readonly repo: string;
  readonly number: number;
  readonly state: "open" | "closed" | "merged";
  readonly headRefOid?: string;
  readonly baseRefName?: string;
  readonly files: readonly PrFileEntry[];
  /** True when the forge file list hit pagination limits (coverage is partial). */
  readonly filesTruncated?: boolean;
  /** False when the source (e.g. GitHub GraphQL) cannot provide previous paths for renames. */
  readonly renamesKnown?: boolean;
};

export type PrOverlap = {
  readonly repo: string;
  readonly file: string;
  readonly pullRequests: readonly [number, number];
};

export type TruncatedPrRef = {
  readonly repo: string;
  readonly number: number;
};

export type PrOverlapReport = {
  readonly overlaps: readonly PrOverlap[];
  readonly incomplete: boolean;
  readonly truncatedPullRequests: readonly TruncatedPrRef[];
  readonly renamesUnknownPullRequests: readonly TruncatedPrRef[];
  readonly apiCalls: 0;
};

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizePath(raw: string): string | undefined {
  let normalized = raw.trim().replaceAll("\\", "/");
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  if (normalized === "" || normalized.includes("\0")) return undefined;
  return normalized;
}

function collectFiles(files: readonly PrFileEntry[]): Set<string> {
  const paths = new Set<string>();
  for (const entry of files) {
    if (typeof entry === "string") {
      const normalized = normalizePath(entry);
      if (normalized !== undefined) paths.add(normalized);
      continue;
    }
    const current = normalizePath(entry.path);
    if (current !== undefined) paths.add(current);
    if (entry.previousPath !== undefined) {
      const previous = normalizePath(entry.previousPath);
      if (previous !== undefined) paths.add(previous);
    }
  }
  return paths;
}

function addRef(seen: Set<string>, out: TruncatedPrRef[], repo: string, number: number): void {
  const key = JSON.stringify([repo, number]);
  if (seen.has(key)) return;
  seen.add(key);
  out.push({ repo, number });
}

function buildOverlapPairs(byRepoFile: Map<string, Map<string, Set<number>>>): PrOverlap[] {
  const overlaps: PrOverlap[] = [];
  for (const repo of [...byRepoFile.keys()].sort(compareText)) {
    const fileMap = byRepoFile.get(repo);
    if (fileMap === undefined) continue;
    for (const file of [...fileMap.keys()].sort(compareText)) {
      const prs = Array.from(fileMap.get(file) ?? new Set<number>()).sort((a, b) => a - b);
      for (let i = 0; i < prs.length; i++) {
        const first = prs[i];
        if (first === undefined) continue;
        for (let j = i + 1; j < prs.length; j++) {
          const second = prs[j];
          if (second !== undefined) overlaps.push({ repo, file, pullRequests: [first, second] });
        }
      }
    }
  }
  return overlaps;
}

/**
 * Detect overlapping modified files across open pull requests strictly from
 * cached observer metadata with zero API calls.
 *
 * Note: GitHub GraphQL `PullRequestChangedFile` exposes only `path` (not
 * `previousPath` from REST). Callers may still supply `{ path, previousPath }`
 * objects when available, and any open PR with `filesTruncated: true` or
 * `renamesKnown: false` sets `incomplete: true` so partial coverage is never
 * mistaken for zero conflicts.
 */
export function detectPrOverlaps(entries: readonly CachedPrEntry[]): PrOverlapReport {
  const byRepoFile = new Map<string, Map<string, Set<number>>>();
  const truncated: TruncatedPrRef[] = [];
  const seenTruncated = new Set<string>();
  const renamesUnknown: TruncatedPrRef[] = [];
  const seenRenamesUnknown = new Set<string>();

  for (const entry of entries) {
    if (entry.state !== "open") continue;
    const repo = entry.repo.trim();
    if (repo === "" || !Number.isSafeInteger(entry.number) || entry.number < 1) continue;
    if (entry.filesTruncated === true) addRef(seenTruncated, truncated, repo, entry.number);
    if (entry.renamesKnown === false)
      addRef(seenRenamesUnknown, renamesUnknown, repo, entry.number);
    const files = collectFiles(entry.files);
    if (files.size === 0) continue;

    let fileMap = byRepoFile.get(repo);
    if (fileMap === undefined) {
      fileMap = new Map();
      byRepoFile.set(repo, fileMap);
    }
    for (const file of files) {
      let prs = fileMap.get(file);
      if (prs === undefined) {
        prs = new Set();
        fileMap.set(file, prs);
      }
      prs.add(entry.number);
    }
  }

  const sortRefs = (a: TruncatedPrRef, b: TruncatedPrRef) =>
    compareText(a.repo, b.repo) || a.number - b.number;
  truncated.sort(sortRefs);
  renamesUnknown.sort(sortRefs);
  return {
    overlaps: buildOverlapPairs(byRepoFile),
    incomplete: truncated.length > 0 || renamesUnknown.length > 0,
    truncatedPullRequests: truncated,
    renamesUnknownPullRequests: renamesUnknown,
    apiCalls: 0,
  };
}
