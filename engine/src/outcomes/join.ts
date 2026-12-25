// The outcome join of orch_outcomes.py (`Evidence`): the implementer attempts a ledger records, each
// with its completion, reviews and escalations. Select calibration and history read the same join.
import { isAscii } from "../commands-dispatch/pycompat.ts";
import { entryRole, parsePme } from "../commands/review/ledger-fields.ts";
import { deferNow } from "../commands/shared/result.ts";
import { runKey } from "../commands/shared/run-id.ts";
import { orphan, runIn, selectionPairs } from "./pairs.ts";
import type { Entry } from "./pairs.ts";
import { HANDBACK_OUTCOMES, itemOf, outcomeRow, stampOf, text } from "./rows.ts";
import type { Aliases, Item, Row } from "./rows.ts";

/** A model spelling as the catalog names it (`_outcome_resolver`). */
export type Canonical = (model: string | null) => string | null;
export type Rung = readonly [provider: string | null, model: string | null, effort: string | null];
export type Stamped = { stamp: number; row: Row };

/** Stamps are microseconds past the epoch. */
export type Attempt = {
  rung: Rung;
  item: Item;
  order: number;
  complexity: string | null;
  risk: string | null;
  run: string | null;
  selection: string | null;
  start: number | null;
  dispatch: number | null;
  complete: Stamped | null;
  reviews: Map<string, Stamped>;
  escalations: Rung[];
  rework: boolean;
  closed: number | null;
  closeReason: "gap" | "stall" | "completion" | "review" | null;
  workerRuns: Set<string>;
  initialRun: string | null;
  activity: number;
  evidenceAt: number | null;
  versionAt: number | null;
};

export type JoinOptions = {
  aliases: Aliases;
  canonical: Canonical;
  now: number;
  continuationHours: number;
};

/** `_outcome_identity`: the rung a row names, from its first `provider:model@effort` field. */
export function identityOf(canonical: Canonical, row: Row): Rung {
  let named: readonly (string | null)[] | undefined;
  for (const key of ["effective", "rung", "from"]) {
    named = parsePme(text(row, key));
    if (named !== undefined) break;
  }
  const [provider = null, model = null, effort = null] =
    named ?? ["provider", "model", "effort"].map((key) => text(row, key));
  if (effort !== null && !isAscii(effort)) deferNow("a non-ASCII effort");
  return [provider, canonical(model), effort === null ? null : effort.toLowerCase()];
}

const compatible = (known: Rung, observed: Rung): boolean =>
  known.every((left, at) => left === null || observed[at] === null || left === observed[at]);

const rungKey = (rung: Rung): string => JSON.stringify(rung);
const itemKey = (item: Item): string => JSON.stringify([item.repo, item.ref]);
const HOUR = 3_600_000_000;

/** The attempts, filled row by row in time order. */
class Join {
  readonly attempts: Attempt[] = [];
  private readonly byItem = new Map<string, Map<string, Attempt>>();
  private readonly byRun = new Map<string, Attempt[]>();
  private readonly byReview = new Map<string, Attempt>();
  private readonly options: JoinOptions;

  constructor(options: JoinOptions) {
    this.options = options;
  }

  private expired(attempt: Attempt, stamp: number): boolean {
    return (stamp - attempt.activity) / HOUR > this.options.continuationHours;
  }

  active(attempt: Attempt, stamp: number): boolean {
    if (attempt.closed === null && this.expired(attempt, stamp))
      close(attempt, attempt.activity, "gap");
    return attempt.closed === null;
  }

  private of(item: Item): Map<string, Attempt> {
    const known = this.byItem.get(itemKey(item)) ?? new Map<string, Attempt>();
    this.byItem.set(itemKey(item), known);
    return known;
  }

  private bound(item: Item, run: string, rung: Rung): Attempt | undefined {
    return this.byRun.get(runIn(item, run))?.findLast((attempt) => compatible(attempt.rung, rung));
  }

