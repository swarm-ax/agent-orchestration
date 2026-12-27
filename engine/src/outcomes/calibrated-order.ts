// The calibration step of the implementer ranking: `_apply_calibration`, `_finish_ranking` without
// measured cost, and `_calibration_note` of orch_ranking.py.
import { deferNow } from "../commands/shared/result.ts";
import { shown } from "../supervision/text.ts";
import { discountKey, quality, roundHalfEven, VERSION_WEIGHT } from "./fit.ts";
import type { Estimate, Fit } from "./fit.ts";
import type { Settings } from "./settings.ts";

/** A ranked rung, in the order the precedence ranking left it. */
export type Candidate = {
  demoted?: boolean;
  pair: string;
  provider: string;
  id: string;
  /** The canonical provider, which `calibration_exclude` may name. */
  pool: string;
  effort: string;
  /** `_precedence_key`; index 5 holds the negated sum of the adjustments. */
  key: readonly number[];
  emergency: boolean;
  /** Expiring quota to spend; 0 for a metered pool, a non-default tier or an emergency model. */
  surplus: number;
};

export type Calibration = {
  complexity: string;
  risk: string;
  settings: Settings;
  /** The band width while some row carries a pacing adjustment. */
  pacingMargin: number;
};

export type Calibrated<T> = {
  rows: readonly T[];
  lines: string[];
  /** True when calibration set the order, not only a note about it. */
  applied: boolean;
};

/** Where `_precedence_key` puts the evidence; the elements before it are never reordered. */
const PREFIX = 5;
const UNCOVERED =
  "note: calibration coverage below minimum; run orch.py ledger-check to inspect missing context";

type Trial<T> = {
  row: T;
  estimate: Estimate;
  calibration: number;
  total: number;
  pacing: number;
  secondary: readonly number[];
};

function compare(a: readonly number[], b: readonly number[]): number {
  const at = a.findIndex((value, index) => value !== b[index]);
  return at < 0 ? 0 : (a[at] ?? 0) - (b[at] ?? 0);
}

/** `bounded_adjustment`: pacing gives way first when the two pass the total cap. */
function bounded(points: number, surplus: number, settings: Settings) {
  const { maxPoints, totalCap } = settings;
  const raw = Math.max(-maxPoints, Math.min(maxPoints, points));
  const paced = Number.isFinite(surplus) ? Math.max(0, Math.min(2.5, surplus)) : 0;
  const total = Math.max(-totalCap, Math.min(totalCap, raw + paced));
  const calibration = Math.max(-totalCap - paced, Math.min(totalCap, raw));
  const pacing = Math.min(paced, total - calibration);
  return { calibration, pacing, total: calibration + pacing };
}

function tried<T extends Candidate>(row: T, fit: Fit, context: Calibration): Trial<T> {
  const { complexity, risk, settings } = context;
  const estimate = fit.estimate(row.id, row.effort, [complexity, risk]);
  const names = [row.id, row.pair, `${row.pool}:${row.id}`];
  const excluded = settings.exclude.some((selector) => names.includes(selector));
  const points = excluded
    ? 0
    : 100 * (estimate.score - quality(estimate.baseline)) * settings.scale;
  // An excluded rung compares as its tier does.
  const [, severe, rounds] = estimate.baseline;
  const [measuredRounds, measuredSevere] = estimate.secondary;
  const secondary = excluded
    ? [roundHalfEven(rounds / 0.05), roundHalfEven(severe / 0.02)]
    : [measuredRounds, measuredSevere];
  const surplus = row.emergency ? 0 : row.surplus;
  return { row, estimate, secondary, ...bounded(points, surplus, settings) };
}

/** `_anchored_bands`: a row within the margin of a band's leader joins it. */
function anchored<T>(rows: readonly Trial<T>[], margin: number): Trial<T>[][] {
  const bands: Trial<T>[][] = [];
  for (const row of rows) {
    const band = bands.at(-1);
    if (band === undefined || (band[0]?.total ?? 0) - row.total > margin) bands.push([row]);
    else band.push(row);
  }
  return bands;
}

