import * as rev from "../review/entry.ts";
import { defer } from "../review/node-round-helpers.ts";
import { contributingScope, type ScopeContext } from "./contributing-scope.ts";
import * as p9a from "./entry-p9a.ts";
import * as ld from "./entry.ts";
import { fullRanges } from "./full-ranges.ts";
import type { RC } from "./node-review-context.ts";
import { LandingAdviceError } from "./review-evidence.ts";
type Row = rev.Row;

export function matchRange(
  rc: RC,
  ctx: ScopeContext,
  rows: readonly Row[],
  allow: boolean,
): ReturnType<typeof fullRanges> {
  const [bArg, hArg, p] = [ld.optStr(rc.a, "base"), ld.optStr(rc.a, "head"), rc.pol.lp];
  if (bArg === undefined || !rev.isCommitSha(bArg.toLowerCase())) return defer("non-full --base");
  const [base, head] = [rev.reviewCommit(rc.git, bArg), rev.reviewCommit(rc.git, hArg ?? "HEAD")];
  if (base === undefined || head === undefined) return defer("unresolvable range");
  if (allow && rows.length === 0) return { reviews: [], head, lines: [], inheritedFindings: [] };
  const badLeg = (r: Row) => r.ref === p.legacyItem?.ref && (r.base !== base || r.head !== head);
  if (p.legacyItem && rows.some(badLeg))
    throw new ld.LandingError("record a full independent review of the exact landing range");
  contributingScope(rc, ctx, rows, { base, head });
  if (rows.length) return fullRanges(rc, rows, base, head);
  const fix = p9a.landingReviewFix(rc.a, rc.pre.repoDir, p.repo, p.ref, base, head);
  const al = `ask the owner to decide whether to map that name to ${p.repo} in preferences.ledger.repo_aliases`;
  const t = ` for ledger repository ${p.repo}; if already recorded under another name, ${al}`;
  const m = `record a full review of ${base}..${head}${p.fixedRepo ? t : ""}`;
  throw new LandingAdviceError(m, [fix]);
}
