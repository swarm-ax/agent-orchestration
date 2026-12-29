import type { StatePrefixes } from "../../plan-catalog/states.ts";
import * as m from "./item-meta.ts";
import { stateKind, OWNER, type Layout } from "./table.ts";

// `orch_plans._project_items` and `orch_item_dispatch._critical_heights` for the default
// `board.state_prefixes`, over the plain Items tables this port reads (every row wide, an ID column).

export type GraphRow = m.Edge & {
  title: string;
  state: string;
  owner: string;
  readiness: "ready" | "active" | "finished" | "blocked";
  /** Why the row cannot start, in `_project_items`'s order (set by `project`). */
  blockers: string[];
  /** The owner's open question, or `""` (set by `project`); `asks` is whether the row waits on it. */
  decision: string;
  asks: boolean;
};

/** The rows of `layout` with the cells `item ready` reads. */
export function graphRows(layout: Layout): GraphRow[] {
  return layout.rows.map((row) => {
    const [item, what] = [
      row.legacyLabel ?? m.cellOf(row, layout.columns, "item"),
      m.cellOf(row, layout.columns, "what"),
    ];
    return {
      id: row.id,
      title: what || (row.legacyLabel ?? (item || row.id)),
      state: row.state,
      owner: row.wide ? row.owner : "",
      after: m.afterIds(m.cellOf(row, layout.columns, "after")),
      readiness: "ready",
      blockers: [],
      decision: "",
      asks: false,
    };
  });
}

/** Rows grouped by ID, as `_item_index`. */
const index = (rows: readonly GraphRow[]): Map<string, GraphRow[]> => {
  const ids = new Map<string, GraphRow[]>();
  for (const row of rows) ids.set(row.id, [...(ids.get(row.id) ?? []), row]);
  return ids;
};

const readiness = (kind: string | undefined): GraphRow["readiness"] =>
  kind === "done" ? "finished" : kind === "in-progress" ? "active" : "ready";

/** The reasons `_project_items` gives a row before it looks at prerequisites, and whether it asks the owner. */
function ownBlockers(
  row: GraphRow,
  kind: string | undefined,
  rows: readonly GraphRow[],
  ids: Map<string, GraphRow[]>,
): string[] {
  const found: string[] = [];
  if (!m.ITEM_ID.test(row.id)) found.push("missing or invalid item ID");
  else if ((ids.get(row.id)?.length ?? 0) > 1) found.push(`duplicate item ID ${row.id}`);
  const owner = OWNER.exec(row.owner);
  row.decision = owner?.[2] ?? "";
  row.asks = (owner !== null && owner[1] === undefined) || kind === "needs-owner";
  if (row.asks) found.push(row.decision === "" ? "owner decision" : row.decision);
  else if (owner === null) found.push("invalid Needs owner cell");
  if (kind === "blocked") found.push(row.state);
  if (kind === undefined) found.push("unrecognized state");
  if (new Set(row.after).size !== row.after.length) found.push("duplicate dependency");
  if (m.dependsOnSelf(row, rows, ids)) found.push("dependency cycle");
  return found;
}

/** The IDs whose own rows are done and whose prerequisites are all done, to a fixed point. */
function finishedIds(candidates: readonly GraphRow[]): Set<string> {
  let finished = new Set<string>();
  for (;;) {
    const next = new Set(
      candidates.filter((r) => r.after.every((dep) => finished.has(dep))).map((r) => r.id),
    );
    if (next.size === finished.size) return finished;
    finished = next;
  }
}

/** The reasons a prerequisite keeps `row` from starting. */
function dependencyBlockers(row: GraphRow, ids: Map<string, GraphRow[]>, finished: Set<string>) {
  const found: string[] = [];
  for (const dep of new Set(row.after)) {
    const matches = ids.get(dep) ?? [];
    const state = matches[0]?.state ?? "";
    if (matches.length === 0 || !m.ITEM_ID.test(dep))
      found.push(`missing dependency ${dep === "" ? "?" : dep}`);
    else if (matches.length !== 1) found.push(`ambiguous dependency ${dep}`);
    else if (!finished.has(dep)) found.push(`${dep} (${state === "" ? "unfinished" : state})`);
  }
  return found;
}

/** `_project_items`: sets each row's `readiness`, `blockers` and owner question. */
export function project(rows: GraphRow[], folded?: StatePrefixes): void {
  const ids = index(rows);
  const kinds = rows.map((row) => stateKind(row.state, folded));
  rows.forEach((row, at) => {
    row.blockers = ownBlockers(row, kinds[at], rows, ids);
    row.readiness = readiness(kinds[at]);
  });
  const done = rows.filter((row, at) => kinds[at] === "done" && row.blockers.length === 0);
  const finished = finishedIds(done);
  for (const row of rows) {
    row.blockers.push(...dependencyBlockers(row, ids, finished));
    if (row.blockers.length > 0) row.readiness = "blocked";
  }
}

/** `_critical_heights`: the longest downstream chain per item ID (reverse Kahn, no recursion). */
export function heights(rows: readonly GraphRow[]): Map<string, number> {
  const after = new Map<string, Set<string>>();
  for (const row of rows) {
    const deps = after.get(row.id) ?? new Set<string>();
    for (const dep of row.after) if (dep !== row.id) deps.add(dep);
    after.set(row.id, deps);
  }
  for (const [id, deps] of Array.from(after))
    after.set(id, new Set([...deps].filter((dep) => after.has(dep))));
  const open = new Map([...after.keys()].map((id) => [id, 0]));
  for (const deps of after.values())
    for (const dep of deps) open.set(dep, (open.get(dep) ?? 0) + 1);
  const height = new Map([...after.keys()].map((id) => [id, 0]));
  const stack = [...open].filter(([, count]) => count === 0).map(([id]) => id);
  for (let id = stack.pop(); id !== undefined; id = stack.pop())
    for (const dep of after.get(id) ?? []) {
      height.set(dep, Math.max(height.get(dep) ?? 0, (height.get(id) ?? 0) + 1));
      open.set(dep, (open.get(dep) ?? 0) - 1);
      if (open.get(dep) === 0) stack.push(dep);
    }
  return height;
}
