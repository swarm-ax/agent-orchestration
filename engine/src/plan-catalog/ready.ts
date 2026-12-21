import { pythonRegex } from "../parity/regex.ts";
import type { PlanItem, PlanState } from "./crdt.ts";
import { stateKind } from "./states.ts";
import type { StatePrefixes } from "./states.ts";

export type ReadyRow = { id: string; title: string; height: number };

const owner = pythonRegex(String.raw`^(?:(no)|yes\s*:\s*(\S.*))$`, "i");

function afterIds(value: string): string[] {
  return value === "" ? [] : value.split(",").map((part) => part.trim());
}

/** Longest downstream chain per item by reverse Kahn; items upstream of a cycle keep the height gathered so far. */
function criticalHeights(after: Map<string, Set<string>>): Map<string, number> {
  const height = new Map([...after.keys()].map((id) => [id, 0]));
  const open = new Map(height);
  for (const deps of after.values())
    for (const dep of deps) open.set(dep, (open.get(dep) ?? 0) + 1);
  const stack = [...open].filter(([, count]) => count === 0).map(([id]) => id);
  for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
    for (const dep of after.get(id) ?? []) {
      height.set(dep, Math.max(height.get(dep) ?? 0, (height.get(id) ?? 0) + 1));
      open.set(dep, (open.get(dep) ?? 1) - 1);
      if (open.get(dep) === 0) stack.push(dep);
    }
  }
  return height;
}

function blockedLocally(
  item: PlanItem | undefined,
  kind: string | undefined,
  deps: string[],
): boolean {
  const need = owner.exec(item?.fields.needsOwner?.value.trim() ?? "");
  return (
    need === null ||
    need[1] === undefined ||
    kind === undefined ||
    kind === "needs-owner" ||
    kind === "blocked" ||
    new Set(deps).size !== deps.length
  );
}

/** Prerequisite-first Kahn pass: an item is finished or ready only after every prerequisite is finished. */
function settle(
  state: PlanState,
  after: Map<string, string[]>,
  prefixes: StatePrefixes,
): Set<string> {
  const dependents = new Map<string, string[]>([...after.keys()].map((id) => [id, []]));
  const waiting = new Map<string, number>();
  for (const [id, deps] of after) {
    const known = new Set(deps.filter((dep) => after.has(dep)));
    waiting.set(id, known.size);
    for (const dep of known) dependents.get(dep)?.push(id);
  }
  const finished = new Set<string>();
  const ready = new Set<string>();
  const queue = [...after.keys()].filter((id) => waiting.get(id) === 0);
  for (const id of queue) {
    const deps = after.get(id) ?? [];
    const kind = stateKind(state[id]?.fields.state?.value ?? "", prefixes);
    if (!blockedLocally(state[id], kind, deps) && deps.every((dep) => finished.has(dep))) {
      if (kind === "done") finished.add(id);
      else if (kind === "pending") ready.add(id);
    }
    for (const next of dependents.get(id) ?? []) {
      waiting.set(next, (waiting.get(next) ?? 1) - 1);
      if (waiting.get(next) === 0) queue.push(next);
    }
  }
  return ready;
}

/**
 * Python `item ready`: pending items (not in `exclude`, the held or reserved ones) whose prerequisites are all
 * finished, longest downstream chain first, plan order breaking ties. Iterative, so deep chains and cycles are safe.
 */
export function readyItems(
  state: PlanState,
  order: readonly string[],
  prefixes: StatePrefixes,
  exclude: ReadonlySet<string> = new Set(),
): ReadyRow[] {
  const ids = order.filter((id) => Object.hasOwn(state, id));
  const after = new Map(
    ids.map((id) => [id, afterIds(state[id]?.fields.after?.value.trim() ?? "")] as const),
  );
  const ready = settle(state, after, prefixes);
  const height = criticalHeights(
    new Map(
      ids.map((id) => [id, new Set((after.get(id) ?? []).filter((d) => d !== id && after.has(d)))]),
    ),
  );
  return ids
    .filter((id) => ready.has(id) && !exclude.has(id))
    .sort((a, b) => (height.get(b) ?? 0) - (height.get(a) ?? 0))
    .map((id) => {
      const title = state[id]?.fields.item?.value.trim() ?? "";
      return { id, title: title === "" ? id : title, height: height.get(id) ?? 0 };
    });
}
