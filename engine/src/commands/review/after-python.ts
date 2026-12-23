// L2 of the P1-2/P2-1 design (#617, CRA #1329 P2-1): the lineage of a round Python recorded. Every
// real independent round carries the reviewer identity, so TypeScript defers it and Python records
// it, and Python writes no lineage. The router marks the ledger before it runs Python
// (`beforePython`), then hands the rows Python appended for the invocation's ref to the same ports
// a TypeScript round uses (`afterPython`): a clean round certifies, and a closing row closes the PR
// for a redesign. It reads the ledger under the reviews lock Python shares and writes only the
// state store, after the lock is released. Its notes go to stderr, so stdout and rc stay Python's.
// It fails closed (l2-r1): an author's run never certifies, nor does a round that records an
// identity until A1 ports `disqualified_runs` (so the blob carry of identity rounds waits for A1,
// while their closes still record the PR's lineage for P1-2), nor a ref another repository records.
// A torn or malformed ledger line stops it, as it stops Python's validated reader (l2-r2 F7).
// The review options are read only when a round could certify (L3): without them, that round says
// so once and certifies nothing, and Python's closing rows still close the PR.
import { realpathSync } from "node:fs";

import { ledgerEntries, MalformedRowError } from "./ledger-read.ts";
import { certifyRound, uncertified } from "./lineage-round.ts";
import { reviewOutcome } from "./outcome.ts";
import type { ReviewOptions } from "./outcome.ts";
import type { Row } from "./projection.ts";
import { closeForRedesign, closingRow } from "./redesign-close.ts";
import { runKey, sameRun } from "./resolutions.ts";
import { boundedLock, ReviewsLockBusy, underReviewsLock } from "./reviews-lock.ts";
import type { ReviewsLock } from "./reviews-lock.ts";
import type { RoundLineage } from "./round-lineage.ts";
import { reviewRow } from "./row-types.ts";

/**
 * The repository and ref the invocation reviewed, as Python records them (`_log_repo`, the checkout's
 * ref spelling), and its `--run-id`: without one, no round certifies (l2-r1 F5).
 */
export interface BridgeInvocation {
  readonly repo: string;
  readonly ref: string;
  readonly runId?: string;
}

export interface BridgePorts {
  /** The reviews lock, unless the production one: `nodeLocks` waiting at most 5 s (l2-r1 F4). */
  readonly locks?: ReviewsLock;
  /** The review options the invocation's rounds are judged under (`roundPolicy`), once ported. */
  readonly options?: () => ReviewOptions;
  /** The lineage ports over the checkout, or undefined when lineage is off. */
  readonly lineage: RoundLineage | undefined;
}

const EVENTS = ["review-round", "self-review", "review-cap", "complete", "select"];
const REVIEWS = new Set(["review-round", "self-review"]);
const LOCK_SECONDS = 5;
const note = (cause: string): string =>
  `lineage: rounds not bridged (${cause}); Python's round stands without cross-PR lineage`;
const unjudged = (cause: string): string =>
  `lineage: round not certified (${cause}); Python's round stands without its certified blobs`;
const HELD = unjudged("another repository records rounds of this ref");

type Ranked = { readonly row: Row; readonly appended: boolean };
/** The invocation's rows; every author run in the ledger; whether another repo records the ref. */
type Read = { readonly rows: Ranked[]; readonly authors: Set<string>; readonly elsewhere: boolean };
type Judged = {
  readonly authors: Set<string>;
  readonly elsewhere: boolean;
  readonly said: Set<string>;
  /** The options, read once; undefined (and one note) when they are not ported or unreadable. */
  readonly options: () => ReviewOptions | undefined;
};

/** The mark: the ledger's next line position (0 when it is missing), or undefined when unreadable. */
export function beforePython(ledger: string): number | undefined {
  try {
    const entries = ledgerEntries(ledger, { events: EVENTS, strict: false });
    return (entries.at(-1)?.[0] ?? -1) + 1;
  } catch {
    return undefined;
  }
}

/**
 * The run keys `_review_author_runs` could name, as a superset: the `run_id` and `worker_run` of
 * every self-review and of every complete or select row whose `_entry_role` is implementer or
 * orchestrator (a role other than reviewer or unknown), whatever repository or ref it names.
 */
function authorKeys(raw: { get: (key: string) => unknown }): string[] {
  const role = raw.get("role");
  const reviewer = typeof role === "string" && (role === "reviewer" || role === "unknown");
  if (raw.get("event") !== "self-review" && reviewer) return [];
  return ["run_id", "worker_run"].flatMap((field) => runKey(raw.get(field)) ?? []);
}

