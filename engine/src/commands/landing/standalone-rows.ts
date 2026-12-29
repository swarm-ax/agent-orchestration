/** Which scope claims can stay in the landing snapshot without further identity checks. */
import * as rev from "../review/entry.ts";
import * as ld from "./entry.ts";
import { discover } from "./ledger-witnesses.ts";

/** A named project's own plain claim, skipped as a forge item's is. */
export function benignOwn(r: rev.Row, p: ld.LandingPolicy): boolean {
  const claims = r.event === "implementation" || r.event === "select";
  if (!claims || !p.fixedRepo || r.ref !== p.ref || ld.aliasRepo(r.repo, p.aliases) !== p.repo)
    return false;
  const blocked = [r.blocking, r.disputed_authorship, r.author_conflict, r.findings, r.result];
  return !blocked.some((value) => rev.truthy(value));
}

const related = [
  "parent_digest",
  "parent_row_id",
  "parent_conflict",
  "amendment_of",
  "amends",
  "candidate_parent",
  "moved_from",
  "rehomed_from",
  "cap_decision",
  "disputed_authorship",
  "author_conflict",
  "linked_issues",
  "pin",
  "pinned",
  "obligation",
  "obligations",
  "disappearing_obligation",
  "old_base",
  "old_head",
  "delta_from",
  "candidate_sha256",
  "candidate_manifest_sha256",
];

/**
 * Called inside checkIdentity, which has already compared any stored local
 * identity. Only relax the scope-event barrier for an exact checkout label.
 * The author, receipt and policy readers still consume the original entries.
 */
export function localScopeClaim(
  a: ld.LandArgs,
  p: ld.LandingPolicy,
  row: rev.Row,
  base: string,
  head: string | undefined,
): boolean {
  if (!benignOwn(row, p) || p.repo === null || row.repo !== p.repo || !p.trustedNames.has(p.repo))
    return false;
  if (
    a["ref"] !== p.ref ||
    row.dirty === true ||
    rev.truthy(row.foreign_clean) ||
    rev.truthy(row.is_foreign_clean) ||
    ld.usesLandingForge(a) ||
    ld.named(a, "plan_ref") ||
    !ld.isPlainRef(p.ref) ||
    discover(p.ref, {}).shape !== "local" ||
    related.some((key) => Object.hasOwn(row, key))
  )
    return false;
  if (row.base === undefined && row.head === undefined) return true;
  return head !== undefined && row.base === base && row.head === head;
}
