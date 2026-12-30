// D5 for a merged queue receipt (`--status` F12.5, the reconcile F13): the newest review round
// land-check accepts at the receipt's head closes the PR, under that round's own keys. Python has
// no counterpart, so a ref only Python could key (Unicode case folding) is not accepted, and every
// way the lineage stays unrecorded is a fixed note (#1604 R1).
import { Defer } from "../../review/report-text.ts";
import { forgeRef } from "../forge-item.ts";
import type { ForgeItem } from "../forge-item.ts";
import type { LineageRecorder, MergedClosing } from "../ports.ts";
import { canonicalLinkedIssues } from "./adapter-call.ts";
import { COMMIT_SHA } from "./markers.ts";
import { closingKeys, lineageNote } from "./merged-lineage.ts";
import type { PyJson, PyObject } from "./py-json.ts";
import { landingRefKey } from "./ref-key.ts";
import { INSPECT } from "./worktree-advice.ts";

type Row = Readonly<Record<string, unknown>>;

export interface ClosingPorts {
  readonly disabled?: boolean;
  /** The review ledger's rows under land-check's `_log_repo`; throws when it cannot be read. */
  readonly reviewRows: () => readonly Row[];
  readonly recorder: LineageRecorder;
}

/** The rows whose ref keys to the item, as land-check's evidence; a ref only Python keys is not. */
function accepted(rows: readonly Row[], item: ForgeItem, issues: readonly string[]): Row[] {
  const key = landingRefKey(item, issues);
  const named = forgeRef(item);
  return rows.filter((row) => {
    try {
      return key(row["ref"]) === named;
    } catch (error) {
      if (error instanceof Defer) return false;
      throw error;
    }
  });
}

/** The closing for the receipt, or the fixed note why there is none. */
function receiptClosing(
  ports: ClosingPorts,
  item: ForgeItem,
  saved: PyObject,
): MergedClosing | string {
  const [base, head, raw] = [saved.get("base"), saved.get("head"), saved.get("linked_issues")];
  if (typeof base !== "string" || !COMMIT_SHA.test(base) || typeof head !== "string")
    return lineageNote("the receipt names no reviewed range");
  const linkedIssues = Array.isArray(raw) ? raw.filter((ref) => typeof ref === "string") : [];
  let rows: Row[];
  try {
    rows = accepted(ports.reviewRows(), item, linkedIssues);
  } catch {
    return lineageNote("the review ledger cannot be read");
  }
  const keys = closingKeys(rows, head);
  if (keys === undefined) return lineageNote("no accepted review round at the merged head");
  return { ...keys, base, head, linkedIssues };
}

/** The advice after the merge: the merge stands, so a failure is the inspect hint, never an error. */
export function adviceAfterMerge(read: () => string): string {
  try {
    return read();
  } catch {
    return INSPECT;
  }
}

/** Records the merged receipt's lineage, or prints the note why not; it never throws. */
export function closeLineage(
  ports: ClosingPorts,
  item: ForgeItem,
  saved: PyObject,
  out: (line: string) => void,
): void {
  if (ports.disabled === true) return;
  const closing = receiptClosing(ports, item, saved);
  const note = typeof closing === "string" ? closing : ports.recorder.record(closing);
  if (note !== undefined) out(note);
}

/** The closing of a direct merge, which saved no receipt: over the reviewed range, as a receipt
 * merge records it. The merge stands, so it never throws. */
export function closeDirectMerge(
  ports: ClosingPorts | undefined,
  item: ForgeItem | undefined,
  range: {
    readonly base: string | undefined;
    readonly head: string;
    readonly linked: PyJson | undefined;
  },
  out: (line: string) => void,
): void {
  if (ports === undefined || item === undefined) return;
  try {
    const linked = canonicalLinkedIssues(range.linked).map((ref): PyJson => ref);
    const saved = new Map<string, PyJson>([
      ["base", range.base ?? null],
      ["head", range.head],
      ["linked_issues", linked],
    ]);
    closeLineage(ports, item, saved, out);
  } catch {
    out(lineageNote("the closing failed"));
  }
}
