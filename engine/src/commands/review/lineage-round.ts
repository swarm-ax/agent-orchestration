// Cross-PR lineage in a review round (#617, CRA audit P1-1; cases.md "Lineage wiring" LW1-LW7): the
// depth the PR's first round starts at, and the certified blobs of a clean round. The store, the
// observed blobs and the clock are injected ports. A failed read starts the PR as Python does (v1
// r1), and a failed write only warns: less carry-over, never a blocked round. What it prints names
// a fixed cause, never an error's text (the #1604 R1 design).
import type { DatabaseSync } from "node:sqlite";

import {
  listRecentPrLineage,
  recordCertifiedBlob,
  SchemaVersionError,
  sqliteCode,
} from "../../state-store/entry.ts";
import type {
  LineageStart,
  NoLineageReason,
  ObservedBlob,
  StateStore,
} from "../../state-store/entry.ts";

export type { LineageStart } from "../../state-store/entry.ts";
import type { PyObject } from "../landing/forge/py-json.ts";
import { hasFullCoverage } from "./coverage.ts";
import type { CoverageOptions } from "./coverage.ts";
import type { ReviewOptions, ReviewOutcome } from "./outcome.ts";
import { truthy } from "./projection.ts";
import type { Row } from "./projection.ts";
import { isCommitSha } from "./refs.ts";
import { openFindings, runKey } from "./resolutions.ts";
import type { Independence } from "./resolutions.ts";

const REPAIR =
  "the round stands and its blobs stay uncertified; check or rebuild the state store, and a later clean round certifies them";

// Fixed causes, never an error's or the store's text: git's and SQLite's diagnostics carry absolute
// paths and file names with line breaks or control bytes, and `String()` throws on some values.
const OFF = new Map<unknown, string>([
  ["daemon-disabled", "AO_NO_DAEMON=1 turns lineage off"],
  ["python-engine", "AO_ENGINE=python turns lineage off"],
  ["no-state-store", "no state store is configured"],
  ["state-store-outdated", "the state store predates the lineage tables"],
  ["state-store-unsupported", "the state store has a newer or unknown schema"],
  ["state-store-unavailable", "the state store cannot be opened"],
  ["state-store-error", "the state store failed"],
] satisfies [NoLineageReason, string][]);
/** Lineage turned off on purpose: the round certifies nothing and says nothing. */
const QUIET = new Set<unknown>(["daemon-disabled", "python-engine", "no-state-store"]);
/** True for a refusal that means lineage is off on purpose, so nothing is said. */
export const quietOff = (reason: unknown): boolean => QUIET.has(reason);

/** The fixed cause of a refusal; an unknown reason is "lineage is off". */
export const lineageOff = (reason: unknown): string => OFF.get(reason) ?? "lineage is off";

/** The one line that says the PR starts at v1 r1 without cross-PR lineage, and why. */
export const withoutLineage = (cause: string): string =>
  `lineage: v1 r1 without cross-PR lineage (${cause})`;

type Stage = "round" | "open" | "range" | "clock" | "write";
const FAILED: Readonly<Record<Stage, string>> = {
  round: "the round's reviews could not be read",
  open: "the state store cannot be opened",
  range: "the git range failed",
  clock: "the clock failed",
  write: "the state store write failed",
};

/** A store failure's fixed cause from the thrown value's class and SQLite code, else `stage`. */
export function storeFailure(error: unknown, stage: string): string {
  try {
    if (error instanceof SchemaVersionError) return "the state store has a newer or unknown schema";
    const code = sqliteCode(error);
    if (code === 5 || code === 6) return "the state store is locked"; // SQLITE_BUSY, SQLITE_LOCKED
  } catch {
    // A thrown Proxy or getter that throws in turn (#1604 R2): the stage names the failure.
  }
  return stage;
}

/** A store failure reads only the thrown value's class and SQLite code; any other is its stage. */
function failure(stage: Stage, error: unknown): string {
  return stage === "open" || stage === "write" ? storeFailure(error, FAILED[stage]) : FAILED[stage];
}