  private current(item: Item, rung: Rung, stamp: number, activeOnly = false): Attempt | undefined {
    const attempts = this.of(item);
    const candidates: Attempt[] = [];
    for (const [key, attempt] of attempts) {
      const known = JSON.parse(key) as Rung;
      if ((rung[1] === null || known[1] === rung[1]) && compatible(known, rung))
        candidates.push(attempt);
    }
    const active = candidates.filter((attempt) => this.active(attempt, stamp));
    if (activeOnly) {
      const exact = attempts.get(rungKey(rung));
      if (exact !== undefined && this.active(exact, stamp)) return exact;
      return active.length === 1 ? active[0] : undefined;
    }
    const pool = active.length > 0 ? active : candidates;
    return pool.toSorted((a, b) => b.activity - a.activity || b.order - a.order)[0];
  }

  private index(item: Item, run: string, attempt: Attempt): void {
    const known = this.byRun.get(runIn(item, run));
    if (known) known.push(attempt);
    else this.byRun.set(runIn(item, run), [attempt]);
  }

  private bind(item: Item, attempt: Attempt, run: string | null): void {
    if (run === null) return;
    const key = runKey(run);
    if (key !== undefined && attempt.workerRuns.has(key)) return;
    attempt.workerRuns.add(run);
    this.index(item, run, attempt);
  }

  private open(item: Item, rung: Rung, stamp: number, started = false): Attempt {
    const attempt: Attempt = {
      rung,
      item,
      order: this.attempts.length,
      activity: stamp,
      start: started ? stamp : null,
      complexity: null,
      risk: null,
      run: null,
      selection: null,
      dispatch: null,
      complete: null,
      reviews: new Map(),
      escalations: [],
      rework: false,
      closed: null,
      closeReason: null,
      workerRuns: new Set(),
      initialRun: null,
      evidenceAt: null,
      versionAt: null,
    };
    this.attempts.push(attempt);
    this.of(item).set(rungKey(rung), attempt);
    return attempt;
  }

  private enrich(item: Item, attempt: Attempt, rung: Rung, row: Row): void {
    const previous = attempt.rung;
    const [provider, model, effort] = previous;
    attempt.rung = [provider ?? rung[0], model ?? rung[1], effort ?? rung[2]];
    if (rungKey(attempt.rung) !== rungKey(previous)) {
      const attempts = this.of(item);
      const current = attempts.get(rungKey(attempt.rung));
      if (attempts.get(rungKey(previous)) === attempt) attempts.delete(rungKey(previous));
      if (current === undefined || current.order < attempt.order)
        attempts.set(rungKey(attempt.rung), attempt);
    }
    attempt.complexity ??= text(row, "complexity");
    attempt.risk ??= text(row, "risk");
  }

  fold(item: Item, row: Row, pos: number, stamp: number): void {
    const { event } = row;
    const run = text(row, "run_id");
    if (event === "review-round") return this.review(item, row, run, pos, stamp);
    const rung = identityOf(this.options.canonical, row);
    if (event === "complete") return this.complete(item, row, rung, run, stamp);
    if (event === "escalate" || event === "friction" || event === "stalled-tick")
      return this.signal(item, row, rung, run, stamp);
    const checked = event === "dispatch-check" && row.result === "ok";
    if (event !== "select" && event !== "select-receipt" && !checked) return;
    if (entryRole(row) === "implementer" && rung[1] !== null)
      this.started(item, row, rung, run, stamp);
  }

  private started(item: Item, row: Row, rung: Rung, run: string | null, stamp: number): void {
    const receipt = row.event === "select-receipt" ? run : null;
    const worker = text(row, "worker_run") ?? (row.event === "select-receipt" ? null : run);
    let attempt = worker === null ? undefined : this.bound(item, worker, rung);
    if (attempt === undefined || !this.active(attempt, stamp))
      attempt = this.current(item, rung, stamp, true) ?? this.open(item, rung, stamp, true);
    this.enrich(item, attempt, rung, row);
    const bound = row.binding_ts === undefined ? undefined : stampOf(row.binding_ts);
    if (bound !== undefined) attempt.evidenceAt = Math.max(attempt.evidenceAt ?? bound, bound);
    if (text(row, "executed_model") !== null && row.verified !== false)
      attempt.versionAt ??= bound ?? stamp;
    if (receipt !== null) {
      attempt.selection = receipt;
      this.index(item, receipt, attempt);
    }
    if (worker !== null) this.worker(item, attempt, row, worker, stamp);
    attempt.start ??= stamp;
    attempt.activity = stamp;
  }

