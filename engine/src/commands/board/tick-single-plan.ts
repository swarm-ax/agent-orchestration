// The plan side of the single snapshot tick (`tick-single.ts`): its Items, holds, receipts,
// staleness and ready key.
import { createHash } from "node:crypto";
import { statSync } from "node:fs";

import { graphRows, heights, project, type GraphRow } from "../plans/item-graph.ts";
import { viewPlan } from "../plans/plan-file.ts";
import {
  held,
  holdOf,
  itemHolds,
  pendingRequests,
  readReceipts,
  threadsOf,
  type Records,
} from "../plans/records.ts";
import { isClosed, itemsLayout, stateKind } from "../plans/table.ts";
import { deferNow } from "../selection/types.ts";
import type { TickHost, Time } from "./state.ts";
import { PLAIN, type Snapshot, type Thread } from "./tick-single-inputs.ts";

const STALE_SECONDS = 24 * 3600;

export type OpenPlan = {
  rows: GraphRow[];
  records: Records;
  holds: string[];
  paused: boolean;
  closed: boolean;
  mtimeMs: number;
  threads: Thread[];
};

export type ManagedTick = {
  finished: boolean;
  pending: boolean;
  key: string | undefined;
};

export type StaleHint = {
  key: string;
  day: string;
};

/** The open plan's Items, holds, closure state and unheld snapshot threads. */
export function openPlan(path: string, host: TickHost, snap: Snapshot): OpenPlan {
  const file = viewPlan(path);
  if (file.span === undefined) return deferNow("plan needs Python");
  const closed = isClosed(file);
  const layout = itemsLayout(file);
  const records = itemHolds(file, layout);
  const paused = records.has("plan");
  if (paused) {
    return {
      rows: [],
      records,
      holds: [holdOf(path, "plan")],
      paused: true,
      closed,
      mtimeMs: statSync(path).mtimeMs,
      threads: [],
    };
  }
  if (layout === undefined || !layout.columns.has("id") || layout.rows.some((row) => !row.wide))
    return deferNow("unsupported Items table");
  const rows = graphRows(layout);
  project(rows, host.assets?.board.folded);
  const threads = threadsOf(layout);
  const rowIds = new Set(layout.rows.map((row) => row.id));
  const heldThreads = new Set<string>();
  for (const row of layout.rows) {
    const cell = threads(row);
    // A thread outside the snapshot owner may own a child plan.
    if (cell.some((id) => id !== snap.owner)) deferNow("child health needs Python");
    if (held(records, row.id)) {
      for (const id of cell) heldThreads.add(id);
    }
  }
  const openThreads = snap.threads.filter(
    (t) => !(rowIds.has(t.ref) && held(records, t.ref)) && !heldThreads.has(t.id),
  );
  const holds = [...records.keys()].map((key) => holdOf(path, key));
  return {
    rows,
    records,
    holds,
    paused: false,
    closed,
    mtimeMs: statSync(path).mtimeMs,
    threads: openThreads,
  };
}

/** `_managed_tick`: finished state, pending dispatch receipts and ready key. */
export function managedTick(
  plan: string,
  { rows, records, closed }: OpenPlan,
  threads: readonly Thread[],
  host: TickHost,
): ManagedTick {
  if (closed) return { finished: true, pending: false, key: undefined };
  if (rows.length === 0) return deferNow("unsupported Items table");
  const receipts = readReceipts(plan);
  const folded = host.assets?.board.folded;
  const unheldRows = rows.filter((row) => !held(records, row.id));
  if (unheldRows.length === 0) return { finished: true, pending: false, key: undefined };
  const closedIds = new Set(
    rows
      .filter((row) => held(records, row.id) || stateKind(row.state, folded) === "done")
      .map((row) => row.id),
  );
  const pending = pendingRequests(receipts).filter((req) => !closedIds.has(req.item));
  const reserved = new Set(pending.map((req) => req.item));
  const pendingDispatch = pending.length > 0;
  if (!pendingDispatch && unheldRows.every((row) => stateKind(row.state, folded) === "done"))
    return { finished: true, pending: false, key: undefined };
  const height = heights(rows);
  const ids = rows
    .filter((row) => row.readiness === "ready" && !held(records, row.id) && !reserved.has(row.id))
    .sort((a, b) => (height.get(b.id) ?? 0) - (height.get(a.id) ?? 0))
    .map((row) => row.id)
    .sort();
  if (ids.length === 0) return { finished: false, pending: pendingDispatch, key: undefined };
  if (ids.some((id) => !PLAIN.test(id))) deferNow("item id needs Python");
  const workers = threads
    .filter((t) => t.role !== "orchestrator")
    .map((t): string[] => [t.id, t.state])
    .sort((a, b) => ((a[0] ?? "") < (b[0] ?? "") ? -1 : 1));
  const list = (values: readonly string[]): string =>
    `[${values.map((value) => JSON.stringify(value)).join(", ")}]`;
  const identity = `[${list(ids)}, [${workers.map(list).join(", ")}]]`;
  const key = "ready-" + createHash("sha256").update(identity).digest("hex").slice(0, 32);
  return { finished: false, pending: pendingDispatch, key };
}

/** `_plan_refresh_reason` for plan staleness (default 24h, UTC day). */
export function stalePlan(
  open: OpenPlan,
  threads: readonly Thread[],
  when: Time,
  host: TickHost,
): StaleHint | undefined {
  const ageSec = Math.max(0, (Date.parse(when.stamp) - open.mtimeMs) / 1000);
  if (ageSec < STALE_SECONDS) return undefined;
  const folded = host.assets?.board.folded;
  const active =
    threads.length > 0 ||
    (!open.paused &&
      (open.rows.length === 0 ||
        open.rows.some(
          (row) =>
            !held(open.records, row.id) && (row.asks || stateKind(row.state, folded) !== "done"),
        )));
  if (!active) return undefined;
  const day = new Date(Date.parse(when.stamp)).toISOString().slice(0, 10);
  return { key: `plan-stale:${day}`, day };
}
