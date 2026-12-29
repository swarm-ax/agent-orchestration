// The rounds that prove a landing range, on the first decision and when a plan is decided again.
import type { Catalog } from "../../reviewer-selection/entry.ts";
import * as rev from "../review/entry.ts";
import { defer } from "../review/node-round-helpers.ts";
import { contributingScope, type ScopeContext } from "./contributing-scope.ts";
import * as p9a from "./entry-p9a.ts";
import * as ld from "./entry.ts";
import { fullRanges } from "./full-ranges.ts";
import type { RC } from "./node-review-context.ts";
import { matchBound, projectPlan } from "./plan-projection.ts";
import { LandingAdviceError } from "./review-evidence.ts";

type Row = rev.Row;
type MatchedRange = ReturnType<typeof fullRanges>;

export function matchRange(
  rc: RC,
  ctx: ScopeContext,
  rows: readonly Row[],
  allow: boolean,
  chain: Record<string, unknown>,
): MatchedRange {
  const [bArg, hArg, p] = [ld.optStr(rc.a, "base"), ld.optStr(rc.a, "head"), rc.pol.lp];
  if (bArg === undefined || !rev.isCommitSha(bArg.toLowerCase())) return defer("non-full --base");
  const [base, head] = [rev.reviewCommit(rc.git, bArg), rev.reviewCommit(rc.git, hArg ?? "HEAD")];
  if (base === undefined || head === undefined) return defer("unresolvable range");
  if (allow && rows.length === 0) return { reviews: [], head, lines: [], inheritedFindings: [] };
  const badLeg = (r: Row) => r.ref === p.legacyItem?.ref && (r.base !== base || r.head !== head);
  if (p.legacyItem && rows.some(badLeg))
    throw new ld.LandingError("record a full independent review of the exact landing range");
  // checkEffects sends conflicting receipts of a merge history to Python, after its own holds.
  if (rc.mergeHistory?.active !== true) contributingScope(rc, ctx, rows, { base, head });
  if (rows.length) return fullRanges(rc, rows, base, head, false, undefined, chain);
  const fix = p9a.landingReviewFix(rc.a, rc.pre.repoDir, p.repo, p.ref, base, head);
  const al = `ask the owner to decide whether to map that name to ${p.repo} in preferences.ledger.repo_aliases`;
  const t = ` for ledger repository ${p.repo}; if already recorded under another name, ${al}`;
  const m = `record a full review of ${base}..${head}${p.fixedRepo ? t : ""}`;
  throw new LandingAdviceError(m, [fix]);
}
/** A range hold leaves nothing that approves; the decision that follows names it. */
function projectedRange(
  rc: RC,
  rows: readonly Row[],
): Pick<MatchedRange, "reviews" | "inheritedFindings"> {
  const none = { reviews: [], inheritedFindings: [] };
  if (rows.length === 0) return none;
  try {
    return fullRanges(rc, rows, String(rc.a["base"]), String(rc.a["head"]));
  } catch (error) {
    if (error instanceof ld.LandingError) return none;
    throw error;
  }
}
/** The rounds of a plan decided again: one without a range proves nothing about this landing. */
export function planRange(
  rows: readonly Row[],
  match: (bound: readonly Row[]) => MatchedRange,
): MatchedRange {
  const { found, reviews, unbound } = matchBound(rows, match);
  if (unbound)
    throw new ld.LandingError("record range evidence for the latest unbound review before landing");
  return { ...found, reviews };
}

type Facts = Omit<Parameters<typeof projectPlan>[3], "policy" | "loadCatalog" | "matchRange">;
/** Gives the session the projection of this landing, read again from each ledger. */
export function bindPlan(
  plan: RC["plan"],
  rcOf: (entries: readonly rev.Entry[]) => RC,
  facts: () => Facts,
  catalog: Catalog,
): void {
  plan?.bind((entries) => {
    const rc = rcOf(entries);
    return projectPlan(rc.a, rc.pol.lp.repo, entries, {
      ...facts(),
      policy: rc.pol.lp,
      loadCatalog: () => catalog,
      matchRange: (rows) => projectedRange(rc, rows),
    });
  });
}
