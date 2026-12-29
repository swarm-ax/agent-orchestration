import type { GitHub } from "./github.ts";
import { reviewGateProblem } from "./review-gate.ts";
import { DEFAULT_CONFIG, requireInt } from "./types.ts";
import type {
  AdmissionResult,
  AdmittedPull,
  Descendant,
  PullSnapshot,
  QueueConfig,
} from "./types.ts";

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

type Link = Pick<PullSnapshot, "state" | "isFork" | "headRef" | "baseRef">;
function parentsOf<P extends Link>(child: Link, pulls: readonly P[], defaultBranch: string): P[] {
  return pulls.filter(
    ({ state, isFork, headRef }) =>
      child.baseRef !== defaultBranch && state === "OPEN" && !isFork && headRef === child.baseRef,
  );
}

export function withAncestors<P extends Link>(
  pulls: readonly P[],
  open: readonly P[],
  defaultBranch: string = DEFAULT_CONFIG.defaultBranch,
): P[] {
  const found = new Set(pulls);
  for (const pull of found)
    for (const parent of parentsOf(pull, open, defaultBranch)) found.add(parent);
  return [...found];
}

export function admit(
  pulls: readonly PullSnapshot[],
  config: QueueConfig = DEFAULT_CONFIG,
  headProblem: (pull: PullSnapshot) => string | undefined = () => undefined,
): AdmissionResult {
  requireInt("maxRequeues", config.maxRequeues, 1);
  const result: AdmissionResult = { admitted: [], waiting: [], ejected: [] };
  const linked: { pull: PullSnapshot; parent: number | undefined }[] = [];
  const numbers = pulls.map((pull) => pull.number);
  const repeated = new Set(numbers.filter((number, index) => numbers.indexOf(number) !== index));
  for (const number of repeated) result.ejected.push({ number, reason: "duplicate-pull-snapshot" });
  const doomed = new Set(repeated);
  const cascade = (roots: number[]) => cascadeDescendants(roots, pulls, config.defaultBranch);
  for (const pull of pulls.filter((item) => !repeated.has(item.number))) {
    const parents = parentsOf(pull, pulls, config.defaultBranch);
    const [parent] = parents;
    const isParent = ({ number }: Descendant) => parents.some((other) => other.number === number);
    let reason = rejection(pull, config);
    if (reason === undefined && pull.baseRef !== config.defaultBranch) {
      if (parent === undefined) reason = "unknown-base-branch";
      else if (cascade([pull.number]).some(isParent)) reason = "base-branch-cycle";
      else if (parents.some((other) => other.number !== parent.number))
        reason = "ambiguous-base-branch";
    }
    const problem = reason === undefined ? headProblem(pull) : undefined;
    if (problem !== undefined || reason === "base-branch-cycle") doomed.add(pull.number);
    reason ??= problem;
    if (reason !== undefined) result.ejected.push({ number: pull.number, reason });
    else linked.push({ pull, parent: parent?.number });
  }
  const fallen = new Map(cascade([...doomed]).map((item) => [item.number, item.ancestor]));
  const unready = new Set(cascade(result.ejected.map((item) => item.number)).map((i) => i.number));
  for (const { pull, parent } of linked) {
    const { number } = pull;
    const ancestor = fallen.get(number);
    if (ancestor !== undefined)
      result.ejected.push({ number, reason: `ancestor-ejected:#${ancestor}` });
    else if (unready.has(number))
      result.waiting.push({ number, reason: `waiting-for-base:#${parent}` });
    else result.admitted.push({ pull, parent, urgent: hasLabel(pull, config.urgentLabel) });
  }
  return result;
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

export const requiresReviewGate = (): boolean =>
  process.env["LAND_QUEUE_REQUIRE_REVIEW_GATE"] === "true";

type ReviewDecision = { number: number; reason: string; defer: boolean };

export async function reviewDecisions(
  github: Pick<GitHub, "statusesRest">,
  repo: string,
  main: string,
  admitted: readonly AdmittedPull[],
): Promise<ReviewDecision[]> {
  if (!requiresReviewGate()) return [];
  const heads = new Map(admitted.map(({ pull }) => [pull.number, pull.headSha]));
  const decisions: ReviewDecision[] = [];
  for (const { pull, parent } of admitted) {
    const { number, headSha } = pull;
    const baseSha = parent === undefined ? main : heads.get(parent);
    if (baseSha === undefined) throw new Error(`missing queued parent for #${number}`);
    let statuses;
    try {
      statuses = await github.statusesRest(headSha);
    } catch {
      decisions.push({
        number,
        reason: "ao/review-gate status read failed; retry next turn",
        defer: true,
      });
      continue;
    }
    const reason = reviewGateProblem(repo, { ...pull, baseSha }, statuses);
    if (reason !== undefined) decisions.push({ number, reason, defer: false });
  }
  return decisions;
}
