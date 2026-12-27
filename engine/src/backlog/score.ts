import type { PriorityConfig, Weights } from "./config.ts";
import type { IssueKey } from "./identity.ts";

type Review = readonly [micros: number, line: number, recent: boolean, full: boolean];
export type ScoreItem = {
  ref: IssueKey;
  scope: readonly string[];
  planReady: readonly boolean[];
  blocked: number;
  owners: number;
  repos: number;
  threads: number;
  reviews: readonly (readonly Review[])[];
  dispatched: boolean;
  ownerHeld: boolean;
  staleState: string;
  escalation: number;
  occurrences: number;
  recurrence: number;
  priority: number;
  effort: number;
  risk: number;
  filedPriority: string;
  byDesign: boolean;
  structuralAdded: boolean;
  skillReach: number;
  config?: PriorityConfig;
};
export type Finished<T> = T & {
  score: number;
  levelScore: number;
  effectivePriority: string;
  canDispatch: boolean;
  reasons: string[];
};
type Ranking<T> =
  | { status: "ranked"; items: Finished<T>[] }
  | { status: "unsupported"; reason: string };

// Store the exact partial sums, then round once, including a half-even carry across partials.
function fsum(values: number[]): number {
  const partials: number[] = [];
  for (const value of values) {
    let x = value,
      i = 0;
    for (let y of partials) {
      if (Math.abs(x) < Math.abs(y)) [x, y] = [y, x];
      const high = x + y;
      const low = y - (high - x);
      if (low !== 0) partials[i++] = low;
      x = high;
    }
    partials.length = i;
    if (x !== 0) partials.push(x);
  }
  let high = partials.pop() ?? 0;
  while (partials.length > 0) {
    const x = high,
      y = partials.pop() ?? 0;
    high = x + y;
    const low = y - (high - x);
    if (low === 0) continue;
    const next = partials.at(-1) ?? 0,
      doubled = low * 2;
    if (((low > 0 && next > 0) || (low < 0 && next < 0)) && high + doubled - high === doubled)
      high += doubled;
    break;
  }
  return high;
}

function extraReviews(groups: ScoreItem["reviews"]): [number, number] {
  let full = 0,
    delta = 0;
  for (const runs of groups) {
    const baseline = runs.reduce<Review | undefined>(
      (first, r) =>
        first === undefined || r[0] < first[0] || (r[0] === first[0] && r[1] < first[1])
          ? r
          : first,
      undefined,
    );
    for (const [stamp, line, recent, isFull] of runs) {
      if (!recent || (stamp === baseline?.[0] && line === baseline[1])) continue;
      if (isFull) full++;
      else delta++;
    }
  }
  return [full, delta];
}

export function effectivePriority(filed: string, cfg: PriorityConfig, levelScore: number): string {
  if (!cfg.enabled || filed === "") return filed;
  for (const level of ["P0", "P1", "P2"] as const)
    if (level < filed && levelScore >= cfg.thresholds[level]) return level;
  return filed;
}

export function weightedEvidence(
  weights: Weights,
  recurrence: number,
  blocking: number,
  priority: number,
  reach: number,
): number {
  return fsum([
    weights.recurrence * recurrence,
    weights.blocking * blocking,
    weights.severity * priority,
    weights.reach * reach,
  ]);
}

export function decayText(recurrence: number): string {
  const nearest = recurrence.toFixed(2),
    last = Number(nearest.at(-1));
  return (recurrence * 8) % 2 === 1 && last % 2 === 1 ? nearest.slice(0, -1) + (last - 1) : nearest;
}

function finish<T extends ScoreItem>(
  item: T,
  weights: Weights,
  threshold: number,
  cfg: PriorityConfig,
): Finished<T> | null {
  const added = item.byDesign && !item.structuralAdded ? threshold : 0;
  const recurrence = item.recurrence + added,
    occurrences = item.occurrences + added;
  // At larger magnitudes defer rather than render Python's fixed-point decimal approximately.
  if (!Number.isSafeInteger(occurrences) || !(recurrence >= 0 && recurrence < 2 ** 49)) return null;
  const [full, delta] = extraReviews(item.reviews);
  const blocking = item.blocked + full + delta + item.escalation + item.owners;
  const reach = Math.max(item.repos, item.skillReach) + item.threads;
  const effort = item.effort || (cfg.enabled ? 2 : 1);
  const score =
    weightedEvidence(weights, recurrence, blocking, item.priority, reach) /
    (effort * (item.risk || 1));
  const { recurrence: rec, blocking: block, severity, reach: weight } = weights;
  const levelScore = (score * effort) / 2;
  if (!Number.isFinite(levelScore)) return null;
  const reasons: [number, string][] = [
    [block * item.blocked, `blocks ${item.blocked} item(s)/PR(s)`],
    [block * full, `${full} extra full review(s)`],
    [block * delta, `${delta} extra delta review(s)`],
    [block * item.escalation, `${item.escalation} escalation(s)`],
    [block * item.owners, `${item.owners} owner interruption(s)`],
    [rec * recurrence, `${occurrences} occurrence(s), decay ${decayText(recurrence)}`],
    [severity * item.priority, `P${4 - item.priority}`],
    [weight * reach, `${item.repos} repo(s), ${item.threads} thread(s)`],
  ];
  return {
    ...item,
    recurrence,
    occurrences,
    score,
    levelScore,
    structuralAdded: item.byDesign || item.structuralAdded,
    effectivePriority: effectivePriority(item.filedPriority, cfg, levelScore),
    canDispatch:
      !(item.staleState !== "" || item.dispatched || item.ownerHeld) &&
      (item.planReady.length === 0 || item.planReady.includes(true)),
    reasons: reasons
      .sort((a, b) => b[0] - a[0])
      .filter(([points]) => points > 0)
      .slice(0, 3)
      .map(([, reason]) => reason),
  };
}

const compare = (a: string, b: string): number => (a < b ? -1 : Number(a > b));

export function ranked<T extends ScoreItem>(
  items: readonly T[],
  prefs: { weights: Weights; threshold: number },
  global: PriorityConfig,
  target: string | null,
  plan?: string,
): Ranking<T> {
  const finished: Finished<T>[] = [];
  let priority = false;
  for (const item of items) {
    if (
      (target !== null && target !== "" && item.ref[0] !== target) ||
      (plan !== undefined && plan !== "" && !item.scope.includes(plan))
    )
      continue;
    const cfg = item.config ?? global;
    const scored = finish(item, prefs.weights, prefs.threshold, cfg);
    if (scored === null)
      return { status: "unsupported", reason: "score or decay outside supported range" };
    priority ||= cfg.enabled;
    finished.push(scored);
  }
  return {
    status: "ranked",
    items: finished.sort(
      (a, b) =>
        (priority ? compare(a.effectivePriority || "P3", b.effectivePriority || "P3") : 0) ||
        b.score - a.score ||
        a.ref[1] - b.ref[1] ||
        compare(a.ref[0] ?? "", b.ref[0] ?? ""),
    ),
  };
}
