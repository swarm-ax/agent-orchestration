// What `_quality_item_owners` reads from one plan: its owning thread, repo and item labels.
import { pyStrip } from "../../commands-plans/types.ts";
import { utf8 } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { planBytes } from "../../supervision/plans.ts";
import { owningThread } from "./pause-targets.ts";
import { forgeHits, planRepo } from "./plan-fields.ts";
import { scanPlanText } from "./plan-text.ts";
import { readPauseSnapshot, type PauseSnapshot } from "./records.ts";
import { itemsLayout, unescape } from "./table.ts";

export { forgeRepo } from "./plan-fields.ts";
export { planSlugs } from "../../supervision/plans.ts";

// `RUN_ID` without the slash `_usage_item_label` rejects.
const LABEL = pythonRegex(String.raw`^[A-Za-z0-9._:-]+\Z`);

type OwnedItem = {
  /** The ID and, for a ref naming no forge issue, the label usage rows carry. */
  labels: string[];
  /** Each single forge issue of the ref: the repo it names, if any, and its number. */
  issues: { named: string | undefined; number: string }[];
};
type OwnedPlan = {
  thread: string;
  /** The plan's forge repo, else `board.default_repo`. */
  repo: string | undefined;
  snapshotRepo: string | undefined;
  items: OwnedItem[];
};

function itemOf(id: string, ref: string): OwnedItem {
  const hits = forgeHits(ref);
  const label = pyStrip(ref);
  return {
    labels: hits.length === 0 ? [id, LABEL.test(label) ? label : id] : [id],
    issues: hits
      .filter((hit) => hit[4] === undefined)
      .map((hit) => ({ named: hit[1] ?? hit[2], number: hit[3] ?? "" })),
  };
}

/** Undefined when the plan names no owner. A plan or snapshot Python would skip or reject defers. */
export function ownedPlan(
  path: string,
  listedSnapshot: boolean,
  maxChars: number,
  defaultRepo: string | undefined,
): OwnedPlan | undefined {
  const read = planBytes(path, path);
  if (!("bytes" in read)) throw new Error("unread plan");
  const plan = scanPlanText(utf8.decode(read.bytes));
  if (plan.span === undefined) return undefined;
  const snapshot: PauseSnapshot = listedSnapshot
    ? readPauseSnapshot(path)
    : { repo: undefined, ownerThread: undefined, threads: new Map() };
  const thread = owningThread(plan, snapshot, maxChars);
  if (thread === undefined) return undefined;
  const layout = itemsLayout(plan, true);
  const column = layout?.columns.get("ref") ?? -1;
  return {
    thread,
    repo: planRepo(plan, defaultRepo),
    snapshotRepo: snapshot.repo,
    items: (layout?.rows ?? []).map((row) => itemOf(row.id, unescape(row.cells[column] ?? ""))),
  };
}
