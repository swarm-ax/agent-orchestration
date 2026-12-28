import { DEFAULT_CONFIG } from "./types.ts";
import type { AdmissionResult, Descendant, PullSnapshot, QueueConfig, Verdict } from "./types.ts";

export function parseLandHead(body: string): string | undefined {
  const heads = new Set<string | undefined>();
  for (const [marker] of body.matchAll(/<!--\s*ao-land-head\b[\s\S]*?(?:-->|$)/gu))
    heads.add(/^<!-- ao-land-head: ([0-9a-f]{40}) -->$/u.exec(marker)?.[1]);
  return heads.size === 1 ? [...heads][0] : undefined;
}

function hasLabel(pull: PullSnapshot, label: string): boolean {
  return pull.labels.some((name) => name.toLowerCase() === label.toLowerCase());
}

function rejection(pull: PullSnapshot, config: QueueConfig): string | undefined {
  if (pull.state !== "OPEN") return "not-open";
  if (pull.isDraft) return "draft";
  if (pull.isFork) return "fork";
  if (!hasLabel(pull, config.landLabel) && !hasLabel(pull, config.urgentLabel))
    return "missing-land-label";
  if (config.holdLabels.some((label) => hasLabel(pull, label))) return "hold-label";
  if (pull.unresolvedThreadCount !== 0) return "unresolved-threads";
  const head = parseLandHead(pull.body);
  if (head === undefined) return "invalid-land-head";
  if (head !== pull.headSha) return "land-head-mismatch";
  if (!Number.isInteger(pull.requeueCount) || pull.requeueCount < 0) return "invalid-requeue-count";
  if (pull.requeueCount >= config.maxRequeues) return "max-requeues";
  return undefined;
}

function parentsOf(
  child: PullSnapshot,
  pulls: readonly PullSnapshot[],
  defaultBranch: string,
): PullSnapshot[] {
  return pulls.filter(
    ({ state, isFork, headRef }) =>
      child.baseRef !== defaultBranch && state === "OPEN" && !isFork && headRef === child.baseRef,
  );
}

export function admit(
  pulls: readonly PullSnapshot[],
  config: QueueConfig = DEFAULT_CONFIG,
): AdmissionResult {
  const result: AdmissionResult = { admitted: [], waiting: [], ejected: [] };
  const stacked: { pull: PullSnapshot; parent: number }[] = [];
  const accept = (pull: PullSnapshot, parent: number | undefined) => {
    result.admitted.push({ pull, parent, urgent: hasLabel(pull, config.urgentLabel) });
  };
  for (const pull of pulls) {
    const parents = parentsOf(pull, pulls, config.defaultBranch);
    const [parent] = parents;
    const isParent = ({ number }: Descendant) => parents.some((other) => other.number === number);
    let reason = rejection(pull, config);
    if (reason === undefined && pull.baseRef !== config.defaultBranch) {
      if (parent === undefined) reason = "unknown-base-branch";
      else if (cascadeDescendants([pull.number], pulls, config.defaultBranch).some(isParent))
        reason = "base-branch-cycle";
      else if (parents.length > 1) reason = "ambiguous-base-branch";
    }
    if (reason !== undefined) result.ejected.push({ number: pull.number, reason });
    else if (parent === undefined) accept(pull, undefined);
    else stacked.push({ pull, parent: parent.number });
  }
  const unready = result.ejected.map((item) => item.number);
  const blocked = new Set(
    cascadeDescendants(unready, pulls, config.defaultBranch).map((item) => item.number),
  );
  for (const { pull, parent } of stacked) {
    if (!blocked.has(pull.number)) accept(pull, parent);
    else result.waiting.push({ number: pull.number, reason: `waiting-for-base:#${parent}` });
  }
  const cyclic = result.ejected.filter((item) => item.reason === "base-branch-cycle");
  ejectDescendants(result, cyclic, pulls, config.defaultBranch);
  return result;
}

export function ejectDescendants(
  result: AdmissionResult,
  failed: readonly Verdict[],
  pulls: readonly PullSnapshot[],
  defaultBranch: string,
): void {
  const roots = failed.map((item) => item.number);
  const found = cascadeDescendants(roots, pulls, defaultBranch);
  const causes = new Map(found.map((item) => [item.number, item.ancestor]));
  const keep = (number: number) => {
    const ancestor = causes.get(number);
    if (ancestor !== undefined)
      result.ejected.push({ number, reason: `ancestor-ejected:#${ancestor}` });
    return ancestor === undefined;
  };
  result.admitted = result.admitted.filter((item) => keep(item.pull.number));
  result.waiting = result.waiting.filter((item) => keep(item.number));
}

export function cascadeDescendants(
  failed: readonly number[],
  pulls: readonly PullSnapshot[],
  defaultBranch: string = DEFAULT_CONFIG.defaultBranch,
): Descendant[] {
  const sorted = pulls.toSorted((a, b) => a.number - b.number);
  const seen = new Set(failed);
  const queue = failed.toSorted((a, b) => a - b).map((number) => ({ number, ancestor: number }));
  for (const { number, ancestor } of queue) {
    for (const child of sorted) {
      const parents = parentsOf(child, sorted, defaultBranch);
      if (child.state !== "OPEN" || seen.has(child.number)) continue;
      if (!parents.some((parent) => parent.number === number)) continue;
      seen.add(child.number);
      queue.push({ number: child.number, ancestor });
    }
  }
  return queue.slice(failed.length);
}
