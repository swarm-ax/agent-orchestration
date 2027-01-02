// Ledger rows for `linked-issue-edge.ts`, which owns every verdict on a linked issue.
import { isList } from "../landing/forge/py-json.ts";
import type { SourceRow } from "../shared/identity-sources.ts";
import type { Entry } from "./ledger-read.ts";
import {
  classifyLiveSource,
  collectLinkedIssueBlockers,
  evaluateLinkedIssueEdge,
  parseCanonicalIssueTarget,
} from "./linked-issue-edge.ts";
import type { Aliases, PyObject } from "./round-adapters.ts";
import { rowDigest } from "./round-scope.ts";
import { rowSource } from "./subject-identity.ts";

const blockingResults = new Set(["findings", "blocking", "blocked", "fail", "failed", "redesign"]);

export function isBlocking(row: PyObject): boolean {
  const [result, findings] = [row.get("result"), row.get("findings")];
  return (
    row.get("blocking") === true ||
    (typeof result === "string" && blockingResults.has(result.toLowerCase())) ||
    (isList(findings) && findings.length > 0)
  );
}

export const isEligibleReview = (row: PyObject): boolean =>
  row.get("event") === "review-round" &&
  row.get("result") === "clean" &&
  !isBlocking(row) &&
  ["dirty", "is_foreign_clean", "foreign_clean"].every((k) => row.get(k) !== true);

export const isIssue = ({ derivation: { route } }: SourceRow): boolean =>
  route.ok && route.value.toLowerCase() === "issues";

const text = (row: PyObject, key: string) => {
  const value = row.get(key);
  return typeof value === "string" ? value : "";
};
type Change = Record<"raw" | "base" | "head", string> & { links: readonly string[] };

/** The ledger positions that the verified PR-to-issue edge, or a possible blocker on it, covers. */
export function linkedIssueRows(
  { raw: prTarget, base, head, links: liveLinks }: Change,
  prProject: string,
  aliases: Aliases,
  entries: readonly Entry[],
): Map<number, "same" | "unresolved"> {
  const found = new Map<number, "same" | "unresolved">();
  if (liveLinks.length === 0) return found;
  const rows = entries.map(([position, row]) => {
    const digest = rowDigest(row);
    const [event, from, to] = [text(row, "event"), text(row, "base"), text(row, "head")];
    const marks = { eligibleReview: isEligibleReview(row), blocking: isBlocking(row) };
    const { keys, derivation } = rowSource(row, position, digest);
    return { ...marks, row: { keys, derivation }, event, base: from, head: to, digest, position };
  });
  const mark = (digests: readonly string[], relation: "same" | "unresolved") => {
    for (const r of rows) if (digests.includes(r.digest)) found.set(r.position, relation);
  };
  const query = { prTarget, prProject, liveLinks, liveSource: classifyLiveSource("adapter") };
  const scope = { rows, aliases, verifiedBase: base, verifiedHead: head };
  const verdict = evaluateLinkedIssueEdge({ ...query, ...scope });
  mark(verdict.possibleBlockers, "unresolved");
  const issue = parseCanonicalIssueTarget(verdict.edge?.issueTarget);
  if (issue === undefined) return found;
  // A granted edge has no blockers, so the collector can list its rows at the range.
  const exact = rows.filter((r) => r.base === base && r.head === head);
  const listed = exact.map((r) => ({ ...r, blocking: true }));
  mark(collectLinkedIssueBlockers(listed, [issue], prProject, aliases), "same");
  return found;
}
