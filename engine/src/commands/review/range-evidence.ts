// NP-1c-2: validate_review_evidence, _checked_range_diffs, _check_range_diff, and _delta_resolution_issues.
import { family, type Catalog } from "../../reviewer-selection/entry.ts";
import type { LandArgs } from "../landing/command.ts";
import { strict } from "../landing/version-observation.ts";
import { qualifyingReview, receiptModel } from "./qualifying.ts";
import * as g from "./range-delta-git.ts";
import * as rd from "./range-diff-git.ts";
import { prepareFullHistory } from "./range-full-history.ts";
import { checkTextHistory, deferTextHistory } from "./range-text-history.ts";
import { Defer } from "./report-text.ts";
import { checkResolutions, reviewRowShape, runKey, type Retry } from "./resolutions.ts";

type Row = g.Row;
type Range = g.Range;
type Options = g.Options;

export interface RangeEvidenceContext {
  readonly git: g.Git;
  readonly repoDir: string;
  readonly commandArgs: LandArgs;
  readonly catalog: () => Catalog;
  readonly authorFor: (base: string, head: string) => Row;

  readonly implementerRuns: ReadonlySet<string>;
  readonly rangeAuthorRuns: ReadonlySet<string>;
  readonly allowSameFamily: (fam: string, catalog: Catalog) => boolean;
  readonly chainAutomaticMerges?: boolean;
  readonly crossFamilyHighRisk?: unknown;
  readonly textOnlyPaths: unknown;
}

const defer = (msg: string): never => {
  throw new Defer(msg);
};
const strOr = (v: unknown, fallback: string): string =>
  typeof v === "string" && v !== "" ? v : fallback;

function readScopeAuthor(
  ctx: RangeEvidenceContext,
  models: Catalog,
  row: Row,
  span: Range,
  retry: string,
): { author: Row; fam: string } {
  const raw = ctx.authorFor(span[0], span[1]);
  const mod = receiptModel(models, raw);
  const fam = family(mod);
  if (fam === undefined || !["implementer", "orchestrator"].includes(String(raw.role))) {
    const sc = g.committedScopeCommand(
      ctx.commandArgs,
      ctx.repoDir,
      String(row.ref),
      span[0],
      span[1],
    );
    g.fail(`record scope for ${span[0]}..${span[1]} with ${sc}; then record with ${retry}`);
  }
  const id = mod?.get("id");
  return { author: { ...raw, model: typeof id === "string" ? id : "" }, fam };
}

// Keep the direct path for clean reviews, including current delta and resolution requests.
function directReviews(
  ctx: RangeEvidenceContext,
  earlier: readonly Row[],
  row: Row,
  explicit: readonly string[],
): readonly Row[] | ((options: Options) => readonly Row[]) {
  const old: Range = [String(row.old_base), String(row.old_head)];
  const paths: readonly unknown[] = Array.isArray(ctx.textOnlyPaths) ? ctx.textOnlyPaths : [];
  if (
    earlier.some(
      (p) =>
        Object.hasOwn(p, "delta_from") ||
        g.hasRangeDiff(p) ||
        !g.truthy(p.base) ||
        p.dirty !== false ||
        p.result !== "clean" ||
        g.truthy(p.finding_classes) ||
        g.truthy(p.carb_decision) ||
        p.role !== "reviewer" ||
        !reviewRowShape(p) ||
        runKey(p.run_id) === undefined ||
        Object.hasOwn(p, "unexecuted") ||
        g.truthy(p.resolves) ||
        g.truthy(p.cap_decision),
    )
  ) {
    if (explicit.length === 0 && !Object.hasOwn(row, "delta_from"))
      return prepareFullHistory(ctx, earlier, old, paths);
    if (paths.length > 0) return deferTextHistory();
    return defer("complex historical rebase-from needs Python");
  }
  if (paths.length > 0) {
    if (
      explicit.length > 0 ||
      Object.hasOwn(row, "delta_from") ||
      earlier.some((prior) => Object.hasOwn(prior, "resolves") && !Array.isArray(prior.resolves))
    )
      return deferTextHistory();
    checkTextHistory(ctx.git, earlier, old, paths);
    return earlier.filter((prior) => !ctx.implementerRuns.has(runKey(prior.run_id) ?? ""));
  }
  const exact = (p: Row) => p.base === old[0] && p.head === old[1];
  if (earlier.some((p) => !exact(p))) {
    if (explicit.length === 0 && !Object.hasOwn(row, "delta_from"))
      return prepareFullHistory(ctx, earlier, old, paths);
    defer("non-exact historical rebase-from needs Python");
  }
  return earlier;
}

