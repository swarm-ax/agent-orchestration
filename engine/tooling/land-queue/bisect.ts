import { isSealCommit } from "../engine-marker.ts";
import { cascadeDescendants } from "./admission.ts";
import { DEFAULT_CONFIG, requireInt } from "./types.ts";
import type { BatchEntry, BisectOutcome, BisectStep, PullSnapshot } from "./types.ts";

export function planBisect(
  entries: readonly BatchEntry[],
  depth: number,
  maxDepth: number = DEFAULT_CONFIG.maxBisectDepth,
): BisectStep {
  requireInt("depth", depth, 0);
  requireInt("maxBisectDepth", maxDepth, 1);
  if (entries.length === 0) return { kind: "empty-batch" };
  if (entries.length === 1) return { kind: "eject-single", entries };
  const mid = Math.floor(entries.length / 2);
  const probe = entries[mid - 1];
  if (depth >= maxDepth || probe === undefined) return { kind: "depth-exceeded", entries };
  return {
    kind: "probe",
    prefix: entries.slice(0, mid),
    probeCommitSha: probe.commitSha,
    suffix: entries.slice(mid),
    nextDepth: depth + 1,
  };
}

export function withoutSeal(repo: string, commits: readonly string[], pulls: number): string[] {
  const sealed = commits.length === pulls + 1 && isSealCommit(repo, commits.at(-1) ?? "");
  return sealed ? commits.slice(0, -1) : [...commits];
}

export function canBisectInParallel(
  prefix: readonly BatchEntry[],
  suffix: readonly BatchEntry[],
  allPulls: readonly PullSnapshot[],
  defaultBranch: string = DEFAULT_CONFIG.defaultBranch,
): boolean {
  if (prefix.length === 0 || suffix.length === 0) return false;
  const roots = prefix.map((entry) => entry.number);
  const stacked = new Set(
    cascadeDescendants(roots, allPulls, defaultBranch).map((item) => item.number),
  );
  return !suffix.some((entry) => stacked.has(entry.number));
}

export function resolveBisectProbe(
  probe: Extract<BisectStep, { kind: "probe" }>,
  passed: boolean,
  allPulls: readonly PullSnapshot[],
  defaultBranch: string = DEFAULT_CONFIG.defaultBranch,
): BisectOutcome {
  const { prefix, suffix, nextDepth, probeCommitSha } = probe;
  if (passed)
    return {
      kind: "land-prefix-and-bisect-suffix",
      landCommitSha: probeCommitSha,
      landed: prefix,
      nextEntries: suffix,
      nextDepth,
    };
  const culprit = prefix.length === 1 ? prefix[0]?.number : undefined;
  const cascaded = cascadeDescendants([culprit ?? 0], allPulls, defaultBranch);
  const dropped = new Set(cascaded.map((item) => item.number));
  return {
    kind: "bisect-prefix-keep-suffix",
    nextEntries: prefix,
    keptInQueue: suffix.filter((entry) => !dropped.has(entry.number)),
    culprit,
    cascaded,
    nextDepth,
  };
}
