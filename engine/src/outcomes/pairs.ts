import { aliasRepo } from "../commands/landing/identity.ts";
// What the join settles before it folds rows: a selection receipt and the select that binds its
// worker are one turn (`_selection_pairs`), and a tick may name only a ref.
import { entryRole, ledgerRefKey } from "../commands/review/ledger-fields.ts";
import { itemOf, text } from "./rows.ts";
import type { Aliases, Item, Row } from "./rows.ts";

export type Entry = { row: Row; pos: number; stamp: number };

export const runIn = (item: Item, run: string): string =>
  JSON.stringify([item.repo, item.ref, run]);

/** `_selection_pairs`: a receipt takes its binding's fields, and a turn logged twice is dropped. */
export function selectionPairs(aliases: Aliases, rows: readonly Entry[]): Map<number, Row | null> {
  const receipts = new Map<string, Entry>();
  const selections: { pos: number; item: Item; worker: string }[] = [];
  const bindings = new Map<string, { entry: Entry; item: Item; worker: string }>();
  for (const entry of rows) {
    const { row, pos } = entry;
    if (row.event !== "select" && row.event !== "select-receipt") continue;
    if (entryRole(row) !== "implementer") continue;
    const run = text(row, "run_id");
    if (row.event === "select-receipt") {
      const repo = aliasRepo(text(row, "repo"), aliases);
      if (repo !== null && repo !== "" && run !== null)
        receipts.set(JSON.stringify([repo, run]), entry);
      continue;
    }
    const item = itemOf(aliases, row);
    if (item === undefined) continue;
    const worker = text(row, "worker_run");
    if (worker !== null || run !== null)
      selections.push({ pos, item, worker: worker ?? run ?? "" });
    if (worker !== null && run !== null)
      bindings.set(JSON.stringify([item.repo, run]), { entry, item, worker });
  }
  return pairReceipts(receipts, bindings, selections);
}

function pairReceipts(
  receipts: ReadonlyMap<string, Entry>,
  bindings: ReadonlyMap<string, { entry: Entry; item: Item; worker: string }>,
  selections: readonly { pos: number; item: Item; worker: string }[],
): Map<number, Row | null> {
  const pairs = new Map<number, Row | null>();
  const taken = new Set<string>();
  for (const bound of bindings) {
    const [key, { entry, item, worker }] = bound;
    const receipt = receipts.get(key);
    if (receipt === undefined) continue;
    const ref = ledgerRefKey(receipt.row.ref);
    if (receipt.pos >= entry.pos || (ref !== null && ref !== item.ref)) continue;
    pairs.set(receipt.pos, {
      ...receipt.row,
      ...entry.row,
      ts: receipt.row.ts,
      binding_ts: entry.row.ts,
      event: "select-receipt",
    });
    taken.add(runIn(item, worker));
  }
  for (const { pos, item, worker } of selections)
    if (taken.has(runIn(item, worker))) pairs.set(pos, null);
  return pairs;
}

/** A stalled tick without a repository joins the only one that knows its ref. */
export function orphan(
  row: Row,
  owners: ReadonlyMap<string, ReadonlySet<string>>,
): Item | undefined {
  if (row.event !== "stalled-tick" || (row.repo !== undefined && row.repo !== null))
    return undefined;
  const ref = ledgerRefKey(row.ref);
  const repos = ref === null ? undefined : owners.get(ref);
  const repo = repos?.size === 1 ? [...repos][0] : undefined;
  return ref !== null && repo !== undefined ? { repo, ref } : undefined;
}