  private worker(item: Item, attempt: Attempt, row: Row, worker: string, stamp: number): void {
    if (attempt.workerRuns.size === 0 && attempt.complete === null && attempt.reviews.size === 0)
      attempt.initialRun = worker;
    this.bind(item, attempt, worker);
    const checked = row.event === "dispatch-check";
    if (!checked || attempt.run === null) attempt.run = worker;
    if (checked && worker === attempt.initialRun) attempt.dispatch ??= stamp;
  }

  private complete(item: Item, row: Row, rung: Rung, run: string | null, stamp: number): void {
    const final = !HANDBACK_OUTCOMES.includes(row.outcome);
    let attempt = run === null ? undefined : this.bound(item, run, rung);
    if (attempt !== undefined) this.active(attempt, stamp);
    if (attempt === undefined || attempt.closeReason === "gap") {
      attempt = this.current(item, rung, stamp, true);
      if (attempt === undefined && run === null && final)
        attempt = this.reviewed(item, rung, stamp);
      attempt ??= this.open(item, rung, stamp);
    }
    this.enrich(item, attempt, rung, row);
    this.bind(item, attempt, run);
    attempt.rework ||= row.outcome === "rework";
    if (attempt.complete === null || HANDBACK_OUTCOMES.includes(attempt.complete.row.outcome))
      attempt.complete = { stamp, row };
    if (!this.active(attempt, stamp)) return;
    attempt.run = run ?? attempt.run;
    attempt.activity = stamp;
    const stalled = row.outcome === "stall" || row.failure_class === "context-cap";
    if (final || stalled) close(attempt, stamp, stalled ? "stall" : "completion");
  }

  /** The attempt a review or stall already closed, which a completion without a run still ends. */
  private reviewed(item: Item, rung: Rung, stamp: number): Attempt | undefined {
    const closed = this.reviewTarget(item, rung, null, stamp);
    if (closed?.closeReason !== "review" && closed?.closeReason !== "stall") return undefined;
    const done = closed.complete;
    return done === null || HANDBACK_OUTCOMES.includes(done.row.outcome) ? closed : undefined;
  }

  private signal(item: Item, row: Row, rung: Rung, run: string | null, stamp: number): void {
    const escalated = row.event === "escalate";
    let attempt: Attempt | undefined;
    if (run !== null) attempt = this.bound(item, run, rung);
    else if (escalated)
      attempt = this.of(item).get(rungKey(rung)) ?? this.current(item, rung, stamp);
    else attempt = this.current(item, rung, stamp, true);
    if (attempt === undefined) return;
    const active = this.active(attempt, stamp);
    if (active) attempt.activity = stamp;
    attempt.evidenceAt = Math.max(attempt.evidenceAt ?? stamp, stamp);
    if (escalated) {
      attempt.escalations.push(identityOf(this.options.canonical, { rung: row.to }));
      attempt.rework ||= row.cause === "rework";
    } else if (active) close(attempt, stamp, "stall");
  }

  targetFor(item: Item, model: string): Attempt | undefined {
    const rung: Rung = [null, this.options.canonical(model), null];
    return this.reviewTarget(item, rung, null, this.options.now);
  }

  private reviewTarget(
    item: Item,
    rung: Rung,
    run: string | null,
    stamp: number,
  ): Attempt | undefined {
    if (run !== null) return this.bound(item, run, rung) ?? this.current(item, rung, stamp, true);
    const attempt = this.current(item, rung, stamp);
    if (attempt !== undefined && !this.expired(attempt, stamp)) return attempt;
    const unknown = this.of(item).get(rungKey([null, null, null]));
    return unknown && unknown.workerRuns.size === 0 && !this.expired(unknown, stamp)
      ? unknown
      : undefined;
  }

