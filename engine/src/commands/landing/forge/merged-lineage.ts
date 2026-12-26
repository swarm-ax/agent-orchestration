// D5 (cases.md): when land-check confirms `merged at {sha}` for a receipt, it records the PR's
// lineage through `recordInferredLineage` (TS only; Python writes no lineage). The keys are the
// review round's own `repo` and `ref`, as `certifyRound` stores its pending certifications, so the
// closing seals them. Recording is best-effort (CRA #1329 P1-1): a failure is a note, the merge stands.
import { hermeticRange } from "../../../review-pack/hermetic-git.ts";
import type { GitContext } from "../../../review-pack/hermetic-git.ts";
import { collectMetrics } from "../../../review-pack/lineage-section.ts";
import type { LineageMetrics } from "../../../review-pack/lineage-section.ts";
import {
  isFullOid,
  recordInferredLineage,
  SchemaVersionError,
  sqliteCode,
} from "../../../state-store/entry.ts";
import type { NoLineageReason } from "../../../state-store/entry.ts";
import type { LineageWriter } from "../../review/lineage-round.ts";
import type { LineageRecorder, MergedClosing } from "../ports.ts";

export interface MergedLineagePorts {
  /** Opens the v4 store; a degraded mode refuses, and a broken store throws. */
  readonly writer: () => LineageWriter;
  /** The production metrics of `base...head`; undefined for a changed path that is not UTF-8. */
  readonly metrics: (base: string, head: string) => LineageMetrics | undefined;
  readonly nowMs: () => number;
}

/** `base...head` in the checkout, counted as review-pack counts a pack's range. */
export const rangeMetrics =
  (context: GitContext) =>
  (base: string, head: string): LineageMetrics | undefined =>
    collectMetrics(hermeticRange(base, head, context));

/** The newest review round at the merged head among the rows land-check accepted as evidence. */
export function closingKeys(
  rows: readonly Readonly<Record<string, unknown>>[],
  head: string,
): { readonly repo: string; readonly prRef: string } | undefined {
  for (const row of [...rows].reverse()) {
    const { event, repo, ref } = row;
    if (event !== "review-round" || row.head !== head) continue;
    if (typeof repo === "string" && repo !== "" && typeof ref === "string" && ref !== "")
      return { repo, prRef: ref };
  }
  return undefined;
}

/** The note printed when the lineage is not recorded, naming a fixed cause. */
export const lineageNote = (cause: string): string =>
  `note: PR lineage not recorded (${cause}); the merge stands; a follow-up PR starts without this lineage`;

// The note names one of these fixed causes, never an error's text: git's and the store's
// diagnostics carry absolute paths and file names with line breaks or control bytes (#1604 R1).
const OFF = new Map<string, string>([
  ["daemon-disabled", "AO_NO_DAEMON=1 turns lineage off"],
  ["python-engine", "AO_ENGINE=python turns lineage off"],
  ["no-state-store", "no state store is configured"],
  ["state-store-outdated", "the state store predates the lineage tables"],
  ["state-store-unsupported", "the state store has a newer or unknown schema"],
  ["state-store-unavailable", "the state store cannot be opened"],
  ["state-store-error", "the state store failed"],
] satisfies [NoLineageReason, string][]);
OFF.set("state-store-locked", "the state store is locked");

type Stage = "closing" | "open" | "range" | "clock" | "write";
const FAILED: Readonly<Record<Stage, string>> = {
  closing: "the merged closing cannot be read",
  open: "the state store cannot be opened",
  range: "the git range failed",
  clock: "the clock failed",
  write: "the state store write failed",
};

/** A store failure reads only the thrown value's type and SQLite code; any other is its stage. */
function causeOf(stage: Stage, error: unknown): string {
  if (stage === "closing" || stage === "range" || stage === "clock") return FAILED[stage];
  try {
    if (error instanceof SchemaVersionError) return "the state store has a newer or unknown schema";
    const code = sqliteCode(error);
    if (code === 5 || code === 6) return "the state store is locked"; // SQLITE_BUSY, SQLITE_LOCKED
  } catch {
    // A thrown Proxy or getter that throws in turn (#1604 R2): the stage names the failure.
  }
  return FAILED[stage];
}

function record(closing: MergedClosing, ports: MergedLineagePorts): string | undefined {
  let access: LineageWriter | undefined;
  let stage: Stage = "closing";
  try {
    // A field that throws is a note too (#1604 R4): the merge already happened.
    const { repo, prRef, base, head, linkedIssues } = closing;
    if (!isFullOid(head)) return lineageNote("the merged head is not a full object id");
    stage = "open";
    access = ports.writer();
    if (!access.ok) return lineageNote(OFF.get(access.reason) ?? "lineage is off");
    stage = "range";
    const metrics = ports.metrics(base, head);
    if (metrics === undefined) return lineageNote("a changed path is not UTF-8");
    const { prodFiles, allFiles, effectiveLoc } = metrics;
    stage = "clock";
    const nowMs = ports.nowMs();
    stage = "write";
    // review-pack's start compares this PR's effective LOC with the parent's recorded one.
    const input = { repo, prRef, prodFiles, allFiles, prodLoc: effectiveLoc, linkedIssues };
    recordInferredLineage(access.store, { ...input, closedHeadSha: head, nowMs });
    return undefined;
  } catch (error) {
    return lineageNote(causeOf(stage, error));
  } finally {
    try {
      if (access?.ok === true) access.store.close();
    } catch {
      // The transaction has already committed or rolled back; the outcome above stands.
    }
  }
}

/** The `LineageRecorder` over the store, the checkout's range metrics and the clock. */
export const mergedLineage = (ports: MergedLineagePorts): LineageRecorder => ({
  record: (closing) => record(closing, ports),
});