/** `_calibration_bands`: an emergency rung must lead by more to pass the others. */
function banded<T extends Candidate>(
  group: readonly Trial<T>[],
  margin: number,
  emergency: number,
): Trial<T>[][] {
  const regular = group.filter((trial) => !trial.row.emergency);
  if (regular.length === 0 || regular.length === group.length) return anchored(group, margin);
  const bands = anchored(regular, margin);
  const ahead: Trial<T>[] = [];
  const behind: Trial<T>[] = [];
  for (const trial of group) {
    if (!trial.row.emergency) continue;
    if (trial.total - (regular[0]?.total ?? 0) > emergency) {
      ahead.push(trial);
      continue;
    }
    const band = bands.find((members) => (members[0]?.total ?? 0) - trial.total <= margin);
    const leader = band?.[0];
    if (band === undefined || leader === undefined) behind.push(trial);
    else {
      if (compare(leader.secondary, trial.secondary) > 0) trial.secondary = leader.secondary;
      band.push(trial);
    }
  }
  return [...anchored(ahead, margin), ...bands, ...anchored(behind, margin)];
}

const prefix = <T extends Candidate>(trial: Trial<T>): readonly number[] => [
  Number(trial.row.demoted === true),
  ...trial.row.key.slice(0, PREFIX),
];
const tail = <T extends Candidate>(trial: Trial<T>): readonly number[] =>
  trial.row.key.slice(PREFIX + 1);

/** `_rank_evidence_bands` over rows that share a prefix. */
function orderGroup<T extends Candidate>(
  group: readonly Trial<T>[],
  margin: number,
  emergency: number,
  replay: boolean,
): Trial<T>[] {
  if (replay)
    for (let index = 0; index < group.length; index++)
      for (const right of group.slice(index + 1)) {
        const gap = Math.abs((group[index]?.total ?? 0) - right.total);
        if ([margin, emergency].some((edge) => Math.abs(gap - edge) < 1e-8))
          deferNow("calibration replay band boundary needs Python");
      }
  return banded(group, margin, emergency).flatMap((band) =>
    band.toSorted((a, b) => compare(a.secondary, b.secondary) || compare(tail(a), tail(b))),
  );
}

/**
 * `_calibrated_rows`. Python moves only the leading group unless calibration is on; its note reads
 * the first row alone, which is the same either way since the rows arrive sorted by their keys.
 */
function reorder<T extends Candidate>(
  trials: Trial<T>[],
  context: Calibration,
  replay: boolean,
): Trial<T>[] {
  const { settings } = context;
  const margin = trials.some((trial) => trial.pacing !== 0)
    ? context.pacingMargin
    : settings.margin;
  const cross = { surcharge: settings.surcharge, never: Number.POSITIVE_INFINITY, free: 0 };
  const emergency = margin + cross[settings.crossCost as keyof typeof cross];
  const sorted = trials.toSorted(
    (a, b) => compare(prefix(a), prefix(b)) || b.total - a.total || compare(tail(a), tail(b)),
  );
  const groups = new Map<string, Trial<T>[]>();
  for (const trial of sorted) {
    const key = JSON.stringify(prefix(trial));
    groups.set(key, [...(groups.get(key) ?? []), trial]);
  }
  return [...groups.values()].flatMap((group) => orderGroup(group, margin, emergency, replay));
}

/** Python's `format(value, f".{digits}f")`: an exact half goes to the even digit. */
export function fixed(value: number, digits: 0 | 1): string {
  const scale = 10 ** digits;
  // Only a multiple of a half (no digits) or of a quarter (one) lands exactly between two.
  const halves = Math.abs(value) * 2 * (digits + 1);
  const tie = Number.isInteger(halves) && halves % 2 === 1;
  if (!tie) return value.toFixed(digits);
  const even = roundHalfEven(Math.abs(value) * scale) / scale;
  return `${value < 0 ? "-" : ""}${even.toFixed(digits)}`;
}

