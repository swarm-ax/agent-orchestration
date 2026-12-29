// What a scan of the ledger could not settle for an item, and when that stops the call.
import { deferNow } from "../commands-dispatch/result.ts";
import type { Subject } from "../commands-dispatch/verdict-subject.ts";
import { aliasRepo } from "../commands/landing/identity.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { ambiguousPath, CONTROLS, hasParentLink, parseGithubForge } from "./other-identity.ts";
import { plainForeign, wellFormedShadow } from "./select-history.ts";

/** Records an own row no tentative one may be read beside, whatever identity it carries: it is
 * authorship, a control, a parent link or a damaged shadow mark. */
export function noteOwn(row: Record<string, unknown>, own: boolean, doubts: Set<unknown>): void {
  if (!own) return;
  if (
    row.event === "implementation" ||
    hasParentLink(row) ||
    CONTROLS.some((field) => Boolean(row[field])) ||
    (row.ref_shadow !== undefined && !wellFormedShadow(row.ref_shadow))
  )
    doubts.add("guarded");
}

/** Records another repository's row: a tentative one, or the event Python prints an advisory about.
 * Selection compares both review events through Python's cap reader, which reports one mismatch. */
export function noteElsewhere(
  advised: boolean | "tentative",
  event: unknown,
  { selecting, passed, doubts }: { selecting: boolean; passed: Set<unknown>; doubts: Set<unknown> },
): void {
  if (advised === "tentative") doubts.add(advised);
  else if (advised) passed.add(selecting && event === "review-cap" ? "review-round" : event);
}

/** An uncertain row stops a call with review history of its own. A tentative one, which only
 * `select` passes, also yields to another repository's round or cap and to a guarded own row. */
export function requireSettled(
  doubts: ReadonlySet<unknown>,
  ownHistory: boolean,
  passed: ReadonlySet<unknown>,
): void {
  const tentative = doubts.has("tentative");
  if (
    ((tentative || doubts.has("uncertain")) && ownHistory) ||
    (tentative && (passed.has("review-round") || doubts.has("guarded")))
  )
    deferNow("other rows name the pull request");
}

export function dispatchReviewRow(
  row: Record<string, unknown>,
  subject: Subject,
): "same" | "distinct" | undefined {
  if (subject.numberedReview === undefined || !plainForeign(row)) return;
  if (row.ref_shadow !== undefined || row.component === "skill:agent-orchestration") return;
  const { path, number } = subject.numberedReview;
  const sameRepo =
    subject.aliases !== undefined && aliasRepo(row.repo, subject.aliases) === subject.repo;
  if (row.ref_identity === undefined)
    return sameRepo && row.ref === subject.ref ? "same" : undefined;
  const fact = provenReview(row, number);
  if (fact === undefined) return;
  if (sameRepo && fact.repoPath === path && fact.route === undefined) return "same";
  if (
    row.event === "review-cap" &&
    !sameRepo &&
    fact.repoPath !== path &&
    subject.elsewhere({ ...row, event: "review-round" }) === false
  )
    return "distinct";
  return undefined;
}

function provenReview(row: Record<string, unknown>, number: string) {
  const fact = parseGithubForge(row.ref_identity);
  if (fact === undefined) return;
  if (fact.kind !== "pr" || fact.itemId !== number || ambiguousPath(fact.repoPath)) return;
  const canonical = `github.com/${fact.repoPath}#${number}`;
  if (canonical.length >= 64 || (row.ref !== canonical && row.ref !== cleanRef(canonical))) return;
  return fact;
}
