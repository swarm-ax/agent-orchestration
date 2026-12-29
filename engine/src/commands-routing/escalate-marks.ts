// The review cap advisories `escalate` prints, and the `ref_shadow` marks its rows then carry.
import { signal } from "../commands/board/friction-signal.ts";
import type { PyJson } from "../commands/landing/forge/py-json.ts";
import type { ReviewWrite } from "../commands/review/review-append.ts";
import { requireResolvedCorrections, unscopedNumberedRow } from "./escalate-item.ts";
import type { Escalation } from "./escalate-step.ts";
import { selectHold, type HeldItem, type SelectHold } from "./select-holds.ts";
import type { SelectHost } from "./select-host.ts";
import type { RoutingEnv } from "./types.ts";

type Row = Parameters<ReviewWrite>[0];
type Item = HeldItem["item"];

/** What the review cap says of the item. */
export type Review = {
  hold?: string | undefined;
  /** The ref of the last round the cap counts, which Python names in the commands it prints. */
  recorded?: string | undefined;
  advisories: readonly string[];
  marks: readonly PyJson[];
};

const mark = (current: string, shadow: string): PyJson =>
  new Map<string, PyJson>([
    ["reader", "cap"],
    ["current", current],
    ["shadow", shadow],
  ]);

/** Watches the rounds the cap reads for a label such as `pr-41`, which no remote proves. Python
 * marks the first own round and the first foreign one, in ledger order, and prints the first of the
 * two marks that its round does not already record in the very words of the call. */
function watchLabel(item: Item, stamped: (row: Record<string, unknown>) => boolean) {
  const seen = new Map<string, boolean>();
  const elsewhere: Item["elsewhere"] = (row, selecting) => {
    const advised = item.elsewhere(row, selecting);
    const current = advised === undefined ? "same" : "distinct";
    if (row["event"] === "review-round" && advised !== false && !seen.has(current))
      seen.set(current, advised === undefined && stamped(row));
    return advised;
  };
  const review = ({ hold, recorded }: SelectHold, label: string): Review => {
    const said = [...seen].find(([, silent]) => !silent)?.[0];
    return {
      hold,
      recorded,
      advisories:
        said === undefined ? [] : [`advisory: ${label} (cap) current=${said} shadow=unresolved`],
      marks: Array.from(seen.keys(), (current) => mark(current, "unresolved")),
    };
  };
  return { item: { ...item, elsewhere }, review };
}

/** One mark for each way the cap reader and the item's identity disagree, in ledger order. */
function capReview(held: SelectHold): Review {
  const { hold, recorded, advisories, capMarks = [], aliased, shadowed } = held;
  const marks = capMarks.map((current) => mark(current, "unresolved"));
  if (aliased === true) marks.push(mark("distinct", "same"));
  if (shadowed === true) marks.push(mark("distinct", "unresolved"));
  return { hold, recorded, advisories, marks };
}

/** Review cap rows with legacy local labels name the same item as their stamped counterparts. */
export function escalationReviewHold(
  host: SelectHost,
  env: RoutingEnv,
  at: HeldItem,
  call: Escalation,
): Review {
  requireResolvedCorrections(host.rows);
  const unstamped = new Set<unknown>();
  const legacy = (row: (typeof host.rows)[number]) => {
    if (unscopedNumberedRow(row, at))
      return { ...row, repo: at.repo, ref: call.ref, ref_identity: at.item.identity };
    if (row.repo !== at.repo || row.ref !== call.read || row.ref_identity !== undefined) return row;
    const named = { ...row, ref_identity: at.item.identity };
    unstamped.add(named);
    return named;
  };
  const label =
    at.item.identity["external"] === undefined
      ? undefined
      : watchLabel(at.item, (row) => !unstamped.has(row));
  const held = selectHold(
    { ...call, ref: call.printed, adjudicated: true },
    { ...host, rows: host.rows.map(legacy), unranked: host.unranked.map(legacy) },
    env,
    label === undefined ? at : { ...at, item: label.item },
  );
  return label === undefined ? capReview(held) : label.review(held, call.advised);
}

/** Python writes the marks last, right after the identity. */
export function marked(row: Row, { marks }: Review): Row {
  if (marks.length === 0) return row;
  const out = new Map<string, unknown>(row instanceof Map ? row : Object.entries(row));
  return out.set("ref_shadow", marks) as unknown as Row;
}

export type Cap = { repo: string; ref: string; role: string; review: Review };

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