const signed = (value: number): string => `${value < 0 ? "" : "+"}${fixed(value, 1)}`;
const percent = (value: number): string => `${fixed(value * 100, 0)}%`;
const rung = (row: Candidate): string => shown(`${row.provider}:${row.id}@${row.effort}`, 100);

/** `explain`: the note that stands for the whole estimate, shown when calibration is on. */
function explain<T extends Candidate>(winner: Trial<T>, fit: Fit, context: Calibration): string {
  const { estimate, row } = winner;
  const lineage =
    estimate.lineageFrom === null
      ? ""
      : `; lineage prior from ${shown(estimate.lineageFrom, 80)} (x${VERSION_WEIGHT.toFixed(2)})`;
  const discounted = fit.discounts.get(discountKey(row.provider, row.id)) ?? 0;
  const snapshot = discounted > 0 ? `; snapshot discount on ${discounted} attempt(s)` : "";
  return (
    `note: calibration ${signed(winner.calibration)} for ${rung(row)} on ${context.complexity} ` +
    `(n=${estimate.n}, clean ${percent(estimate.raw[0])}/severe ${percent(estimate.raw[1])} ` +
    `-> score ${percent(estimate.score)} vs stratum ${percent(quality(estimate.baseline))})` +
    lineage +
    snapshot
  );
}

/** `_calibration_note`: nothing when no rung moves by a tenth and none carries a discount. */
function note<T extends Candidate>(
  trials: readonly Trial<T>[],
  actual: T,
  fit: Fit,
  context: Calibration,
): string | undefined {
  const [winner] = trials;
  const discountOf = (row: T): number => fit.discounts.get(discountKey(row.provider, row.id)) ?? 0;
  const telling = (trial: Trial<T>): boolean =>
    Number(trial.calibration.toFixed(1)) !== 0 || discountOf(trial.row) > 0;
  if (winner === undefined || !trials.some(telling)) return undefined;
  if (context.settings.mode === "on") return explain(winner, fit, context);
  const [old, next] = [rung(actual), rung(winner.row)];
  const prior = trials.find(
    (trial) => trial.row.pair === actual.pair && trial.row.effort === actual.effort,
  );
  const points = signed(winner.calibration);
  const line =
    old === next
      ? `note: calibration would keep ${old} (${points} pts)`
      : `note: calibration would pick ${next} over ${old} (${points} vs ${signed(prior?.calibration ?? 0)} pts)`;
  const discounted = discountOf(winner.row);
  return discounted > 0 ? `${line}; snapshot discount on ${discounted} attempt(s)` : line;
}

/**
 * What `rankingFit` does to an implementer ranking. The rows come as the precedence key and the
 * pacing bands ordered them. A handback demotion stays ahead of the policy prefix.
 */
export function calibrateRanking<T extends Candidate>(
  rows: readonly T[],
  fit: Fit | undefined,
  context: Calibration,
  replay = false,
  measured: readonly T[] = rows,
): Calibrated<T> {
  const unchanged = { rows: measured, lines: [], applied: false };
  if (rows.length === 0 || fit === undefined) return unchanged;
  if (!fit.covered) return { ...unchanged, lines: [UNCOVERED] };
  let trials = rows.map((row) => tried(row, fit, context));
  const changed =
    trials.some((trial) => trial.calibration !== 0) ||
    new Set(trials.map((trial) => trial.secondary.join())).size > 1;
  if (changed) trials = reorder(trials, context, replay);
  const applied = changed && (replay || context.settings.mode === "on");
  const ordered = applied ? trials.map((trial) => trial.row) : measured;
  const [actual] = ordered;
  if (actual === undefined) return unchanged;
  const told = changed
    ? trials
    : trials.filter(
        (trial) => trial.row.pair === actual.pair && trial.row.effort === actual.effort,
      );
  const line = note(told, actual, fit, context);
  return { rows: ordered, lines: line === undefined ? [] : [line], applied };
}
