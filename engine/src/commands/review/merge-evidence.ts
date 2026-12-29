// `merge-resolution` evidence validation for `review-round --merge-from`:
// ports the `merge=True` path of `validate_review_evidence` (`orch_review_receipts.py`) and
// `_check_range_diff`, `_range_diff_prerequisites`, `_checked_range_diffs` (`orch_review_ranges.py`).
import { family, loadCatalog, type Catalog } from "../../reviewer-selection/entry.ts";
import { optStr, orchCommand, type LandArgs } from "../landing/command.ts";
import {
  MergeChainVerificationError,
  PyValueError,
  fullMergeReviewError,
  inputRef,
  mergeUpdate,
  reviewCommit,
  verifyReviewMergeChain,
  type CommitRange,
  type Env,
  type Git,
  type Row,
} from "./merge-chain.ts";
import {
  hasRangeDiff,
  implementationReceipts,
  isSet,
  mergeSourceReviews,
  preservesPatch,
  resolveEarlierRows,
  reviewEntries,
  reviewOutcome,
  type Aliases,
  type ReviewOptions,
} from "./merge-patch.ts";
import { qualifyingReview, receiptModel } from "./qualifying.ts";
import { Defer } from "./report-text.ts";
import { reviewRowShape, runKey, shown, type Retry } from "./resolutions.ts";
import { catalogFile } from "./review-identity.ts";

export { preservesPatch, reviewEntries, reviewOutcome };
export type { ReviewOptions };

export interface MergeEvidenceContext {
  readonly git: Git;
  readonly repoDir: string;
  readonly path: string;
  readonly aliases: Aliases;
  readonly implementerRuns: ReadonlySet<string>;
  readonly orchestratorRuns: () => ReadonlySet<string>;
  readonly preserves: (source: CommitRange, target: CommitRange) => boolean;
  readonly requested?: readonly [unknown, unknown] | undefined;
  readonly a: LandArgs;
  readonly ap: string;
  readonly env?: Env;
  readonly chainAutomaticMerges: boolean;
  readonly crossFamilyHighRisk: boolean;
  readonly allowSameFamily: (fam: string, catalog: Catalog) => boolean;
}

interface CheckDeps {
  readonly ctx: MergeEvidenceContext;
  readonly options: ReviewOptions;
  readonly catalog: Catalog;
  readonly authorFor: (base: string, head: string) => Row;
  readonly authorRuns: ReadonlySet<string>;
}

const RESULTS: readonly unknown[] = ["clean", "findings", "regression", "design-gap"];
const FILES: readonly string[] = ["assets", "catalog", "ledger"];
const ROUND_TAIL =
  ' --run-id "$REVIEW_RUN_ID" --reviewer "$REVIEWER" --from-report "$REVIEW_REPORT_FILE" --evidence "$REVIEW_EVIDENCE"';

function mergeRetryCmd(ctx: MergeEvidenceContext, row: Row, authorModel?: string): string {
  const args = [
    "--repo-dir",
    ctx.repoDir,
    "--repo",
    String(row.repo),
    "--ref",
    inputRef(ctx.a, String(row.ref)),
    "--base",
    String(row.base),
    "--head",
    String(row.head),
    "--merge-from",
    `${String(row.old_base)}..${String(row.old_head)}`,
  ];
  let tail =
    ' --run-id "$REVIEW_RUN_ID" --reviewer "$REVIEWER" --result "$REVIEW_RESULT" --evidence "$REVIEW_EVIDENCE"';
  if (authorModel !== undefined) args.push("--implementer", authorModel);
  else tail = ' --implementer "$IMPLEMENTER"' + tail;
  return orchCommand(ctx.a, "review-round", args, FILES) + tail;
}

function scopeNeeded(
  ctx: MergeEvidenceContext,
  ref: string,
  base: string,
  head: string,
  retryCmd: string,
): string {
  const args = [
    "--repo",
    ctx.repoDir,
    "--base",
    base,
    "--head",
    head,
    "--ref",
    inputRef(ctx.a, ref),
  ];
  const scope =
    orchCommand(ctx.a, "scope", args, FILES) + ' --author "$AUTHOR" --author-role "$AUTHOR_ROLE"';
  return `record scope for ${base}..${head} with ${scope}; then record with ${retryCmd}`;
}

type AuthorResult =
  | { readonly ok: true; readonly author: Row; readonly fam: string }
  | { readonly ok: false; readonly base: string; readonly head: string };

function rangeDiffAuthor(
  authorFor: (base: string, head: string) => Row,
  catalog: Catalog,
  base: string,
  head: string,
): AuthorResult {
  const author = authorFor(base, head);
  const model = receiptModel(catalog, author);
  const [fam, id] = [family(model), model?.get("id")];
  const validRole = author.role === "implementer" || author.role === "orchestrator";
  if (fam === undefined || typeof id !== "string" || id === "" || !validRole)
    return { ok: false, base, head };
  return { ok: true, author: { ...author, model: id }, fam };
}

