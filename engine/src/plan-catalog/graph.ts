import { pythonRegex } from "../parity/regex.ts";
import { splitIds } from "./crdt.ts";
import type { PlanItem, PlanState } from "./crdt.ts";
import { isGraphClosedState } from "./states.ts";
import type { StatePrefixes } from "./states.ts";

type Node = { waiting: number; depth: number; dependents: string[]; after: Set<string> };

const ownerState = pythonRegex(String.raw`^(?:yes|sí)(?:$|\s*:)`, "i");
const readyState = pythonRegex(String.raw`^(?:pending|pendiente|ready|todo)\s*$`, "i");

export function needsOwner(item: PlanItem): boolean {
  const owner = item.fields.needsOwner?.value.trim() ?? "";
  return ownerState.test(owner);
}

function satisfied(after: Set<string>, complete: Set<string>): boolean {
  for (const dependency of after) {
    if (!complete.has(dependency)) return false;
  }
  return true;
}

export function computeGraphDepth(
  state: PlanState,
  order: readonly string[] = Object.keys(state),
  statePrefixes?: StatePrefixes,
): {
  depth: Map<string, number>;
  hasCycle: boolean;
  ready: string[];
} {
  const ids = [...new Set([...order, ...Object.keys(state)])].filter((id) =>
    Object.hasOwn(state, id),
  );
  const nodes = new Map<string, Node>(
    ids.map((id) => [
      id,
      {
        waiting: 0,
        depth: 0,
        dependents: [],
        after: new Set(splitIds(state[id]?.fields.after?.value ?? "")),
      },
    ]),
  );
  for (const [id, node] of nodes) {
    for (const dependency of node.after) {
      const parent = nodes.get(dependency);
      if (!parent) continue;
      parent.dependents.push(id);
      node.waiting += 1;
    }
  }

  const queue = ids.filter((id) => nodes.get(id)?.waiting === 0);
  const depth = new Map<string, number>();
  const complete = new Set<string>();
  const eligible = new Set<string>();
  for (const id of queue) {
    const parent = nodes.get(id);
    if (!parent) continue;
    depth.set(id, parent.depth);
    const item = state[id];
    if (item && !needsOwner(item) && satisfied(parent.after, complete)) {
      const status = item.fields.state?.value.trim() ?? "";
      if (isGraphClosedState(status, statePrefixes)) complete.add(id);
      else if (readyState.test(status)) eligible.add(id);
    }
    for (const dependent of parent.dependents) {
      const child = nodes.get(dependent);
      if (!child) continue;
      child.depth = Math.max(child.depth, parent.depth + 1);
      child.waiting -= 1;
      if (child.waiting === 0) queue.push(dependent);
    }
  }
  return {
    depth,
    hasCycle: depth.size !== ids.length,
    ready: ids.filter((id) => eligible.has(id)),
  };
}
