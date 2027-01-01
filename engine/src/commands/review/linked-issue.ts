// Rows of the issues the adapter says this change closes: `evaluate_linked_issue_edge`.
import { cleanRef } from "../../projection/clean-ref.ts";
import { isList } from "../landing/forge/py-json.ts";
import type { SourceRow } from "../shared/identity-sources.ts";
import type { Entry } from "./ledger-read.ts";
import type { Aliases, PyObject } from "./round-adapters.ts";
import { canonProj, rowDigest } from "./round-scope.ts";
import { provenRef, rowSource } from "./subject-identity.ts";

const blockingResults = new Set(["findings", "blocking", "blocked", "fail", "failed", "redesign"]);
const unfit = new Set(["ambiguous", "contradictory", "malformed"]);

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

function names(source: SourceRow, issue: string) {
  const { authority, kind, route } = source.derivation;
  const github = issue.startsWith("github.com/");
  if (!kind.ok && kind.code === "contradictory") return false;
  if (route.ok ? !isIssue(source) && !github : unfit.has(route.code)) return false;
  if (authority.ok && authority.source.shape !== "legacy") return provenRef(source) === issue;
  if (!isIssue(source)) return false;
  // A label keeps the URL or its flattened form, and a cut label has no spelling key.
  const url = cleanRef(issue.replace("#", "/issues/"));
  return source.keys.some((key) => {
    const label = github ? key.toLowerCase() : key;
    const path = label.replace("spelling:https:-", "").replace("spelling:http:-", "");
    return path.replace("---issues-", "-issues-") === url;
  });
}

type Change = { raw: string; project: string; base: string; head: string; aliases: Aliases };

/** Blockers stay unresolved. One implementation and one clean review at the range prove the edge. */
export function linkedIssueRows(
  links: readonly string[],
  { raw, project, base, head, aliases }: Change,
  entries: readonly Entry[],
): Map<number, "same" | "unresolved"> {
  const found = new Map<number, "same" | "unresolved">();
  const repo = raw.slice(0, raw.indexOf("#") + 1);
  const issues = links.filter((l) => l !== raw && l.startsWith(repo));
  if (issues.length === 0) return found;
  const exact: number[] = [];
  const [work, reviews] = [new Set<string>(), new Set<string>()];
  for (const [position, row] of entries) {
    if (canonProj(row.get("repo"), aliases) !== project) continue;
    const digest = rowDigest(row);
    const source = rowSource(row, position, digest);
    if (!issues.some((issue) => names(source, issue))) continue;
    if (isBlocking(row)) found.set(position, "unresolved");
    if (row.get("base") !== base || row.get("head") !== head) continue;
    exact.push(position);
    if (row.get("event") === "implementation") work.add(digest);
    else if (isEligibleReview(row)) reviews.add(digest);
  }
  if (found.size === 0 && new Set(links).size === 1 && work.size === 1 && reviews.size === 1)
    for (const position of exact) found.set(position, "same");
  return found;
}
