import { validSignature } from "../../backlog/distinct.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { shown } from "../../supervision/text.ts";

export type VersionTuple = readonly [number, number, number];
export type VersionCell = { count: number; total: number; rate: number | null };
export type TrendKind = "insufficient" | "improved" | "regressed" | "unchanged";

export type Cluster = {
  signature: string;
  count: number;
  repos: string[];
  trend: TrendKind;
  compare: readonly [VersionTuple, VersionTuple] | null;
  by_version: Record<string, VersionCell>;
};

export type ClusterRow = Readonly<Record<string, unknown>>;

const VERSION_RE = pythonRegex(String.raw`^(\d+)\.(\d+)\.(\d+)\Z`);
const NON_PRINTABLE_RE = pythonRegex(String.raw`[\x00-\x1f\x7f-\x9f\u2028\u2029]`);

function parseVersion(row: ClusterRow): VersionTuple | null {
  const raw = row.skill_version;
  if (typeof raw !== "string") return null;
  const match = VERSION_RE.exec(raw);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function parseRepo(row: ClusterRow): string | null {
  const repo = row.repo;
  if (typeof repo !== "string" || repo === "" || repo === "unknown") return null;
  return NON_PRINTABLE_RE.test(repo) ? null : repo;
}

function compareVersions(a: VersionTuple, b: VersionTuple): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

function roundHalfEven3(numerator: number, denominator: number): number {
  const scaled = (numerator * 1000) / denominator;
  const floor = Math.floor(scaled);
  const diff = scaled - floor;
  if (diff > 0.5) return (floor + 1) / 1000;
  if (diff < 0.5) return floor / 1000;
  return (floor % 2 === 0 ? floor : floor + 1) / 1000;
}

function computeTrend(
  byVersion: readonly (readonly [VersionTuple, VersionCell])[],
  minSamples: number,
): readonly [TrendKind, readonly [VersionTuple, VersionTuple] | null] {
  const latest = byVersion.at(-1);
  if (latest === undefined || latest[1].total < minSamples) return ["insufficient", null];
  const older = byVersion.slice(0, -1).filter(([, cell]) => cell.total >= minSamples);
  const previous = older.at(-1);
  if (previous === undefined) return ["insufficient", null];
  const [before, past] = previous;
  const [after, now] = latest;
  const left = now.count * past.total;
  const right = past.count * now.total;
  const kind: TrendKind = left > right ? "regressed" : left < right ? "improved" : "unchanged";
  return [kind, [before, after]];
}

function rowIdentity(row: ClusterRow, event: string): string {
  const key = row.idempotency_key;
  if (typeof key === "string" && key !== "") return JSON.stringify([event, key]);
  return JSON.stringify([
    event,
    row.signature ?? null,
    row.repo ?? null,
    row.ref ?? null,
    row.run_id ?? null,
    row.ts ?? null,
  ]);
}

function codepointCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

type HitEntry = readonly [VersionTuple | null, string | null];
type VersionCounter = Map<string, { version: VersionTuple; count: number }>;

function bumpVersion(counter: VersionCounter, version: VersionTuple | null): void {
  if (version === null) return;
  const key = version.join(".");
  counter.set(key, { version, count: (counter.get(key)?.count ?? 0) + 1 });
}

function collectHits(
  entries: readonly ClusterRow[],
  repoFilter: string | null,
): { hits: Map<string, HitEntry[]>; totals: VersionCounter } {
  const seen = new Set<string>();
  const hits = new Map<string, HitEntry[]>();
  const totals: VersionCounter = new Map();
  for (const row of entries) {
    const event = row.event;
    if (event !== "friction" && event !== "select") continue;
    if (repoFilter !== null && row.repo !== repoFilter) continue;
    const signature = row.signature;
    if (event === "friction" && !validSignature(signature)) continue;
    const identity = rowIdentity(row, event);
    if (seen.has(identity)) continue;
    seen.add(identity);
    const version = parseVersion(row);
    if (event === "select") {
      bumpVersion(totals, version);
    } else if (typeof signature === "string") {
      const list = hits.get(signature) ?? [];
      list.push([version, parseRepo(row)]);
      hits.set(signature, list);
    }
  }
  return { hits, totals };
}

function buildCluster(
  signature: string,
  found: readonly HitEntry[],
  totals: VersionCounter,
  minSamples: number,
): Cluster {
  const counts: VersionCounter = new Map();
  const repos = new Set<string>();
  for (const [version, repo] of found) {
    bumpVersion(counts, version);
    if (repo !== null) repos.add(repo);
  }
  const versionKeys = new Map<string, VersionTuple>();
  for (const [key, entry] of counts) versionKeys.set(key, entry.version);
  for (const [key, entry] of totals) versionKeys.set(key, entry.version);
  const sorted = [...versionKeys.entries()].sort((a, b) => compareVersions(a[1], b[1]));
  const byVersion: (readonly [VersionTuple, VersionCell])[] = sorted.map(([key, version]) => {
    const count = counts.get(key)?.count ?? 0;
    const total = totals.get(key)?.count ?? 0;
    return [version, { count, total, rate: total > 0 ? roundHalfEven3(count, total) : null }];
  });
  const [trend, compare] = computeTrend(byVersion, minSamples);
  const byVersionMap: Record<string, VersionCell> = {};
  for (const [version, cell] of byVersion) byVersionMap[version.join(".")] = cell;
  return {
    signature,
    count: found.length,
    repos: [...repos].sort(codepointCompare),
    trend,
    compare,
    by_version: byVersionMap,
  };
}

/**
 * Port of `orch_retro_clusters.cluster_signatures`.
 * Read-only: never mutates `entries`.
 */
export function clusterSignatures(
  entries: readonly ClusterRow[],
  options: { repo?: string | null; minSamples?: number } = {},
): Cluster[] {
  const { hits, totals } = collectHits(entries, options.repo ?? null);
  const minSamples = options.minSamples ?? 3;
  const clusters = [...hits.entries()].map(([signature, found]) =>
    buildCluster(signature, found, totals, minSamples),
  );
  return clusters.sort(
    (a, b) =>
      b.count - a.count ||
      b.repos.length - a.repos.length ||
      codepointCompare(a.signature, b.signature),
  );
}

/**
 * Port of `orch_retro_clusters.format_advisories`.
 */
export function formatAdvisories(
  clusters: readonly Cluster[],
  options: { limit?: number; minCount?: number } = {},
): string[] {
  const limit = options.limit ?? 3;
  const minCount = options.minCount ?? 2;
  const qualifying = clusters.filter((item) => item.count >= minCount);
  const lines: string[] = [];
  for (const item of qualifying.slice(0, limit)) {
    let trend: string = item.trend;
    if (item.compare !== null) {
      trend += " " + item.compare.map((v) => shown(v.join("."), 20)).join(" -> ");
    }
    lines.push(
      `advisory: signature ${shown(item.signature, 120)}: ${item.count} deduplicated hit(s) ` +
        `across ${item.repos.length} repo(s); ${trend}`,
    );
  }
  if (qualifying.length > limit) {
    lines.push(`advisory: ${qualifying.length - limit} more recurring signature(s) not shown`);
  }
  return lines;
}
