import { strip } from "../../core/yaml.ts";
import type { Entry } from "../review/ledger-read.ts";
import { linkedIssueRows } from "../review/linked-issue.ts";
import { isCommitSha } from "../review/refs.ts";
import { rowDigest } from "../review/round-scope.ts";
import { rowSource, type ScopedEdge, type ScopedEdges } from "../review/subject-identity.ts";
import type { AliasRequest } from "./alias-request.ts";
import { policyKey } from "./forge-item.ts";
import { aliasRepo } from "./identity.ts";
import { matchesOwnerLabel } from "./legacy-owners.ts";

function spelling(row: Entry[1], position: number) {
  const ref = row.get("ref");
  if (typeof ref === "string") return ref;
  return rowSource(row, position, rowDigest(row))
    .keys.find((k) => k.startsWith("spelling:"))
    ?.slice(9);
}

function sha(value: unknown) {
  return typeof value === "string" ? strip(value).toLowerCase() : "";
}

/** Issue links require a live read. An owner association requires the verified range of this item. */
export function scopedEdges(request: AliasRequest): ScopedEdges | undefined {
  const { source, owners, item, project, aliases, entries, base, head } = request;
  const found: Map<number, ScopedEdge> =
    source === "live"
      ? linkedIssueRows(request, project, aliases, entries)
      : new Map<number, "same" | "unresolved">();
  if (
    source === "absent" ||
    !owners.length ||
    base === head ||
    !isCommitSha(base) ||
    !isCommitSha(head)
  )
    return found;
  const owner = owners.find((o) => policyKey(o.item) === policyKey(item));
  if (!owner || aliasRepo(owner.row.repo, aliases) !== project) return found;
  for (const [position, row] of entries) {
    if (
      aliasRepo(row.get("repo"), aliases) === project &&
      matchesOwnerLabel(owner.item, owner.row.ref, spelling(row, position)) &&
      sha(row.get("base")) === base &&
      sha(row.get("head")) === head &&
      !found.has(position)
    )
      found.set(position, "owner_legacy_ref");
  }
  return found;
}