function checkPriorSource(
  old: CommitRange,
  ref: string,
  earlier: readonly (readonly [number, Row])[],
  prefixHeads: ReadonlySet<string>,
  deps: CheckDeps,
  retryCmd: string,
): string | undefined {
  const { ctx, catalog, authorFor, authorRuns } = deps;
  const oldReviews = earlier.filter(
    ([, p]) => p.base === old[0] && p.head === old[1] && p.dirty === false,
  );
  if (oldReviews.length === 0) {
    const args = [
      "--repo-dir",
      ctx.repoDir,
      "--ref",
      optStr(ctx.a, "ref") ?? "ITEM",
      "--base",
      old[0],
      "--head",
      old[1],
    ];
    const cmd =
      orchCommand(ctx.a, "review-round", args, FILES) +
      ' --implementer "$IMPLEMENTER"' +
      ROUND_TAIL;
    const accepted = ctx.crossFamilyHighRisk ? "cross-family" : "independent";
    return `record a ${accepted} review of ${old[0]}..${old[1]} before using --merge-from: ${cmd}`;
  }
  const oldAuth = rangeDiffAuthor(authorFor, catalog, old[0], old[1]);
  if (!oldAuth.ok) return scopeNeeded(ctx, ref, oldAuth.base, oldAuth.head, retryCmd);
  const unresolved = mergeSourceReviews(old, earlier, [...oldReviews], prefixHeads, ctx.preserves);
  if (typeof unresolved === "string") return unresolved;
  const qualifying = unresolved.filter(
    ([, r]) => r.base === old[0] && r.head === old[1] && !authorRuns.has(runKey(r.run_id) ?? ""),
  );
  const sameFamily = ctx.allowSameFamily(oldAuth.fam, catalog);
  const okOld = qualifyingReview(
    earlier.map(([, p]) => p),
    qualifying.map(([, p]) => p),
    catalog,
    oldAuth.author,
    oldAuth.fam,
    {
      sameFamilyRange: sameFamily ? ([old[0], old[1]] as readonly [unknown, unknown]) : undefined,
      verifiedTransitions: true,
    },
  );
  if (okOld !== undefined) return undefined;
  const rawRef = (oldReviews[0] ?? earlier[0])?.[1]?.ref;
  const refVal = typeof rawRef === "string" ? rawRef : "ITEM";
  const args = [
    "--repo-dir",
    ctx.repoDir,
    "--ref",
    refVal,
    "--base",
    old[0],
    "--head",
    old[1],
    "--implementer",
    String(oldAuth.author.model),
  ];
  const accepted = sameFamily ? "independent" : `cross-family outside ${oldAuth.fam}`;
  return `record a ${accepted} review of ${old[0]}..${old[1]} before using --merge-from: ${orchCommand(ctx.a, "review-round", args, FILES)}${ROUND_TAIL}`;
}

function checkCurrentMergeRow(
  row: Row,
  old: CommitRange,
  current: CommitRange,
  chaining: boolean,
  deps: CheckDeps,
  retryCmd: string,
): string | undefined {
  const { ctx, catalog, authorFor, authorRuns } = deps;
  const curAuth = rangeDiffAuthor(authorFor, catalog, current[0], current[1]);
  if (!curAuth.ok) return scopeNeeded(ctx, String(row.ref), curAuth.base, curAuth.head, retryCmd);
  if (!chaining && !mergeUpdate(ctx.git, old, current))
    return "use --merge-from only when HEAD merges the reviewed head and current base";
  if (row.implementer !== curAuth.author.model || row.author_family !== curAuth.fam)
    return `pass --implementer ${String(curAuth.author.model)} from the rebased range's scope receipt`;
  const sameFamily = ctx.allowSameFamily(curAuth.fam, catalog);
  if (authorRuns.has(runKey(row.run_id) ?? ""))
    return `review run ${String(row.run_id)} is an implementer run; use a distinct reviewer run: ${retryCmd}`;
  const okCur = qualifyingReview([row], [row], catalog, curAuth.author, curAuth.fam, {
    sameFamilyRange: sameFamily
      ? ([current[0], current[1]] as readonly [unknown, unknown])
      : undefined,
    verifiedTransitions: true,
  });
  const accepted = sameFamily
    ? "an independent reviewer"
    : `a cross-family reviewer outside ${curAuth.fam}`;
  return okCur === undefined
    ? `range-diff ${current[0]}..${current[1]} requires ${accepted}; record with ${retryCmd}`
    : undefined;
}

