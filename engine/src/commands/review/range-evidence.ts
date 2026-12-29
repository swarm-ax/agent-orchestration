// NP-1c-2: validate_review_evidence, _checked_range_diffs, _check_range_diff, and _delta_resolution_issues.
import { family, type Catalog } from "../../reviewer-selection/entry.ts";
import type { LandArgs } from "../landing/command.ts";
import { strict, VersionObservation } from "../landing/version-observation.ts";
import { numberedRounds } from "./outcome.ts";
import { qualifyingReview, receiptModel } from "./qualifying.ts";
import * as g from "./range-delta-git.ts";
import * as rd from "./range-diff-git.ts";
import { Defer } from "./report-text.ts";
import { checkResolutions, resolutionTarget, runKey, type Retry } from "./resolutions.ts";

export { checkResolutions, Defer, runKey, type Retry };
export { reviewOutcome, truthy, type ReviewOptions, type Row } from "./range-delta-git.ts";
type Row = g.Row;
type Range = g.Range;
type Options = g.Options;
type NumRow = readonly [number, Row];

export interface RangeEvidenceContext {
  readonly git: g.Git;
  readonly repoDir: string;
  readonly commandArgs: LandArgs;
  readonly catalog: () => Catalog;
  readonly authorFor: (base: string, head: string) => Row;
  readonly implementerRuns: ReadonlySet<string>;
  readonly rangeAuthorRuns: ReadonlySet<string>;
  readonly allowSameFamily: (fam: string) => boolean;
  readonly chainAutomaticMerges?: boolean;
  readonly crossFamilyHighRisk?: unknown;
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

function findOldReady(
  ctx: RangeEvidenceContext,
  row: Row,
  earlier: readonly NumRow[],
  old: Range,
  options: Options,
): { ready: readonly NumRow[]; ref: string } {
  const obs = new VersionObservation(ctx.git, ctx.repoDir, String(row.ref));
  const matchOld = earlier.filter(
    ([, p]) =>
      p.dirty === false &&
      ((p.base === old[0] && p.head === old[1]) ||
        (g.isSha(p.base) && g.isSha(p.head) && obs.preserves([p.base, p.head], old))),
  );
  const resolved = new Set(
    matchOld.flatMap(([, p]) => (!g.hasRangeDiff(p) || g.truthy(p.delta_from) ? g.resList(p) : [])),
  );
  const active = matchOld.filter(([, p]) => !resolved.has(String(p.run_id)));
  if (active.some(([m, p]) => g.blocks(p, m, options)))
    g.fail(`resolve all findings on ${old[0]}..${old[1]} before using --rebase-from`);
  const ready = active.filter(
    ([m, p]) => !g.blocks(p, m, options) && !g.truthy(p._implementer_run),
  );
  if (matchOld.length === 0 && ready.length === 0) {
    const kind = g.truthy(ctx.crossFamilyHighRisk) ? "cross-family" : "independent";
    const cmd = rd.sourceCmd(ctx, strOr(ctx.commandArgs.ref, "ITEM"), old);
    g.fail(
      `record a clean ${kind} review of ${old[0]}..${old[1]} before using --rebase-from: ${cmd}`,
    );
  }
  return { ready, ref: strOr(matchOld[0]?.[1].ref ?? earlier[0]?.[1].ref, "ITEM") };
}

function checkRangeDiff(
  ctx: RangeEvidenceContext,
  row: Row,
  earlier: readonly NumRow[],
  options: Options,
  retryCommand?: string,
): void {
  const [old, cur] = rd.checkRangeDiffShape(ctx, row);
  const [models, { ready, ref: oldRef }] = [
    ctx.catalog(),
    findOldReady(ctx, row, earlier, old, options),
  ];
  const retry = retryCommand ?? rd.rebaseCmd(ctx, row, old, cur, rd.authorObj(row));
  const oldAuth = readScopeAuthor(ctx, models, row, old, retry);
  const qual = ready.filter(([, p]) => !ctx.rangeAuthorRuns.has(runKey(p.run_id) ?? ""));
  const oldSame = ctx.allowSameFamily(oldAuth.fam);
  const oldOk = qualifyingReview(
    earlier.map(([, p]) => p),
    qual.map(([, p]) => p),
    models,
    oldAuth.author,
    oldAuth.fam,
    {
      sameFamilyRange: oldSame ? ([old[0], old[1]] as readonly [unknown, unknown]) : undefined,
      verifiedTransitions: true,
    },
  );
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
  const curSame = ctx.allowSameFamily(curAuth.fam);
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

function checkedRangeDiffs(
  ctx: RangeEvidenceContext,
  earlier: readonly Row[],
  options: Options,
): readonly NumRow[] {
  const counts = numberedRounds(earlier, { round_counting: options.round_counting });
  const seen = new Map<string, readonly [Row, number]>();
  const checked = earlier.map((raw, idx) => {
    const [num, rk] = [idx + 1, runKey(raw.run_id)];
    const row: Record<string, unknown> = {
      ...raw,
      _cap_round: counts[idx] ?? 0,
      _implementer_run: rk !== undefined && ctx.implementerRuns.has(rk),
    };
    if (Object.hasOwn(row, "resolves") && (!g.hasRangeDiff(row) || g.truthy(row.delta_from)))
      row.resolves = g.filterRowResolves(
        ctx.git,
        ctx.repoDir,
        row,
        num,
        seen,
        earlier.slice(0, idx),
        options,
      );
    if (typeof raw.run_id === "string" && resolutionTarget(row)) seen.set(raw.run_id, [row, num]);
    return row;
  });
  const [verified, rej, ver, lin] = [
    [] as [number, Row][],
    new Set<string>(),
    new Set<string>(),
    new Set<string>(),
  ];
  for (let idx = 0; idx < checked.length; idx++) {
    const [num, r] = [idx + 1, checked[idx] ?? {}];
    const exKey = g.rKey(r.base, r.head);
    try {
      if (g.hasRangeDiff(r)) {
        checkRangeDiff(ctx, r, verified, options);
        if (g.truthy(r.delta_from)) lin.add(exKey);
      } else if (g.truthy(r.delta_from)) {
        const pred = g.rKey(r.base, r.delta_from);
        if (rej.has(pred) && !ver.has(pred)) g.fail("repair range-diff evidence");
        if (lin.has(pred)) {
          if (!g.linearDelta(ctx.git, String(r.delta_from), String(r.head)))
            g.fail("non-linear delta");
          if (r.dirty === false) lin.add(exKey);
        }
      }
      verified.push([num, r]);
      if (r.dirty === false) ver.add(exKey);
    } catch (err) {
      if (!(err instanceof g.EvidenceError)) throw err;
      if (r.dirty === false && typeof r.base === "string" && typeof r.head === "string")
        rej.add(exKey);
    }
  }
  return verified;
}

function checkEffectiveRangeDiff(
  ctx: RangeEvidenceContext,
  e: Row,
  earlier: readonly Row[],
  explicit: readonly string[],
  options: Options,
  retry: Retry,
): readonly Row[] {
  const verified = checkedRangeDiffs(ctx, earlier, options);
  if (explicit.length > 0 && !g.truthy(e.delta_from)) {
    if (e.scope === "range-diff") {
      const priors = new Map<string, Row>();
      for (const r of earlier)
        if (r.base !== e.base && resolutionTarget(r)) priors.set(runKey(r.run_id) ?? "", r);
      const keys = explicit.map((run) => runKey(run) ?? "");
      if (keys.every((k) => k !== "" && priors.has(k))) {
        const list = keys.map((k) => priors.get(k) ?? {});
        g.fail(rd.rebasedResolutionAction(ctx, e, [String(e.base), String(e.head)], list));
      }
    }
    g.fail(
      `review ${String(e.run_id)} covers only the range-diff; record a full review with ${retry(e, explicit)}`,
    );
  }
  const cmd = rd.rebaseCmd(
    ctx,
    e,
    [String(e.old_base), String(e.old_head)],
    [String(e.base), String(e.head)],
    {
      model: strOr(e.implementer, "MODEL"),
    },
  );
  checkRangeDiff(ctx, e, verified, options, cmd);
  return verified.map(([, r]) => r);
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
  if ((rangeDiff || explicit.length > 0) && earlier.some((r) => r.scope === "merge-resolution"))
    defer("merge-resolution resolution history is not ported");
  try {
    const history = rangeDiff
      ? checkEffectiveRangeDiff(ctx, e, earlier, explicit, options, retry)
      : earlier;
    if (explicit.length === 0) return undefined;
    const c = checkResolutions(e, n, options, explicit, rows, retry);
    if (c.kind === "invalid") return c.message;
    if (g.truthy(e.delta_from)) {
      const adv = rd.emptyDeltaAction(ctx, e, c.resolutions, options, history);
      if (adv !== undefined) return `hold review; ${adv}`;
    }
    rd.validateResolutionRanges(ctx, e, c.resolutions, options, history);
    return undefined;
  } catch (err) {
    if (err instanceof g.EvidenceError) return err.message;
    throw err;
  }
}
