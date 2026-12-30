// Which ledger rows count for the item `escalate` reads.
import { aliasRepo } from "../commands/landing/identity.ts";
import { refIdentity } from "../commands/ledger/attempt.ts";
import { capRefKey } from "../commands/review/review-rows.ts";
import { CONTROLS, hasParentLink, sameIdentity } from "../host/other-identity.ts";
import type { HeldItem } from "./select-holds.ts";
import type { SelectHost } from "./select-host.ts";
import { deferNow } from "./types.ts";

/** Whether a row counts for the item. Python also counts one it cannot tell apart: that defers. */
export function belongs(row: SelectHost["rows"][number], { item, repo }: HeldItem): boolean {
  const { ref, ref_identity: identity } = row;
  if (typeof ref !== "string") return false;
  const linked = hasParentLink(row) || CONTROLS.some((field) => Boolean(row[field]));
  const project = item.aliases === undefined ? row.repo : aliasRepo(row.repo, item.aliases);
  const bare = identity === undefined;
  if (!linked && project === repo && ref === item.ref)
    if (bare || sameIdentity(identity, item.identity)) return true;
  const plain = bare || sameIdentity(identity, refIdentity(String(row.repo), ref));
  if (!linked && plain && capRefKey(ref) !== capRefKey(item.ref)) return false;
  if (linked || item.names(ref) || (!bare && item.names(JSON.stringify(identity))))
    deferNow("escalation history needs Python");
  return false;
}
