// The plan side of the single snapshot tick (`tick-single.ts`): its Items, holds and ready key.
import { createHash } from "node:crypto";
import { statSync } from "node:fs";

import { graphRows, heights, project, type GraphRow } from "../plans/item-graph.ts";
import { viewPlan } from "../plans/plan-file.ts";
import { held, holdOf, itemHolds, threadsOf, type Records } from "../plans/records.ts";
import { isClosed, itemsLayout, stateKind } from "../plans/table.ts";
import { deferNow } from "../selection/types.ts";
import { absent } from "./sandbox.ts";
import type { TickHost } from "./state.ts";
import { PLAIN, type Snapshot } from "./tick-single-inputs.ts";

// The plan staleness age this port is sure is not reached.
const FRESH_MS = 3_600_000;

export type OpenPlan = { rows: GraphRow[]; records: Records; holds: string[] };

/** The open plan's Items, with no whole-plan hold and no hold that touches a snapshot thread. */
export function openPlan(path: string, host: TickHost, snap: Snapshot): OpenPlan {
  const file = viewPlan(path);
  if (file.span === undefined || isClosed(file)) return deferNow("plan needs Python");
  const layout = itemsLayout(file);
  if (layout === undefined || !layout.columns.has("id") || layout.rows.some((row) => !row.wide))
    return deferNow("unsupported Items table");
  const rows = graphRows(layout);
  project(rows, host.assets?.board.folded);
  const records = itemHolds(file, layout);
  if (records.has("plan")) deferNow("a paused plan needs Python");
  const ids = new Set(rows.map((row) => row.id));
  const touched = snap.threads.some((t) => !ids.has(t.ref) || held(records, t.ref));
  const threads = threadsOf(layout);
  const known = new Set(snap.threads.map((t) => t.id));
  for (const row of layout.rows) {
    const cell = threads(row);
    // A thread outside the snapshot owner may own a child plan.
    if (cell.some((id) => id !== snap.owner)) deferNow("child health needs Python");
    if (held(records, row.id) && cell.some((id) => known.has(id)))
      deferNow("a held thread needs Python");
  }
  if (touched) deferNow("a held or unlisted thread ref needs Python");
  if (Date.now() - statSync(path).mtimeMs >= FRESH_MS) deferNow("plan staleness needs Python");
  const holds = [...records.keys()].map((key) => holdOf(path, key));
  return { rows, records, holds };
}

/** `_managed_tick`'s ready key for a plan with no dispatch receipts and no closed thread. */
export function readyKey(
  plan: string,
  { rows, records }: OpenPlan,
  snap: Snapshot,
  host: TickHost,
): string | undefined {
  if (!absent(plan + ".dispatch.json")) deferNow("dispatch receipts need Python");
  const folded = host.assets?.board.folded;
  if (rows.every((row) => held(records, row.id) || stateKind(row.state, folded) === "done"))
    deferNow("a finished plan needs Python");
  const height = heights(rows);
  const ids = rows
    .filter((row) => row.readiness === "ready" && !held(records, row.id))
    .sort((a, b) => (height.get(b.id) ?? 0) - (height.get(a.id) ?? 0))
    .map((row) => row.id)
    .sort();
  if (ids.length === 0) return undefined;
  if (ids.some((id) => !PLAIN.test(id))) deferNow("item id needs Python");
  const workers = snap.threads
    .filter((t) => t.role !== "orchestrator")
    .map((t): string[] => [t.id, t.state])
    .sort((a, b) => ((a[0] ?? "") < (b[0] ?? "") ? -1 : 1));
  const list = (values: readonly string[]): string =>
    `[${values.map((value) => JSON.stringify(value)).join(", ")}]`;
  const identity = `[${list(ids)}, [${workers.map(list).join(", ")}]]`;
  return "ready-" + createHash("sha256").update(identity).digest("hex").slice(0, 32);
}