  private review(item: Item, row: Row, reviewer: string | null, pos: number, stamp: number): void {
    const model = this.options.canonical(text(row, "implementer"));
    if (model === null) return;
    const run = text(row, "implementer_run");
    const effort = text(row, "implementer_effort");
    const [, , lowered] = identityOf(this.options.canonical, { effort });
    const rung: Rung = [null, model, lowered];
    const key = JSON.stringify([item.repo, item.ref, reviewer ?? pos]);
    let attempt = this.byReview.get(key);
    if (attempt !== undefined && !compatible(attempt.rung, rung)) return;
    attempt ??= this.reviewTarget(item, rung, run, stamp) ?? this.open(item, rung, stamp);
    this.enrich(item, attempt, rung, row);
    this.bind(item, attempt, run);
    this.byReview.set(key, attempt);
    attempt.reviews.set(key, { stamp, row });
    if (!this.active(attempt, stamp)) return;
    attempt.run = run ?? attempt.run;
    attempt.activity = stamp;
    if (cleanReview([...attempt.reviews.values()], row)) close(attempt, stamp, "review");
  }
}

function close(attempt: Attempt, stamp: number, reason: Attempt["closeReason"]): void {
  attempt.closed = stamp;
  attempt.closeReason = reason;
}

/** `_implementation_rounds`: the reviews of each head, leaving out range and rebase checks. */
export function implementationRounds(reviews: readonly Stamped[]): Row[][] {
  const rounds = new Map<string | number, Row[]>();
  for (const [at, { row }] of reviews.entries()) {
    if (row.scope === "range-diff" || row.scope === "merge-resolution") continue;
    if (row.full_rebase === true) continue;
    const head = text(row, "head") ?? at;
    const known = rounds.get(head);
    if (known) known.push(row);
    else rounds.set(head, [row]);
  }
  return [...rounds.values()];
}

const allClean = (rows: readonly Row[]): boolean => rows.every((row) => row.result === "clean");

function cleanReview(reviews: readonly Stamped[], latest: Row): boolean {
  const last = implementationRounds(reviews).at(-1);
  if (last !== undefined && allClean(last)) return true;
  const head = text(latest, "head");
  const same = reviews.map((review) => review.row).filter((row) => text(row, "head") === head);
  return head !== null && allClean(same);
}

function foldLedger(ledger: Iterable<Row>, options: JoinOptions): Join {
  const { aliases, now } = options;
  const dated: Entry[] = [];
  const owners = new Map<string, Set<string>>();
  let pos = -1;
  for (const raw of ledger) {
    const row = outcomeRow(raw);
    if (row === undefined) continue;
    pos += 1;
    const stamp = stampOf(row.ts);
    if (stamp === undefined || stamp > now) continue;
    dated.push({ row, pos, stamp });
    const item = itemOf(aliases, row);
    if (item) owners.set(item.ref, (owners.get(item.ref) ?? new Set()).add(item.repo));
  }
  const pairs = selectionPairs(aliases, dated);
  const join = new Join(options);
  for (const entry of dated.toSorted((a, b) => a.stamp - b.stamp || a.pos - b.pos)) {
    const row = pairs.has(entry.pos) ? pairs.get(entry.pos) : entry.row;
    if (row === null || row === undefined) continue;
    const item = itemOf(aliases, row) ?? orphan(row, owners);
    if (item) join.fold(item, row, entry.pos, entry.stamp);
  }
  for (const attempt of join.attempts) join.active(attempt, now);
  return join;
}

/** Python's `Evidence(...).attempts` over the ledger's rows in file order. */
export const joinAttempts = (ledger: Iterable<Row>, options: JoinOptions): Attempt[] =>
  foldLedger(ledger, options).attempts;

/** `Attempt.context()` for the review target of `(item, model)` in `orch_outcomes.review_context`. */
export function reviewContextOf(
  ledger: Iterable<Row>,
  options: JoinOptions,
  item: Item,
  model: string,
): Row {
  const attempt = foldLedger(ledger, options).targetFor(item, model);
  if (attempt === undefined) return {};
  const out: Row = {};
  const entries: readonly (readonly [string, string | null])[] = [
    ["implementer_effort", attempt.rung[2]],
    ["implementer_run", attempt.run ?? attempt.selection],
    ["complexity", attempt.complexity],
    ["risk", attempt.risk],
  ];
  for (const [key, value] of entries) if (value !== null) out[key] = value;
  return out;
}
