import { REVIEW_RESULTS } from "../commands/review/report.ts";
import { implementationRounds, type Attempt, type Row } from "../outcomes/entry.ts";
import { blocking, firstRoundClean, outcomeTime } from "../outcomes/samples.ts";
import type { Tokens } from "./history-compare-evidence.ts";
import { deferNow } from "./types.ts";

type Outcome = { values: (number | null)[]; recorded: boolean; censored: boolean };
export type Arms = [Outcome[], Outcome[]];

type Point = { value: number; weight: number; censored: boolean };

const RATES = ["first clean", "blocking/item", "extra rounds", "rework", "escalations"];
const FIELDS = [...RATES, "wall min", "tokens", "effort", "complexity", "risk"];
const RESULTS: readonly unknown[] = REVIEW_RESULTS;
export { outcomeTime };
const hasFindings = (row: Row): boolean => row.result !== "clean" && RESULTS.includes(row.result);

export function comparisonOutcome(a: Attempt, finish: number, tokens: Tokens): Outcome {
  const reviews = [...a.reviews.values()].sort((left, right) => left.stamp - right.stamp);
  const rounds = implementationRounds(reviews);
  const first = rounds[0];
  const clean = first === undefined ? null : firstRoundClean(first);
  const counts = reviews.map(({ row }) => blocking(row));
  const findings =
    counts.length > 0 && counts.every((count) => count !== null)
      ? counts.reduce((sum, count) => sum + count, 0)
      : null;
  if (findings !== null && !Number.isSafeInteger(findings)) deferNow("large finding count");
  const rework = a.rework || rounds.slice(0, -1).some((round) => round.some(hasFindings));
  const observed = rounds.length > 0 || a.rework || a.complete?.row.outcome === "ok";
  const start = a.dispatch ?? a.start ?? Infinity;
  const wall = finish >= start ? (finish - start) / 1e6 / 60 : null;
  const covered = [a.rung[2], a.complexity, a.risk].map((value) => (value === null ? null : 1));
  const values = [
    clean === null ? null : Number(clean),
    findings,
    reviews.length ? Math.max(0, rounds.length - 1) : null,
    observed ? Number(rework) : null,
    a.escalations.length,
    wall,
    tokens(a),
    ...covered,
  ];
  return { values, recorded: a.complete !== null, censored: a.closeReason === "stall" };
}

/** Compare the two Python sum implementations, before and after the compensated float sum. */
function sums(numbers: number[]): [number, number] {
  let total = 0,
    correction = 0;
  for (const number of numbers) {
    const next = total + number;
    correction +=
      Math.abs(total) >= Math.abs(number) ? total - next + number : number - next + total;
    total = next;
  }
  return [total, total + correction];
}

/** Round the exact binary value to two decimal places, with ties to even. */
function fixed(value: number): string {
  if (!(value >= 0 && value < 2 ** 49)) deferNow("large metric needs Python");
  const nearest = value.toFixed(2);
  // Exact half-cent ties are dyadic numbers whose product with eight is odd.
  return (value * 8) % 2 === 1 && Number(nearest.at(-1)) % 2 === 1
    ? nearest.slice(0, -1) + String(Number(nearest.at(-1)) - 1)
    : nearest;
}

function mean(points: Point[]): string {
  if (points.length === 0) return "n/a";
  const [a, b] = sums(points.map(({ value, weight }) => value * weight));
  if (a > Number.MAX_SAFE_INTEGER) deferNow("large metric sum");
  const [x, y] = sums(points.map(({ weight }) => weight));
  const left = fixed(a / x);
  return left === fixed(b / y) ? left : deferNow("metric differs between Python sum versions");
}

function quantile(points: Point[], q: number, standardized: boolean): string {
  if (points.length === 0) return "n/a";
  points.sort((a, b) => a.value - b.value || a.weight - b.weight);
  const render = (total: number): string => {
    let target = total * q;
    for (const indexed of points.entries()) {
      const [index, { weight, value }] = indexed;
      target -= weight;
      const next = points[index + 1];
      if (target > 1e-9 && next !== undefined) continue;
      const midpoint = q === 0.5 && Math.abs(target) <= 1e-9 && next !== undefined;
      const result = midpoint ? (value + next.value) / 2 : value;
      const bound = points.some((point) => point.censored && point.value <= result);
      return (bound ? ">=" : "") + fixed(result);
    }
    return "n/a";
  };
  const [a, b] = standardized
    ? sums(points.map(({ weight }) => weight))
    : ([points.length, points.length] as const);
  const left = render(a);
  return left === render(b) ? left : deferNow("quantile differs between Python sum versions");
}

export function comparisonMetrics(groups: Arms[], arm: 0 | 1, standardized: boolean): string {
  const all = groups.flatMap((arms) => arms[arm]);
  const recorded = all.filter((row) => row.recorded).length;
  const coverage = new Map<string, string[]>();
  const samples = FIELDS.map((field, index) => {
    let known = 0;
    const points: Point[] = [];
    for (const arms of groups) {
      const present = arms[arm].flatMap(({ values, censored }) => {
        const value = values[index];
        return typeof value === "number" ? [{ value, censored: index === 5 && censored }] : [];
      });
      known += present.length;
      if (
        present.length === 0 ||
        (standardized &&
          !arms[arm === 0 ? 1 : 0].some((row) => typeof row.values[index] === "number"))
      )
        continue;
      const weight = standardized ? (arms[0].length + arms[1].length) / present.length : 1;
      for (const point of present) points.push({ ...point, weight });
    }
    const key = `${known}/${all.length}`;
    coverage.set(key, [...(coverage.get(key) ?? []), field]);
    return points;
  });
  return [
    `recorded ${recorded}`,
    `derived ${all.length - recorded}`,
    ...RATES.map((name, index) => `${name} ${mean(samples[index] ?? [])}`),
    `median wall min ${quantile(samples[5] ?? [], 0.5, standardized)}`,
    `p75 wall min ${quantile(samples[5] ?? [], 0.75, standardized)}`,
    `median tokens ${quantile(samples[6] ?? [], 0.5, standardized)}`,
    "coverage " + [...coverage].map(([key, names]) => `${names.join(", ")} ${key}`).join("; "),
  ].join("; ");
}
