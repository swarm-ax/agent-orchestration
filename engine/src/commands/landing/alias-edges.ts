import { aliasRepo } from "../review/round-adapters.ts";
import type { AliasRequest } from "./alias-request.ts";
import { policyKey } from "./entry.ts";

/**
 * The rows, by ledger position, that a live linked issue or an owner of `legacy_item_refs` ties to
 * the request. `undefined` keeps main's answer.
 */
export function scopedEdges(
  request: AliasRequest,
): ReadonlyMap<number, "same" | "unresolved"> | undefined {
  const { source, links, owners, aliases, item, project } = request;
  if (source === "live" && links.length > 0) return undefined;
  const own = owners.filter((owner) => policyKey(owner.item) === policyKey(item));
  if (source !== "absent" && own.some(({ row }) => aliasRepo(row.repo, aliases) === project))
    return undefined;
  return new Map();
}
