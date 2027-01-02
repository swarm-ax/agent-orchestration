// Adapt ledger entries without changing their digests or positions.
import type { Entry } from "./ledger-read.ts";
import {
  classifyLiveSource,
  evaluateLinkedIssueEdge,
  withinLinkedIssue,
} from "./linked-issue-edge.ts";
import { isBlocking, isEligibleReview } from "./possible-spend.ts";
import type { Aliases, PyObject } from "./round-adapters.ts";
import { rowDigest } from "./round-scope.ts";
import { inScope, rowSource } from "./subject-identity.ts";

function text(row: PyObject, key: string) {
  const value = row.get(key);
  return typeof value === "string" ? value : "";
}

type Change = Record<"raw" | "base" | "head", string> & {
  links: readonly string[];
};

export function linkedIssueRows(
  { raw: prTarget, base: verifiedBase, head: verifiedHead, links: liveLinks }: Change,
  prProject: string,
  aliases: Aliases,
  entries: readonly Entry[],
): Map<number, "same" | "unresolved"> {
  const found = new Map<number, "same" | "unresolved">();
  if (!liveLinks.length) return found;
  const rows = entries.filter(inScope).map(([position, row]) => {
    const digest = rowDigest(row);
    const { keys, derivation } = rowSource(row, position, digest);
    return {
      position,
      digest,
      row: { keys, derivation },
      event: text(row, "event"),
      base: text(row, "base"),
      head: text(row, "head"),
      blocking: isBlocking(row),
      eligibleReview: isEligibleReview(row),
    };
  });
  const verdict = evaluateLinkedIssueEdge({
    prTarget,
    prProject,
    verifiedBase,
    verifiedHead,
    liveLinks,
    liveSource: classifyLiveSource("adapter"),
    rows,
    aliases,
  });
  const blockers = new Set(verdict.possibleBlockers);
  const matches = verdict.edge && withinLinkedIssue(verdict.edge, aliases);
  for (const row of rows) {
    if (blockers.has(row.digest)) found.set(row.position, "unresolved");
    else if (matches?.(row) === true) found.set(row.position, "same");
  }
  return found;
}