/** LW1: an inherited lineage (v2 on) starts the first round at its depth; a root or none keeps the row. */
export function seededRound(row: Row, start: LineageStart | undefined): Row {
  return start?.status === "lineage" && start.depth >= 1
    ? { ...row, lineage_depth: start.depth }
    : row;
}

/** LW2: why the PR starts at v1 r1 without cross-PR lineage, reported once and never recorded. */
export function lineageNotice(start: LineageStart | undefined): string | undefined {
  return start?.status === "no-lineage" ? withoutLineage(lineageOff(start.reason)) : undefined;
}

/** The v4 store opened for writing, or why cross-PR lineage is off (AO_NO_DAEMON=1, no store). */
export type LineageWriter =
  | { readonly ok: true; readonly store: StateStore }
  | { readonly ok: false; readonly reason: string; readonly detail: string };

export interface CertifyPorts {
  /** Opens the store; a degraded mode refuses, and a broken store throws. */
  readonly writer: () => LineageWriter;
  /** `observeBlobs` over `base...head`: the production paths at head, with deps fingerprints;
   *  undefined when a changed path is not UTF-8. */
  readonly observe: (base: string, head: string) => readonly ObservedBlob[] | undefined;
  readonly nowMs: () => number;
  /** The independence the ref's resolutions are judged under (`Independence`); absent or undefined,
   *  no review resolves an earlier round's findings or verifies its unexecuted items. */
  readonly independence?: (input: CertifyInput) => Independence | undefined;
}

export interface CertifyInput {
  readonly repo: string;
  readonly prRef: string;
  /** The recorded round. */
  readonly row: Row;
  /** `_review_outcome` of the recorded round. */
  readonly outcome: ReviewOutcome;
  /** The turn repeats a recorded run ID. */
  readonly replayed: boolean;
  /** The ref's reviews in ledger order with their indexes, the recorded round last. */
  readonly rows: readonly (readonly [unknown, Row])[];
  /** The review options the outcomes of `rows` are judged under. */
  readonly options: ReviewOptions;
  readonly coverage?: CoverageOptions;
}

export type Certification =
  | { readonly kind: "skipped"; readonly why: string }
  | { readonly kind: "certified"; readonly paths: readonly string[] }
  | { readonly kind: "warning"; readonly message: string };

/**
 * The run keys `_review_author_runs` could name, as a superset: the `run_id` and `worker_run` of
 * every self-review and of every complete or select row whose `_entry_role` is implementer or
 * orchestrator (a role other than reviewer or unknown), whatever repository or ref it names.
 * Keep the Map type: as `{ get: (key) => unknown }` the compiled binary throws on the call.
 */
export function authorKeys(raw: PyObject): string[] {
  const role = raw.get("role");
  const reviewer = typeof role === "string" && (role === "reviewer" || role === "unknown");
  if (raw.get("event") !== "self-review" && reviewer) return [];
  return ["run_id", "worker_run"].flatMap((field) => runKey(raw.get(field)) ?? []);
}

/** Whether the review names the identity that only the catalog judges. */
const identified = (row: Row): boolean =>
  typeof row.implementer === "string" && typeof row.model === "string";

/** A1b: whether the review is one land-check counts nothing from: a run that resolves nothing (an
 *  author's or a disqualified round's), or, without the independence port, an identity. */
function uncounted(row: Row, independence?: Independence): boolean {
  if (independence === undefined) return identified(row);
  const key = runKey(row.run_id);
  return key !== undefined && independence.authors.has(key);
}

/** A1b: the round itself counts nothing. */
function unjudgedRun(row: Row, independence?: Independence): string | undefined {
  if (!uncounted(row, independence)) return undefined;
  return independence === undefined
    ? "an identity without its catalog"
    : "a disqualified or author's run";
}

/**
 * a1b-r1 F1: the ref's reviews as `_has_full_coverage` reads them after land-check marks each
 * `_implementer_run`: an uncounted review covers no range, so a delta from it covers nothing either.
 */
function counted(rows: CertifyInput["rows"], independence?: Independence) {
  return rows.map(([index, review]) =>
    uncounted(review, independence)
      ? ([index, { ...review, _implementer_run: true }] as const)
      : ([index, review] as const),
  );
}

