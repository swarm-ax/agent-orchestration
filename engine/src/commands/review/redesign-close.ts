// L1 of the P1-2 design (#617, CRA #1329 P1-2): a round that closes its PR for a redesign records
// the PR's lineage, so the redesign (v2) starts one deeper and carries what v1 certified. Only a
// merge closed a PR before, so a redesign started as a root and the v3 guard never saw it. The
// close seals the newest round's certified head (Q2, option b), so a redesign that follows a round
// with findings still carries the last clean code; with nothing certified it closes at its own head.
// The merge path is unchanged. Best-effort, as the merged closing is: a failure is a fixed note on
// stderr, the round stands, and lineage turned off says nothing.
import type { LineageMetrics } from "../../review-pack/lineage-section.ts";
import {
  certifiedHeads,
  isFullOid,
  listRecentPrLineage,
  pruneLineageIfDue,
  recordInferredLineage,
} from "../../state-store/entry.ts";
import { joined, lineageOff, quietOff, storeFailure } from "./lineage-round.ts";
import type { LineageWriter } from "./lineage-round.ts";
import type { Row } from "./projection.ts";

export interface RedesignPorts {
  /** Opens the v4 store; a degraded mode refuses, and a broken store throws. */
  readonly writer: () => LineageWriter;
  /** The production metrics of `base...head`; undefined for a changed path that is not UTF-8. */
  readonly metrics: (base: string, head: string) => LineageMetrics | undefined;
  readonly nowMs: () => number;
}

export interface RedesignClose {
  /** The closing row's own `repo` and `ref`, as `certifyRound` keys the certifications. */
  readonly repo: string;
  readonly prRef: string;
  /** The closing row. */
  readonly row: Row;
  /** The ref's reviews in ledger order, the closing row last. */
  readonly rows: readonly Row[];
}

/** A round's cap or CARB redesign decision, or a review-cap close-and-redesign row. */
export function closingRow(row: Row): boolean {
  if (row.event === "review-cap") return row.decision === "close-and-redesign";
  return (
    row.event === "review-round" &&
    (row.cap_decision === "close-and-redesign" || row.carb_decision === "redesign-required")
  );
}

const notRecorded = (cause: string): string =>
  `lineage: redesign close not recorded (${cause}); the round stands, and the redesign starts without this PR's lineage`;
const CLOSED =
  "lineage: redesign close skipped (the PR's lineage already closed at another head); the redesign builds on that closing";

type Stage = "open" | "read" | "range" | "clock" | "write";
// Fixed causes, never an error's text: git's and SQLite's diagnostics carry paths (#1604 R1).
const FAILED: Readonly<Record<Stage, string>> = {
  open: "the state store cannot be opened",
  read: "the state store read failed",
  range: "the git range failed",
  clock: "the clock failed",
  write: "the state store write failed",
};

type Range = { readonly base: string; readonly head: string };
const ranged = (row: Row): Range | undefined => {
  const { base, head } = row;
  return typeof base === "string" && base !== "" && isFullOid(head) ? { base, head } : undefined;
};

/**
 * Q2 (b): the newest round whose head the PR certified. Else the closing row's own range, or, for
 * a review-cap row (which has none), the newest round's.
 */
function closedRange(input: RedesignClose, certified: ReadonlySet<string>): Range | undefined {
  const rounds = [...input.rows].reverse().flatMap((review) => {
    const range = review.event === "review-round" ? ranged(review) : undefined;
    return range === undefined ? [] : [range];
  });
  return rounds.find((range) => certified.has(range.head)) ?? ranged(input.row) ?? rounds[0];
}

/**
 * Records the closing PR's lineage, sealing its certifications at the closed head and voiding the
 * rest. A PR whose lineage already closed at another head is skipped, so its key is never
 * reallocated (Q1); a replay at the same head writes nothing. Returns the line for stderr, if any;
 * it never throws.
 */
export function closeForRedesign(input: RedesignClose, ports: RedesignPorts): string | undefined {
  let access: LineageWriter | undefined;
  let stage: Stage = "open";
  try {
    access = ports.writer();
    if (!access.ok)
      return quietOff(access.reason) ? undefined : notRecorded(lineageOff(access.reason));
    const { store } = access;
    const { repo, prRef } = input;
    stage = "read";
    const range = closedRange(
      input,
      certifiedHeads(
        {
          db: store.db,
          path: store.path,
          read: (fn) => store.read(fn),
          close: () => store.close(),
        },
        repo,
        prRef,
      ),
    );
    if (range === undefined) return notRecorded("the closing has no range");
    stage = "range";
    const metrics = ports.metrics(range.base, range.head);
    if (metrics === undefined) return notRecorded("a changed path is not UTF-8");
    stage = "clock";
    const nowMs = ports.nowMs();
    stage = "write";
    const { prodFiles, allFiles, effectiveLoc } = metrics;
    const closing = { repo, prRef, prodFiles, allFiles, prodLoc: effectiveLoc, linkedIssues: [] };
    // The check and the closing share one write transaction, so no other closing slips between.
    const note = store.tx((db) => {
      const view = joined(store, db);
      const own = listRecentPrLineage(
        {
          db: view.db,
          path: view.path,
          read: (fn) => view.read(fn),
          close: () => view.close(),
        },
        repo,
        0,
      ).find((entry) => entry.prRef === prRef);
      if (own !== undefined && own.closedHeadSha !== range.head) return CLOSED;
      recordInferredLineage(view, { ...closing, closedHeadSha: range.head, nowMs });
      return undefined;
    });
    try {
      pruneLineageIfDue(store, nowMs);
    } catch {
      return note;
    }
    return note;
  } catch (error) {
    return notRecorded(
      stage === "range" || stage === "clock" ? FAILED[stage] : storeFailure(error, FAILED[stage]),
    );
  } finally {
    try {
      if (access?.ok === true) access.store.close();
    } catch {
      // The transaction has already committed or rolled back; the outcome above stands.
    }
  }
}
