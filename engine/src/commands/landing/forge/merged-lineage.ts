// D5 (cases.md): when land-check confirms `merged at {sha}` for a receipt, it records the PR's
// lineage through `recordInferredLineage` (TS only; Python writes no lineage). The keys are the
// review round's own `repo` and `ref`, as `certifyRound` stores its pending certifications, so the
// closing seals them. Recording is best-effort (CRA #1329 P1-1): a failure is a note, the merge stands.
import { hermeticRange } from "../../../review-pack/hermetic-git.ts";
import type { GitContext } from "../../../review-pack/hermetic-git.ts";
import { collectMetrics } from "../../../review-pack/lineage-section.ts";
import type { LineageMetrics } from "../../../review-pack/lineage-section.ts";
import { recordInferredLineage } from "../../../state-store/entry.ts";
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

const note = (cause: string) =>
  `note: PR lineage not recorded (${cause}); the merge stands; a follow-up PR starts without this lineage`;

function record(closing: MergedClosing, ports: MergedLineagePorts): string | undefined {
  let access: LineageWriter | undefined;
  try {
    access = ports.writer();
    if (!access.ok) return note(`${access.reason}: ${access.detail}`);
    const metrics = ports.metrics(closing.base, closing.head);
    if (metrics === undefined) return note("a changed path that is not UTF-8");
    const { repo, prRef, head, linkedIssues } = closing;
    const { prodFiles, allFiles, effectiveLoc } = metrics;
    const nowMs = ports.nowMs();
    // review-pack's start compares this PR's effective LOC with the parent's recorded one.
    const input = { repo, prRef, prodFiles, allFiles, prodLoc: effectiveLoc, linkedIssues };
    recordInferredLineage(access.store, { ...input, closedHeadSha: head, nowMs });
    return undefined;
  } catch (error) {
    return note(error instanceof Error ? error.message : String(error));
  } finally {
    if (access?.ok === true) {
      try {
        access.store.close();
      } catch {
        // The transaction has already committed or rolled back; the lineage above stands.
      }
    }
  }
}

/** The `LineageRecorder` over the store, the checkout's range metrics and the clock. */
export const mergedLineage = (ports: MergedLineagePorts): LineageRecorder => ({
  record: (closing) => record(closing, ports),
});
