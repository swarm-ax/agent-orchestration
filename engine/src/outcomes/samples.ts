// The calibration dataset of orch_calibration.py: one sample per finished attempt, the reverts that
// revise them, and the model snapshot changes the ledger shows.
import { REVIEW_BLOCKING_CLASSES, REVIEW_RESULTS } from "../commands/review/report.ts";
import { pythonRegex } from "../parity/regex.ts";
import { identityOf, implementationRounds, joinAttempts } from "./join.ts";
import type { Attempt, JoinOptions } from "./join.ts";
import { itemOf, outcomeRow, stampOf } from "./rows.ts";
import type { Item, Row } from "./rows.ts";

export const CLEAN = 0;
export const FIXED = 1;
export const SEVERE = 2;

/** Stamps are microseconds past the epoch. */
export type Sample = {
  observed: number;
  started: number;
  provider: string | null;
  model: string | null;
  effort: string | null;
  complexity: string | null;
  risk: string | null;
  state: number | null;
  rounds: number | null;
  escalated: boolean;
  versionAt: number | null;
  weightFactor: number;
  softValue: number | null;
};

/** A sample and when a revert revised it. */
export type Revised = readonly [sample: Sample, reverted: number | null];
export type Boundary = readonly [stamp: number, provider: string, model: string];
export type Dataset = { samples: Revised[]; snapshots: Boundary[] };

const COMPLEXITIES = ["trivial", "standard", "hard", "frontier"];
const RISKS = ["low", "medium", "high"];
const blocks = (kind: string): boolean => REVIEW_BLOCKING_CLASSES.some((name) => name === kind);
const RESULTS: readonly unknown[] = REVIEW_RESULTS;
const SEVERE_FAILURES: readonly unknown[] = ["regression", "design-gap", "context-cap"];
const REVERT_WINDOW = 14 * 86_400_000_000;

/** `_blocking`: the blocking findings of a round, or null when the row does not count them. */
export function blocking(row: Row): number | null {
  const counts = row.finding_classes ?? null;
  const map =
    counts !== null && typeof counts === "object" && !Array.isArray(counts)
      ? Object.entries(counts)
      : undefined;
  if (row.result === "clean" && (counts === null || map?.length === 0)) return 0;
  const whole = (n: unknown): boolean => typeof n === "number" && Number.isInteger(n) && n > 0;
  if (map === undefined || map.length === 0 || !map.every(([, n]) => whole(n))) return null;
  return map.reduce((sum, [kind, n]) => sum + (blocks(kind) ? (n as number) : 0), 0);
}

/** `_first_round_clean`. */
export function firstRoundClean(first: readonly Row[]): boolean | null {
  if (first.some((row) => RESULTS.includes(row.result) && row.result !== "clean")) return false;
  if (first.every((row) => row.result === "clean"))
    return first.every((row) => blocking(row) === 0);
  return null;
}

type Finished = { result: unknown; rounds: Row[][]; away: boolean };

/** Asked only of an attempt that did not escalate away: `classify` calls those severe. */
const unreviewedOk = (attempt: Attempt, { result, rounds }: Finished): boolean =>
  rounds.length === 0 &&
  result === "ok" &&
  !attempt.rework &&
  attempt.closeReason !== "stall" &&
  !SEVERE_FAILURES.includes(attempt.complete?.row.failure_class) &&
  (attempt.risk === "low" || attempt.risk === "medium");

/** `_classification`. */
function classify(attempt: Attempt, finished: Finished, weight: number): number | null {
  const { result, rounds, away } = finished;
  const failed: readonly unknown[] = ["failed", "stall", "incomplete", "rework"];
  if (failed.includes(result) || attempt.rework || away || attempt.closeReason === "stall")
    return SEVERE;
  if (SEVERE_FAILURES.includes(attempt.complete?.row.failure_class)) return SEVERE;
  const [first] = rounds;
  if (first !== undefined && (result === "ok" || attempt.closeReason === "review")) {
    const clean = firstRoundClean(first);
    if (clean === true) return first.some((row) => row.red_ci === true) ? FIXED : CLEAN;
    if (clean === false) return FIXED;
  }
  return weight > 0 && unreviewedOk(attempt, finished) ? FIXED : null;
}

type Entry = { item: Item; finish: number; sample: Sample };

/** `outcome_time`: when an attempt with an outcome ended. */
export function outcomeTime(attempt: Attempt): number | null {
  const ended =
    attempt.complete !== null || attempt.reviews.size > 0 || attempt.closeReason === "stall";
  return ended ? (attempt.closed ?? attempt.activity) : null;
}

