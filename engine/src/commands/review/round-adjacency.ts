import { possibleReviewSpend } from "./possible-spend.ts";
import type { Aliases } from "./round-adapters.ts";
import { asPyRow, type ScopeScan } from "./round-scope.ts";
import { classifySubject } from "./subject-identity.ts";

// validate_new_round breaks patch adjacency on the last unresolved deduplicated slot,
// even when the legacy spelling admitted the round. Reuse the locked admission scan.
export function unresolvedReviewSlot(
  raw: string,
  requested: string | undefined,
  identity: Readonly<Record<string, unknown>> | undefined,
  aliases: Aliases,
  fetched: ReadonlySet<string>,
  scan: ScopeScan | undefined,
): boolean {
  if (requested === undefined || scan === undefined || scan.hits.length === 0) return false;
  const id = identity?.kind === "local" ? { ...identity, namespace: requested } : identity;
  const subject = classifySubject(
    {
      raw,
      requested,
      identity: asPyRow(id ?? {}),
      aliases,
      fetched,
      present: new Set(),
      history: [],
    },
    scan.hits.map(({ row }, i) => [i, row]),
  );
  return possibleReviewSpend(subject).slots.at(-1)?.unresolved === true;
}
