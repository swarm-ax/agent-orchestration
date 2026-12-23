// L2 of the P1-2/P2-1 design (#617, CRA #1329 P2-1): the lineage of a round Python recorded. Every
// real independent round carries the reviewer identity, so TypeScript defers it and Python records
// it, and Python writes no lineage. The router marks the ledger before it runs Python
// (`beforePython`), then hands the rows Python appended for the invocation's ref to the same ports
// a TypeScript round uses (`afterPython`): a clean round certifies, and a closing row closes the PR
// for a redesign. It reads the ledger under the reviews lock Python shares and writes only the
// state store, after the lock is released. Its notes go to stderr, so stdout and rc stay Python's.
import { realpathSync } from "node:fs";

import { ledgerEntries } from "./ledger-read.ts";
import { certifyRound } from "./lineage-round.ts";
import { reviewOutcome } from "./outcome.ts";
import type { ReviewOptions } from "./outcome.ts";
import type { Row } from "./projection.ts";
import { closeForRedesign, closingRow } from "./redesign-close.ts";
import { sameRun } from "./resolutions.ts";
import { underReviewsLock } from "./reviews-lock.ts";
import type { ReviewsLock } from "./reviews-lock.ts";
import type { RoundLineage } from "./round-lineage.ts";
import { reviewRow } from "./row-types.ts";

/** The ref the invocation reviewed, as the checkout spells it, and its `--run-id` when given. */
export interface BridgeInvocation {
  readonly ref: string;
  readonly runId?: string;
}

export interface BridgePorts {
  /** The reviews lock, unless the production one (`nodeLocks`). */
  readonly locks?: ReviewsLock;
  /** The review options the invocation's rounds are judged under (`roundPolicy`). */
  readonly options: () => ReviewOptions;
  /** The lineage ports over the checkout, or undefined when lineage is off. */
  readonly lineage: RoundLineage | undefined;
}

const EVENTS = ["review-round", "self-review", "review-cap"];
const REVIEWS = new Set(["review-round", "self-review"]);
const note = (cause: string): string =>
  `lineage: rounds not bridged (${cause}); Python's round stands without cross-PR lineage`;

type Ranked = { readonly row: Row; readonly appended: boolean };

/** The mark: the ledger's next line position (0 when it is missing), or undefined when unreadable. */
export function beforePython(ledger: string): number | undefined {
  try {
    const entries = ledgerEntries(ledger, { events: EVENTS, strict: false });
    return (entries.at(-1)?.[0] ?? -1) + 1;
  } catch {
    return undefined;
  }
}

/** The ref's rows in ledger order, each marked when it was appended past `mark`, or why not. */
function refRows(ledger: string, mark: number, ref: string, locks?: ReviewsLock) {
  let real = ledger;
  try {
    real = realpathSync.native(ledger);
  } catch {
    // A ledger Python never created has no rows; the lock path is then the given one.
  }
  return underReviewsLock(real, locks, () =>
    ledgerEntries(ledger, { events: EVENTS, strict: false })
      .filter(([, raw]) => raw.get("ref") === ref)
      .map(([pos, raw]): Ranked => ({ row: reviewRow(raw), appended: pos >= mark })),
  );
}

/** The round `row` is in the ref's reviews before it: its run's place, else one past them. */
function roundOf(row: Row, earlier: readonly Row[]): number {
  const rounds = earlier.filter((review) => review.event === "review-round");
  const at = rounds.findIndex((review) => sameRun(review.run_id, row.run_id));
  return at < 0 ? rounds.length + 1 : at + 1;
}

function bridge(row: Row, earlier: readonly Row[], options: ReviewOptions, lineage: RoundLineage) {
  const { repo, ref } = row;
  if (typeof repo !== "string" || typeof ref !== "string") return;
  if (row.event === "review-round") {
    // Python's amend of a recorded run appends a row too; it never certifies again (r1 F1).
    const replayed = earlier.some((review) => sameRun(review.run_id, row.run_id));
    const outcome = reviewOutcome(row, roundOf(row, earlier), options);
    const rows = [...earlier, row].map((review, index) => [index, review] as const);
    const input = { repo, prRef: ref, row, outcome, replayed, rows, options };
    const certified = certifyRound(input, lineage.certify);
    if (certified.kind === "warning") lineage.warn(certified.message);
  }
  if (!closingRow(row)) return;
  const closed = closeForRedesign(
    { repo, prRef: ref, row, rows: [...earlier, row] },
    lineage.close,
  );
  if (closed !== undefined) lineage.warn(closed);
}

/**
 * Certifies and closes what Python appended past `mark` for the invocation: its ref's review rounds
 * of its run (any run without `--run-id`) and its closing `review-cap` rows, in ledger order. Rows
 * of another ref or run are left alone. It never throws.
 */
export function afterPython(
  ledger: string,
  mark: number | undefined,
  invocation: BridgeInvocation,
  ports: BridgePorts,
): void {
  const { lineage } = ports;
  if (lineage === undefined) return;
  let rows: Ranked[];
  let options: ReviewOptions;
  try {
    if (mark === undefined) return lineage.warn(note("the ledger could not be read before Python"));
    rows = refRows(ledger, mark, invocation.ref, ports.locks);
  } catch {
    return lineage.warn(note("the ledger cannot be read"));
  }
  try {
    options = ports.options();
  } catch {
    return lineage.warn(note("the review options cannot be read"));
  }
  const { runId } = invocation;
  for (const [index, { row, appended }] of rows.entries()) {
    const ours =
      row.event === "review-round"
        ? runId === undefined || sameRun(row.run_id, runId)
        : closingRow(row);
    if (!appended || !ours) continue;
    const earlier = rows
      .slice(0, index)
      .flatMap(({ row: review }) => (REVIEWS.has(String(review.event)) ? [review] : []));
    try {
      bridge(row, earlier, options, lineage);
    } catch {
      lineage.warn(note("a round's outcome cannot be judged"));
    }
  }
}
