import * as m from "./item-meta.ts";
import { stateKind, OWNER, type Layout } from "./table.ts";

// `orch_plans._project_items` and `orch_item_dispatch._critical_heights` for the default
// `board.state_prefixes`, over the plain Items tables this port reads (every row wide, an ID column).

export type GraphRow = m.Edge & {
  title: string;
  state: string;
  owner: string;
  readiness: "ready" | "active" | "finished" | "blocked";
};

/** The rows of `layout` with the cells `item ready` reads. */
export function graphRows(layout: Layout): GraphRow[] {
  return layout.rows.map((row) => {
    const [item, what] = [
      m.cellOf(row, layout.columns, "item"),
      m.cellOf(row, layout.columns, "what"),
    ];
    return {
      id: row.id,
      title: what || item || row.id,
      state: row.state,
      owner: row.owner,
      after: m.afterIds(m.cellOf(row, layout.columns, "after")),
      readiness: "ready",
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

/** Whether `_project_items` gives a row a reason of its own, before it looks at prerequisites. */
function ownBlocked(
  row: GraphRow,
  kind: string | undefined,
  ids: Map<string, GraphRow[]>,
): boolean {
  const owner = OWNER.exec(row.owner);
  return (
    !m.ITEM_ID.test(row.id) ||
    (ids.get(row.id)?.length ?? 0) > 1 ||
    owner === null ||
    owner[1] === undefined ||
    kind === undefined ||
    ["needs-owner", "blocked"].includes(kind) ||
    new Set(row.after).size !== row.after.length
  );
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

/**
 * `_project_items`: sets each row's `readiness`. Its reasons only matter here as a yes or no, so a
 * dependency cycle needs no check of its own: a row on a cycle always has an unfinished prerequisite.
 */
export function project(rows: GraphRow[]): void {
  const ids = index(rows);
  const own = new Set<GraphRow>();
  for (const row of rows) {
    const kind = stateKind(row.state);
    if (ownBlocked(row, kind, ids)) own.add(row);
    row.readiness = readiness(kind);
  }
  const finished = finishedIds(
    rows.filter((row) => !own.has(row) && stateKind(row.state) === "done"),
  );
  for (const row of rows) {
    const unmet = row.after.some(
      (dep) => (ids.get(dep)?.length ?? 0) !== 1 || !m.ITEM_ID.test(dep) || !finished.has(dep),
    );
    if (own.has(row) || unmet) row.readiness = "blocked";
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
  for (const [id, deps] of after) after.set(id, new Set([...deps].filter((dep) => after.has(dep))));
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
