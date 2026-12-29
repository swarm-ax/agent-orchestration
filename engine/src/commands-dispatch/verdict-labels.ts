// How a dispatch verdict reads one ledger row: whether any reader admits by it, and whether it
// names the item.
import { itemNamesRow } from "../host/item-relation.ts";
import { observationOnly } from "../host/other-identity.ts";
import { deferNow } from "./result.ts";

/** Named dispatches use the original signal set, including on direct and final checks. */
export function signal(
  row: Record<string, unknown>,
  flags: ReadonlyMap<string, string | boolean> | "select",
): boolean {
  return (
    row.event === "gate" ||
    row.event === "usage" ||
    row.event === "quota-sample" ||
    (row.event === "friction" && row.component === "skill:agent-orchestration") ||
    ((flags === "select" || !flags.has("--repo-name")) && observationOnly(row))
  );
}

/** Whether the row's ref, or any string of its identity, names the item. Python decodes an
 * encoded label (`%31`), so one is left to it. */
export function namesItem(
  row: Record<string, unknown>,
  names: (label: string) => boolean,
): boolean {
  const hit = itemNamesRow(row, names);
  if (hit === "encoded") deferNow("an encoded label needs Python");
  return hit;
}
