import type { Entry } from "../review/ledger-read.ts";
import { runKey } from "../review/resolutions.ts";
import { scopeScanner } from "../review/round-scope.ts";
import { optStr, type LandArgs } from "./command.ts";
import { parseForgeItem } from "./forge-item.ts";
import { aliasRepo, type Aliases } from "./identity.ts";
import { observe } from "./ref-shadow.ts";

type Hit = ReturnType<typeof scopeScanner>["hits"][number];
type Slot = { parent?: Slot };
function root(slot: Slot): Slot {
  let cur = slot;
  while (cur.parent) cur = cur.parent;
  if (cur !== slot) slot.parent = cur;
  return cur;
}

const nonempty = (v: unknown): string | undefined =>
  typeof v === "string" && v !== "" ? v : undefined;

// The project conflict makes its rounds unresolved. Python charges an
// unresolved slot once regardless of patch equivalence. Join by run, exact
// digest and amendment edges (including a child seen before its parent).
function spent(hits: readonly Hit[], limit: number): boolean {
  const runs = new Map<string, Slot>();
  const digests = new Map<string, Slot>();
  const children = new Map<string, Slot[]>();
  let count = 0;
  for (const { row, digest } of hits) {
    const event = row.get("event");
    if (event === "review-cap" || nonempty(row.get("cap_decision")) !== undefined) return true;
    if (event !== "review-round") continue;
    const run = runKey(row.get("run_id"));
    const parent = nonempty(row.get("amendment_of")) ?? nonempty(row.get("amends"));
    const linked = [digests.get(digest)];
    for (const child of children.get(digest) ?? []) linked.push(child);
    if (run !== undefined) linked.push(runs.get(run));
    if (parent !== undefined) linked.push(digests.get(parent));
    const slot: Slot = {};
    count++;
    for (const other of linked) {
      if (!other) continue;
      const prior = root(other);
      if (prior === slot) continue;
      prior.parent = slot;
      count--;
    }
    if (run !== undefined) runs.set(run, slot);
    digests.set(digest, slot);
    if (parent !== undefined) {
      const list = children.get(parent) ?? [];
      list.push(slot);
      children.set(parent, list);
    }
  }
  return count >= limit;
}

// A verified forge project conflicts with the requested ledger name. This
// is denial-only evidence: it must never grant credit for a review. Resolve
// both recovery paths here, before hold() can append gate or friction rows.
export function forgeRecovery(
  a: LandArgs,
  ref: string,
  expected: string,
  aliases: Aliases,
  rows: readonly Entry[],
  limit: number,
  emit: (line: string) => void,
): "retry" | "cap" | undefined {
  if (optStr(a, "target") !== ref || !parseForgeItem(ref)) return undefined;
  const scan = scopeScanner(ref);
  for (const [, row] of rows) {
    if (row.get("component") === "skill:agent-orchestration") continue;
    scan.visit(row);
  }
  if (!scan.hits.some((h) => aliasRepo(h.proj, aliases) === expected)) {
    if (
      scan.hits.some(
        (h) =>
          h.rv === ref &&
          h.row.get("event") === "review-round" &&
          (h.proj === undefined || h.proj === a["repo_name"]),
      )
    )
      observe(emit, ref, "checkout", "same", "unresolved");
    return undefined;
  }
  return spent(scan.hits, limit) ? "cap" : "retry";
}