/** When an attempt became a sample: at its outcome, or where an escalation or failure left it. */
function finishOf(attempt: Attempt, away: boolean, state: number | null): number | null {
  const closed = attempt.closeReason === "review" || attempt.closeReason === "stall";
  if (attempt.complete === null && !closed && !away) return null;
  return outcomeTime(attempt) ?? (state === SEVERE ? attempt.activity : null);
}

/** `_samples` for one attempt. */
function sampleOf(attempt: Attempt, weight: number): Entry | undefined {
  const result = attempt.complete?.row.outcome;
  if (result === "blocked-design" || result === "quota") return undefined;
  const reviews = [...attempt.reviews.values()].toSorted((a, b) => a.stamp - b.stamp);
  const rounds = implementationRounds(reviews);
  const away = attempt.escalations.some(
    (target) => target[1] !== null && target.some((part, at) => part !== attempt.rung[at]),
  );
  const finished = { result, rounds, away };
  const state = classify(attempt, finished, weight);
  const finish = finishOf(attempt, away, state);
  if (finish === null) return undefined;
  const soft = state === FIXED && weight > 0 && unreviewedOk(attempt, finished);
  const [provider, model, effort] = attempt.rung;
  const listed = (value: string | null, among: string[]): string | null =>
    value !== null && among.includes(value) ? value : null;
  const sample: Sample = {
    observed: Math.max(
      finish,
      attempt.evidenceAt ?? finish,
      attempt.complete?.stamp ?? finish,
      reviews.at(-1)?.stamp ?? finish,
    ),
    started: attempt.dispatch ?? attempt.start ?? finish,
    provider,
    model,
    effort,
    complexity: listed(attempt.complexity, COMPLEXITIES),
    risk: listed(attempt.risk, RISKS),
    state,
    rounds: rounds.length > 0 ? rounds.length - 1 : null,
    escalated: attempt.escalations.length > 0,
    versionAt: attempt.versionAt,
    weightFactor: soft ? weight : 1,
    softValue: soft ? 0.75 : null,
  };
  return { item: attempt.item, finish, sample };
}

/** Each revert revises the latest finished attempt on its item, within two weeks. */
function revisionsOf(
  entries: readonly Entry[],
  reverts: ReadonlyMap<string, number[]>,
): Map<number, number> {
  const revisions = new Map<number, number>();
  const latest = [...entries.keys()].toSorted(
    (a, b) => (entries[b]?.finish ?? 0) - (entries[a]?.finish ?? 0) || b - a,
  );
  for (const index of latest) {
    const entry = entries[index];
    if (entry === undefined) continue;
    const pending = reverts.get(JSON.stringify(entry.item)) ?? [];
    for (const stamp of pending.slice()) {
      const late = stamp - entry.finish;
      if (late < 0 || late > REVERT_WINDOW) continue;
      revisions.set(index, Math.min(revisions.get(index) ?? stamp, stamp));
      pending.splice(pending.indexOf(stamp), 1);
    }
  }
  return revisions;
}

type Counted = { reverted: number; stratum: string; clean: number };

const stratumOf = (sample: Sample): string => JSON.stringify([sample.complexity, sample.risk]);

/** The clean rate of the reviewed attempts per tier, as known at one instant. */
class CleanRates {
  private readonly clean = new Map<string, number>();
  private readonly counted = new Map<string, number>();
  private pending: Counted[] = [];

  private add(stratum: string, sign: number, isClean: number): void {
    this.counted.set(stratum, (this.counted.get(stratum) ?? 0) + sign);
    this.clean.set(stratum, (this.clean.get(stratum) ?? 0) + sign * isClean);
  }

  /** Take back what was reverted before this instant. */
  expire(stamp: number): void {
    for (const due of this.pending.filter((one) => one.reverted < stamp))
      this.add(due.stratum, -1, due.clean);
    this.pending = this.pending.filter((one) => one.reverted >= stamp);
  }

  of(sample: Sample): number {
    const stratum = stratumOf(sample);
    const known = this.counted.get(stratum) ?? 0;
    const tiered = sample.complexity !== null && sample.risk !== null;
    return tiered && known !== 0 ? (this.clean.get(stratum) ?? 0) / known : 0.5;
  }

  /** A reviewed pass; one already reverted is taken back before the next instant reads the rate. */
  learn([sample, reverted]: Revised): void {
    const passed = sample.state === CLEAN || sample.state === FIXED;
    if (!passed || sample.complexity === null || sample.risk === null) return;
    const stratum = stratumOf(sample);
    const isClean = Number(sample.state === CLEAN);
    this.add(stratum, 1, isClean);
    if (reverted !== null) this.pending.push({ reverted, stratum, clean: isClean });
  }
}