function checkRangeDiff(
  ctx: RangeEvidenceContext,
  row: Row,
  earlier: readonly Row[],
  explicit: readonly string[],
  retryReview: Retry,
  options: Options,
): void {
  const direct = directReviews(ctx, earlier, row, explicit);
  if (explicit.length > 0 && !g.truthy(row.delta_from))
    g.fail(
      `review ${String(row.run_id)} covers only the range-diff; record a full review with ${retryReview(row, explicit)}`,
    );
  const [old, cur] = rd.checkRangeDiffShape(ctx, row);
  const ready = typeof direct === "function" ? direct(options) : direct;
  const exact = earlier.find((p) => p.base === old[0] && p.head === old[1] && p.dirty === false);
  if (ready.length === 0 && exact === undefined) {
    const kind = g.truthy(ctx.crossFamilyHighRisk) ? "cross-family" : "independent";
    const cmd = rd.sourceCmd(ctx, strOr(ctx.commandArgs.ref, "ITEM"), old);
    g.fail(
      `record a clean ${kind} review of ${old[0]}..${old[1]} before using --rebase-from: ${cmd}`,
    );
  }
  const models = ctx.catalog();
  const oldRef = strOr((exact ?? earlier[0])?.ref, "ITEM");
  const retry = rd.rebaseCmd(ctx, row, old, cur, { model: strOr(row.implementer, "MODEL") });
  const oldAuth = readScopeAuthor(ctx, models, row, old, retry);
  const qual = ready.filter((p) => !ctx.rangeAuthorRuns.has(runKey(p.run_id) ?? ""));
  const oldSame = ctx.allowSameFamily(oldAuth.fam, models);
  const oldOk = qualifyingReview(earlier, qual, models, oldAuth.author, oldAuth.fam, {
    sameFamilyRange: oldSame ? ([old[0], old[1]] as readonly [unknown, unknown]) : undefined,
    verifiedTransitions: true,
  });
  if (oldOk === undefined) {
    const acc = oldSame ? "clean independent" : `clean cross-family outside ${oldAuth.fam}`;
    const cmd = rd.sourceCmd(ctx, oldRef, old, String(oldAuth.author.model));
    g.fail(`record a ${acc} review of ${old[0]}..${old[1]} before using --rebase-from: ${cmd}`);
  }
  const curAuth = readScopeAuthor(ctx, models, row, cur, retry);
  const targetEnd = g.truthy(row.delta_from) ? String(row.delta_from) : cur[1];
  rd.rangeDiffPair(ctx, old, [cur[0], targetEnd], row);
  if (row.implementer !== curAuth.author.model || row.author_family !== curAuth.fam)
    g.fail(
      `pass --implementer ${String(curAuth.author.model)} from the rebased range's scope receipt`,
    );
  if (ctx.rangeAuthorRuns.has(runKey(row.run_id) ?? ""))
    g.fail(
      `review run ${String(row.run_id)} is an implementer run; use a distinct reviewer run: ${retry}`,
    );
  const curSame = ctx.allowSameFamily(curAuth.fam, models);
  const curOk = qualifyingReview([row], [row], models, curAuth.author, curAuth.fam, {
    sameFamilyRange: curSame ? ([cur[0], cur[1]] as readonly [unknown, unknown]) : undefined,
    verifiedTransitions: true,
  });
  if (curOk === undefined) {
    const acc = curSame
      ? "an independent reviewer"
      : `a cross-family reviewer outside ${curAuth.fam}`;
    g.fail(`range-diff ${cur[0]}..${cur[1]} requires ${acc}; record with ${retry}`);
  }
}

export function validateRangeEvidence(
  rawCtx: RangeEvidenceContext,
  i: {
    effective: Row;
    n: number;
    rows: readonly Row[];
    explicit: readonly string[];
    options: Options;
    retry: Retry;
  },
): string | undefined {
  const ctx: RangeEvidenceContext = { ...rawCtx, git: strict(rawCtx.git) };
  const { effective: e, n, rows, explicit, options, retry } = i;
  const rangeDiff = g.hasRangeDiff(e);
  if (e.scope === "merge-resolution") defer("--merge-from is not ported");
  const earlier = rows.slice(0, n - 1);
  if (!rangeDiff && explicit.length > 0 && earlier.some((r) => r.scope === "merge-resolution"))
    defer("merge-resolution resolution history is not ported");
  try {
    if (rangeDiff) checkRangeDiff(ctx, e, earlier, explicit, retry, options);
    if (explicit.length === 0) return undefined;
    const c = checkResolutions(e, n, options, explicit, rows, retry);
    if (c.kind === "invalid") return c.message;
    if (g.truthy(e.delta_from)) {
      const adv = rd.emptyDeltaAction(ctx, e, c.resolutions, options, earlier);
      if (adv !== undefined) return `hold review; ${adv}`;
    }
    rd.validateResolutionRanges(ctx, e, c.resolutions, options, earlier);
    return undefined;
  } catch (err) {
    if (err instanceof g.EvidenceError || err instanceof g.PyValueError) return err.message;
    throw err;
  }
}