/**
 * LW5: why the round certifies nothing, or undefined when it certifies (LW4, CRA #1329 P1-1). It
 * throws when it cannot judge a round of the ref.
 */
export function uncertified(input: CertifyInput, independence?: Independence): string | undefined {
  const { row } = input;
  if (input.replayed) return "a replayed run ID";
  if (row.event !== "review-round") return "not a review round";
  if (truthy(row.cap_decision)) return "a cap decision";
  if (input.outcome !== "clean") return "findings";
  // Python's land-check takes no round that lists unexecuted items, whatever their value.
  if (Object.hasOwn(row, "unexecuted")) return "unexecuted items";
  if (row.dirty !== false) return "a dirty tree";
  if (typeof row.head !== "string" || !isCommitSha(row.head)) return "a short head";
  if (typeof row.base !== "string" || row.base === "") return "no base";
  const reviews = input.rows.map(([, review]) => review);
  if (openFindings(reviews, input.options, independence).length > 0)
    return "an earlier round's open findings";
  const unjudged = unjudgedRun(row, independence);
  if (unjudged !== undefined) return unjudged;
  return hasFullCoverage(
    counted(input.rows, independence),
    row.base,
    row.head,
    input.coverage ?? {},
  )
    ? undefined
    : "partial coverage";
}

/** The store as seen inside its own transaction, so each record joins it. */
export function joined(store: StateStore, db: DatabaseSync): StateStore {
  return {
    db,
    path: store.path,
    read: (fn) => fn(db),
    tx: (fn) => fn(db),
    close: () => undefined,
  };
}

/**
 * The round's blobs as pending certifications at its head, in one store transaction, or "closed"
 * when the PR's lineage closed first: its closing sealed or voided them, and a late write must not
 * reopen them (l2-r1 F3).
 */
function record(input: CertifyInput, ports: CertifyPorts, store: StateStore, at: { stage: Stage }) {
  const { base, head } = input.row as { base: string; head: string };
  at.stage = "range";
  const blobs = ports.observe(base, head);
  if (blobs === undefined) return undefined;
  at.stage = "clock";
  const createdAtMs = ports.nowMs();
  at.stage = "write";
  const { repo, prRef } = input;
  const closed = store.tx((db) => {
    const view = joined(store, db);
    if (
      listRecentPrLineage(
        {
          db: view.db,
          path: view.path,
          read: (fn) => view.read(fn),
          close: () => view.close(),
        },
        repo,
        0,
      ).some((entry) => entry.prRef === prRef)
    )
      return true;
    for (const blob of blobs)
      recordCertifiedBlob(view, { repo, prRef, ...blob, verifiedHeadSha: head, createdAtMs });
    return false;
  });
  return closed ? "closed" : blobs.map((blob) => blob.path);
}

const warning = (cause: string): Certification => ({
  kind: "warning",
  message: `certified blobs not recorded (${cause}); ${REPAIR}`,
});

/**
 * LW4-LW6: a clean, clean-tree, fully covered round at a full head, with no unexecuted items and no
 * earlier round's findings left open, records each observed blob as pending until the PR's closing
 * seals or voids it. Lineage turned off skips; any failure, a broken store's refusal included, warns
 * once with its fixed cause. It never throws.
 */
export function certifyRound(input: CertifyInput, ports: CertifyPorts): Certification {
  let access: LineageWriter | undefined;
  const at: { stage: Stage } = { stage: "round" };
  try {
    const why = uncertified(input, ports.independence?.(input));
    if (why !== undefined) return { kind: "skipped", why };
    at.stage = "open";
    access = ports.writer();
    if (!access.ok) {
      const cause = lineageOff(access.reason);
      return QUIET.has(access.reason) ? { kind: "skipped", why: cause } : warning(cause);
    }
    const paths = record(input, ports, access.store, at);
    if (paths === "closed") return { kind: "skipped", why: "a closed lineage" };
    return paths === undefined
      ? warning("a changed path is not UTF-8")
      : { kind: "certified", paths };
  } catch (error) {
    return warning(failure(at.stage, error));
  } finally {
    try {
      if (access?.ok === true) access.store.close();
    } catch {
      // The transaction has already committed or rolled back; the outcome above stands.
    }
  }
}