/** `_assign_causal_soft_values`: an unreviewed ok takes the clean rate known before it. */
function softened(entries: readonly Entry[], revisions: ReadonlyMap<number, number>): Revised[] {
  const result: Revised[] = entries.map(({ sample }, at) => [sample, revisions.get(at) ?? null]);
  if (!entries.some(({ sample }) => sample.softValue !== null)) return result;
  const byTime = new Map<number, number[]>();
  for (const [at, { sample }] of entries.entries()) {
    const batch = byTime.get(sample.observed);
    if (batch) batch.push(at);
    else byTime.set(sample.observed, [at]);
  }
  const rates = new CleanRates();
  for (const stamp of [...byTime.keys()].toSorted((a, b) => a - b)) {
    rates.expire(stamp);
    const batch = byTime.get(stamp) ?? [];
    for (const at of batch) {
      const [sample, reverted] = result[at] as Revised;
      if (sample.softValue === null) continue;
      result[at] = [
        Object.assign({}, sample, { softValue: 0.5 + 0.5 * rates.of(sample) }),
        reverted,
      ];
    }
    for (const at of batch)
      if (entries[at]?.sample.softValue === null) rates.learn(result[at] as Revised);
  }
  return result;
}

const snapshotDate = pythonRegex(String.raw`-(\d{4}-?\d{2}-?\d{2})\n?\Z`);
const calendarDay = pythonRegex(String.raw`^\d{4}-\d\d-\d\d\Z`);

/** `epoch_date`: the instant an ISO day starts, or undefined. */
export function epochOf(value: unknown): number | undefined {
  return typeof value === "string" && calendarDay.test(value) ? stampOf(value) : undefined;
}

function datedSnapshot(raw: unknown): string | undefined {
  const digits = typeof raw === "string" ? snapshotDate.exec(raw)?.[1]?.replaceAll("-", "") : "";
  if (digits === undefined || digits === "") return undefined;
  const day = `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6)}`;
  return epochOf(day) === undefined ? undefined : digits;
}

/** `_snapshot_boundaries`: when a pool's model starts answering as another dated snapshot. */
function snapshotBoundaries(rows: readonly Row[], options: JoinOptions): Boundary[] {
  const seen: { stamp: number; at: number; key: [string, string]; snapshot: string }[] = [];
  for (const [at, row] of rows.entries()) {
    const verified =
      (row.event === "select" && row.verified !== false) ||
      (row.event === "dispatch-check" && row.result === "ok");
    const snapshot = verified ? datedSnapshot(row.executed_model) : undefined;
    const stamp = snapshot === undefined ? undefined : stampOf(row.ts);
    if (snapshot === undefined || stamp === undefined) continue;
    const [provider, model] = identityOf(options.canonical, row);
    if (provider !== null && model !== null)
      seen.push({ stamp, at, key: [provider, model], snapshot });
  }
  const previous = new Map<string, string>();
  const boundaries: Boundary[] = [];
  for (const { stamp, key, snapshot } of seen.toSorted(
    (a, b) => a.stamp - b.stamp || a.at - b.at,
  )) {
    const known = previous.get(JSON.stringify(key));
    if (known !== undefined && known !== snapshot) boundaries.push([stamp, ...key]);
    previous.set(JSON.stringify(key), snapshot);
  }
  return boundaries;
}

/** Python's `Dataset` over the ledger's rows in file order, without the catalog. */
export function calibrationDataset(
  ledger: Iterable<Row>,
  options: JoinOptions,
  unreviewedOkWeight: number,
): Dataset {
  const rows = [...ledger];
  const entries: Entry[] = [];
  for (const attempt of joinAttempts(rows, options)) {
    const entry = sampleOf(attempt, unreviewedOkWeight);
    if (entry) entries.push(entry);
  }
  const kept = rows.map(outcomeRow).filter((row) => row !== undefined);
  const reverts = new Map<string, number[]>();
  for (const row of kept) {
    const stamp = row.event === "revert" ? stampOf(row.ts) : undefined;
    const item = stamp === undefined ? undefined : itemOf(options.aliases, row);
    if (stamp === undefined || stamp > options.now || item === undefined) continue;
    const key = JSON.stringify(item);
    reverts.set(key, [...(reverts.get(key) ?? []), stamp]);
  }
  return {
    samples: softened(entries, revisionsOf(entries, reverts)),
    snapshots: snapshotBoundaries(kept, options),
  };
}
