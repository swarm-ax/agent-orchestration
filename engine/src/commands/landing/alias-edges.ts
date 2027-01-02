import type { AliasRequest } from "./alias-request.ts";

/**
 * The rows, by ledger position, that a live linked issue or an owner of `legacy_item_refs` ties to
 * the request. `undefined` keeps main's answer.
 */
export function scopedEdges(
  request: AliasRequest,
): ReadonlyMap<number, "same" | "unresolved"> | undefined {
  const { source, links, owners } = request;
  if (source === "live" && links.length > 0) return undefined;
  if (source !== "absent" && owners.length > 0) return undefined;
  return new Map();
}