/** The invocation's rows in ledger order, each marked when appended past `mark`, and its authors. */
function bridgeRows(
  ledger: string,
  mark: number,
  invocation: BridgeInvocation,
  locks?: ReviewsLock,
) {
  let real = ledger;
  try {
    real = realpathSync.native(ledger);
  } catch {
    // A ledger Python never created has no rows; the lock path is then the given one.
  }
  return underReviewsLock(real, locks ?? boundedLock(LOCK_SECONDS), (): Read => {
    const [rows, authors] = [[] as Ranked[], new Set<string>()];
    let elsewhere = false;
    // l2-r2 F7: `validate` rejects a line that is neither blank nor a JSON object, as
    // `_review_rows(..., strict=True, validate=True)` does; the lax read would skip it.
    const read = { events: EVENTS, strict: false, validate: true };
    for (const [pos, raw] of ledgerEntries(ledger, read)) {
      const event = raw.get("event");
      if (event !== "review-cap" && event !== "review-round")
        for (const key of authorKeys(raw)) authors.add(key);
      if (event === "complete" || event === "select" || raw.get("ref") !== invocation.ref) continue;
      if (raw.get("repo") === invocation.repo)
        rows.push({ row: reviewRow(raw), appended: pos >= mark });
      else elsewhere = true;
    }
    return { rows, authors, elsewhere };
  });
}

/** Certifies a review round, unless an author ran it or it records an identity (l2-r1 F1). */
function certify(row: Row, earlier: readonly Row[], lineage: RoundLineage, judged: Judged) {
  const { repo, ref } = row;
  // l2-r1 F1: Python's `_implementer_run` never counts as a review, and an identity's independence
  // needs the model catalog (A1). F2: rows of another repository may be this ref's under an alias.
  const author = judged.authors.has(runKey(row.run_id) ?? "");
  const identity = typeof row.implementer === "string" && typeof row.model === "string";
  const options = author || identity ? undefined : judged.options();
  if (typeof repo !== "string" || typeof ref !== "string" || options === undefined) return;
  // Python's amend of a recorded run appends a row too; it never certifies again (r1 F1).
  const replayed = earlier.some((review) => sameRun(review.run_id, row.run_id));
  // A new run is one past the ref's rounds. The number only moves the cap, which never makes a
  // round clean, and a replayed run certifies nothing.
  const n = earlier.filter((review) => review.event === "review-round").length + 1;
  const outcome = reviewOutcome(row, n, options);
  const rows = [...earlier, row].map((review, index) => [index, review] as const);
  const input = { repo, prRef: ref, row, outcome, replayed, rows, options };
  if (!judged.elsewhere) {
    const certified = certifyRound(input, lineage.certify);
    if (certified.kind === "warning") lineage.warn(certified.message);
  } else if (uncertified(input, lineage.certify.independence?.(input)) === undefined)
    judged.said.add(HELD);
}

function bridge(row: Row, earlier: readonly Row[], lineage: RoundLineage, judged: Judged) {
  const { repo, ref } = row;
  if (typeof repo !== "string" || typeof ref !== "string") return;
  if (row.event === "review-round") certify(row, earlier, lineage, judged);
  if (!closingRow(row)) return;
  const closed = closeForRedesign(
    { repo, prRef: ref, row, rows: [...earlier, row] },
    lineage.close,
  );
  if (closed !== undefined) lineage.warn(closed);
}

/**
 * Certifies and closes what Python appended past `mark` for the invocation: its repository's and
 * ref's review rounds of its run and its closing `review-cap` rows, in ledger order. Rows of another
 * repository, ref or run are left alone. It never throws.
 */
export function afterPython(
  ledger: string,
  mark: number | undefined,
  invocation: BridgeInvocation,
  ports: BridgePorts,
): void {
  const { lineage } = ports;
  if (lineage === undefined) return;
  let found: Read;
  try {
    if (mark === undefined) return lineage.warn(note("the ledger could not be read before Python"));
    found = bridgeRows(ledger, mark, invocation, ports.locks);
  } catch (error) {
    const cause =
      error instanceof ReviewsLockBusy
        ? "the reviews lock stayed busy"
        : error instanceof MalformedRowError
          ? "a ledger line is malformed"
          : "the ledger cannot be read";
    return lineage.warn(note(cause));
  }
  const { runId } = invocation;
  const { rows } = found;
  const said = new Set<string>();
  let read: { options?: ReviewOptions } | undefined;
  const options = () => {
    if (read !== undefined) return read.options;
    read = {};
    if (ports.options === undefined) said.add(unjudged("the review options are not ported"));
    else
      try {
        read = { options: ports.options() };
      } catch {
        said.add(unjudged("the review options cannot be read"));
      }
    return read.options;
  };
  const judged: Judged = { ...found, said, options };
  for (const [index, { row, appended }] of rows.entries()) {
    const ours =
      row.event === "review-round"
        ? runId !== undefined && sameRun(row.run_id, runId)
        : closingRow(row);
    if (!appended || !ours) continue;
    const earlier = rows
      .slice(0, index)
      .flatMap(({ row: review }) => (REVIEWS.has(String(review.event)) ? [review] : []));
    try {
      bridge(row, earlier, lineage, judged);
    } catch {
      lineage.warn(note("a round's outcome cannot be judged"));
    }
  }
  for (const line of judged.said) lineage.warn(line);
}