function checkMergeRow(
  row: Row,
  earlier: readonly (readonly [number, Row])[],
  deps: CheckDeps,
  retryCmd: string,
): string | undefined {
  const { ctx } = deps;
  if (isSet(row.resolves) && !isSet(row.delta_from))
    return "use --resolves with a full review or same-base delta that verifies the fixes";
  if (!reviewRowShape(row) || row.dirty !== false)
    return "record range-diff evidence on distinct committed ranges from a clean tree";
  if (!RESULTS.includes(row.result) || row.role !== "reviewer")
    return "record the range-diff with the independent reviewer's result";
  const old: CommitRange = [String(row.old_base), String(row.old_head)];
  const current: CommitRange = [String(row.base), String(row.head)];
  const chaining = ctx.chainAutomaticMerges;
  if (
    old[0] === old[1] ||
    current[0] === current[1] ||
    old[1] === current[1] ||
    (old[0] === current[0] && !chaining)
  )
    return "use two distinct, nonempty committed ranges for range-diff review";
  const prefixHeads = chaining
    ? verifyReviewMergeChain(ctx.git, ctx.repoDir, old, current, ctx.a, row, ctx.env)
    : new Set<string>();
  if (
    !chaining &&
    [old[0], old[1], current[0], current[1]].some((s) => reviewCommit(ctx.git, s) === undefined)
  )
    return "pass --repo-dir with all four range-diff commits";
  const priorErr = checkPriorSource(old, String(row.ref), earlier, prefixHeads, deps, retryCmd);
  return priorErr ?? checkCurrentMergeRow(row, old, current, chaining, deps, retryCmd);
}

function verifyEarlier(
  checked: readonly Row[],
  deps: CheckDeps,
): (readonly [number, Row])[] | string {
  const verified: (readonly [number, Row])[] = [];
  for (let i = 0; i < checked.length; i++) {
    const row = checked[i] as Row;
    for (const k of ["base", "head", "delta_from"])
      if (row[k] !== undefined && row[k] !== null && typeof row[k] !== "string")
        return `repair the malformed review round ${shown(isSet(row.run_id) ? row.run_id : "unrecorded")}; ${k} must be a commit SHA`;
    if (hasRangeDiff(row)) {
      const impl = typeof row.implementer === "string" ? row.implementer : undefined;
      try {
        if (checkMergeRow(row, verified, deps, mergeRetryCmd(deps.ctx, row, impl)) !== undefined)
          continue;
      } catch (error) {
        if (error instanceof PyValueError) continue;
        throw error;
      }
    }
    verified.push([i + 1, row]);
  }
  return verified;
}

/** Validates `scope: "merge-resolution"` evidence matching `validate_review_evidence` in Python. */
export function validateMergeEvidence(
  effective: Row,
  n: number,
  rows: readonly Row[],
  explicit: readonly string[],
  options: ReviewOptions,
  retry: Retry,
  ctx: MergeEvidenceContext,
): string | undefined {
  const earlierRaw = rows.slice(0, n - 1);
  if (earlierRaw.some((r) => isSet(r.delta_from) || r.scope === "range-diff"))
    throw new Defer("range-diff evidence verification is not ported");
  const authorFor = implementationReceipts(
    ctx.path,
    String(effective.repo),
    String(effective.ref),
    ctx.aliases,
  );
  const authorRuns = new Set<string>([...ctx.implementerRuns, ...ctx.orchestratorRuns()]);
  let catalog: Catalog;
  try {
    catalog = loadCatalog(catalogFile(ctx.a.catalog), ctx.ap);
  } catch (error) {
    if (error instanceof Defer) throw error;
    return "pass a readable --catalog for range-diff evidence";
  }
  const deps: CheckDeps = { ctx, options, catalog, authorFor, authorRuns };
  const verified = verifyEarlier(
    resolveEarlierRows(earlierRaw, options, ctx.implementerRuns),
    deps,
  );
  if (typeof verified === "string") return verified;
  if (explicit.length > 0 && !isSet(effective.delta_from))
    return `review ${String(effective.run_id)} covers only the range-diff; record a full review with ${retry(effective, explicit)}`;
  const impl = Object.hasOwn(effective, "implementer") ? String(effective.implementer) : "MODEL";
  try {
    return checkMergeRow(effective, verified, deps, mergeRetryCmd(ctx, effective, impl));
  } catch (error) {
    if (error instanceof MergeChainVerificationError && ctx.requested !== undefined)
      throw fullMergeReviewError(
        ctx.a,
        ctx.repoDir,
        String(effective.repo),
        String(effective.ref),
        [String(ctx.requested[0]), String(ctx.requested[1])],
        error.diagnostic,
      );
    throw error;
  }
}
