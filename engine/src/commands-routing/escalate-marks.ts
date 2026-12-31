// The review cap advisories `escalate` prints, and the `ref_shadow` mark its rows then carry.
import { signal } from "../commands/board/friction-signal.ts";
import type { PyJson } from "../commands/landing/forge/py-json.ts";
import type { ReviewWrite } from "../commands/review/review-append.ts";
import type { SelectHold } from "./select-holds.ts";

type Row = Parameters<ReviewWrite>[0];

const mark = (current: string, shadow: string): PyJson =>
  new Map<string, PyJson>([
    ["reader", "cap"],
    ["current", current],
    ["shadow", shadow],
  ]);

/** One mark for each way the cap reader and the item's identity disagree, in ledger order. */
function capMarks({ capMarks: numbered = [], aliased, shadowed }: SelectHold): PyJson[] {
  const marks = numbered.map((current) => mark(current, "unresolved"));
  if (aliased === true) marks.push(mark("distinct", "same"));
  if (shadowed === true) marks.push(mark("distinct", "unresolved"));
  return marks;
}

/** `decorate` writes the marks last, right after the identity. */
export function marked(row: Row, review: SelectHold): Row {
  const marks = capMarks(review);
  if (marks.length === 0) return row;
  const out = new Map<string, unknown>(row instanceof Map ? row : Object.entries(row));
  return out.set("ref_shadow", marks) as unknown as Row;
}

export type Cap = { repo: string; ref: string; role: string; review: SelectHold };

/** The friction row of a spent cap. */
export const capRow = ({ repo, ref, role, review }: Cap, now: string): Row =>
  marked(
    signal("escalate", ["cap", "escalate", role], now, {
      repo,
      ref,
      component: "skill:agent-orchestration",
    }),
    review,
  );
