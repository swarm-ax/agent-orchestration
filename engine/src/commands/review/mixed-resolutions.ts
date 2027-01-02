// Merge-aware resolution range, delta coverage, and merge-source delta checks.
import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { VersionObservation } from "../landing/version-observation.ts";
import { hasFullCoverage } from "./coverage.ts";
import { isCommitSha, REMERGE_FLAGS, type CommitRange, type Git, type Row } from "./merge-chain.ts";
import { hasRangeDiff, isSet, reviewOutcome, type ReviewOptions } from "./merge-patch.ts";
import * as g from "./range-delta-git.ts";
import * as rd from "./range-diff-git.ts";
import { Defer } from "./report-text.ts";
import * as res from "./resolutions.ts";
import type { FixSpec } from "./review-round.ts";

type Range = CommitRange;
type Opts = ReviewOptions;
type Num = readonly [number, Row];
type Ctx = rd.PairCtx;

const isStr = (v: unknown): v is string => typeof v === "string";
const okOut = (r: Row, n: number, o: Opts) =>
  ["clean", "nonblocking"].includes(reviewOutcome(r, n, o));
const list = (v: unknown) => (Array.isArray(v) ? (v as unknown[]).filter(isStr) : []);
const rnd = (r: Row) => (typeof r._cap_round === "number" ? r._cap_round : 1);
const keyOf = (v: unknown) => res.runKey(v) ?? "";
const mergeOk = (r: Row, o: Opts, n: number) =>
  r.scope === "merge-resolution" &&
  !Object.hasOwn(r, "unexecuted") &&
  !isSet(r._implementer_run) &&
  r.dirty === false &&
  res.reviewRowShape(r) &&
  !g.blocks(r, n, o);

export function fixCmd(
  c: Pick<Ctx, "commandArgs" | "repoDir">,
  r: Row,
  over: Partial<FixSpec> = {},
  amend?: string,
): string {
  const [repo, ref, base, head] = [String(r.repo), String(r.ref), r.base, r.head];
  const s = { repoDir: c.repoDir, repo, ref, base, head, delta: null, rebase: null, resolves: [] };
  return g.reviewFixCommand(c.commandArgs, { ...s, ...over }, amend);
}

export function checkReviewedExternalMerge(msg: string, rows: readonly Row[], o: Opts): void {
  const at = msg.indexOf("spans unreviewed merge ");
  if (at < 0) return;
  const sha = msg.slice(at + 23).split(";")[0];
  if (rows.some((p) => p.head === sha && mergeOk(p, o, rnd(p))))
    throw new Defer("reviewed external merge in delta needs Python");
}

const NON_CLEAN = new Set<unknown>(g.REVIEW_RESULTS.slice(1));

function intermediateRanges(
  git: Git,
  dir: string,
  allRows: readonly Row[],
  b: string,
  s: string,
  e: string,
  out: Set<string>,
): void {
  if (dir === "" || s === e || !isCommitSha(s) || !isCommitSha(e)) return;
  const cands = new Set<string>();
  for (const r of allRows)
    if (
      r.base === b &&
      r.dirty === false &&
      r.head !== s &&
      r.head !== e &&
      NON_CLEAN.has(r.result)
    )
      cands.add(String(r.head));
  if (cands.size === 0) return;
  const rv = git(["rev-list", "--ancestry-path", `${s}..${e}`]);
  if (rv.code !== 0) {
    const fetch = ["git", "-C", dir, "fetch", "--all"].map(shellQuote).join(" ");
    g.fail(`restore the Git history for delta ${s}..${e} with ${fetch} and retry`);
  }
  for (const sha of rv.text.split("\n")) if (cands.has(sha)) out.add(g.rKey(b, sha));
}

function deltaCov(
  git: Git,
  dir: string,
  allRows: readonly Row[],
  earlierRows: readonly Row[],
  b: string,
  s: string,
  e: string,
): { readonly ranges: Set<string>; readonly history: readonly Row[] } {
  const ranges = new Set<string>([g.rKey(b, s)]);
  const history: Row[] = [];
  for (const r of [...earlierRows].reverse()) {
    if (r.dirty !== false || !ranges.has(g.rKey(r.base, r.head))) continue;
    history.push(r);
    if (isSet(r.delta_from)) ranges.add(g.rKey(r.base, r.delta_from));
    if (r.scope === "merge-resolution" && r.result === "clean")
      ranges.add(g.rKey(r.old_base, r.old_head));
  }
  intermediateRanges(git, dir, allRows, b, s, e, ranges);
  for (const r of history)
    if (isSet(r.delta_from))
      intermediateRanges(
        git,
        dir,
        allRows,
        String(r.base),
        String(r.delta_from),
        String(r.head),
        ranges,
      );
  return { ranges, history };
}

function mergeSources(git: Git, cur: Range, rows: readonly Row[], o: Opts) {
  const edges = new Map<string, string[]>();
  for (const r of rows) {
    if (!mergeOk(r, o, rnd(r))) continue;
    const d = g.rKey(r.base, r.head);
    edges.set(d, [...(edges.get(d) ?? []), g.rKey(r.old_base, r.old_head)]);
  }
  const q = [...edges.keys()].filter((d) => {
    const [b, h] = d.split("\0") as [string, string];
    return b === cur[0] && (h === cur[1] || g.linearDelta(git, h, cur[1]));
  });
  const out = new Set<string>();
  for (let d = q.pop(); d !== undefined; d = q.pop())
    for (const e of edges.get(d) ?? [])
      if (!out.has(e)) {
        out.add(e);
        q.push(e);
      }
  return out;
}

function deltaAction(
  ctx: Ctx,
  [n, row, runs]: [number, Row, string[] | null],
  earlier: readonly Num[],
  o: Opts,
) {
  const d = String(row.delta_from);
  if (runs === null)
    return `restore the review of ${d} or review the full range and record with ${fixCmd(ctx, row)}`;
  const ids = new Set(runs.map(keyOf));
  const tgts = earlier.filter(([, x]) => ids.has(keyOf(x.run_id)) && res.resolutionTarget(x));
  const empty = rd.emptyDeltaAction(
    ctx,
    row,
    tgts,
    o,
    earlier.map(([, r]) => r),
  );
  if (empty !== undefined) return empty;
  const rb: readonly [unknown, unknown] | null =
    row.scope === "range-diff" ? [row.old_base, row.old_head] : null;
  const cmd = fixCmd(ctx, row, { delta: d, rebase: rb, resolves: runs });
  const act = `re-review ${d}..${String(row.head)} for ${runs.join(", ")} and record with ${cmd}`;
  const seen = new Set(list(row.resolves));
  const miss = runs.filter((id) => !seen.has(id)).sort();
  const ready = miss.length > 0 && isSet(row.run_id) && !isSet(row._implementer_run);
  if (!ready || !res.resolutionSourceReady(row, n, o)) return act;
  const ok = new Set<string>();
  for (const [m, x] of earlier)
    if (m < n && res.resolutionTarget(x) && res.resolutionIssue(row, x, m, o) === undefined)
      ok.add(keyOf(x.run_id));
  if (!miss.every((id) => ok.has(keyOf(id)))) return act;
  const amend = fixCmd(ctx, row, { base: null, head: null, resolves: miss }, String(row.run_id));
  return `if review ${String(row.run_id)} verified ${miss.join(", ")}, amend with ${amend}; otherwise ${act}`;
}

function pendingRuns(ctx: Ctx, [n, row]: Num, earlier: readonly Num[], o: Opts) {
  const before = earlier.filter(([m]) => m < n);
  const cov: (readonly [unknown, Row])[] = [];
  for (const [m, r] of before) cov.push([m, r]);
  const full = hasFullCoverage(cov, row.base, row.delta_from, { verifiedRangeDiffs: true });
  if (row.scope !== "range-diff" && !full) return null;
  const bRows = before.map(([, r]) => r);
  const isNested = (p: Row) =>
    isSet(p.delta_from) &&
    isSet(p.resolves) &&
    p.base === row.base &&
    p.head !== row.delta_from &&
    p.head !== row.head;
  if (bRows.some(isNested)) throw new Defer("nested delta resolution in merge source needs Python");
  const [b, d, h] = [String(row.base), String(row.delta_from), String(row.head)];
  const eRows = earlier.map(([, r]) => r);
  const { ranges: rng, history } = deltaCov(ctx.git, ctx.repoDir, eRows, bRows, b, d, h);
  const histSet = new Set<Row>(history);
  const done = new Set<string>();
  for (const [m, p] of before)
    if (histSet.has(p) && okOut(p, m, o))
      for (const id of list(p.resolves)) done.add(keyOf(id) || id);
  const req: string[] = [];
  for (const [m, p] of earlier) {
    const hit = rng.has(g.rKey(p.base, p.head)) && p.dirty === false && isSet(p.run_id);
    if (hit && g.blocks(p, m, o) && !done.has(keyOf(p.run_id))) req.push(String(p.run_id));
  }
  const seen = new Set(list(row.resolves));
  return req.some((id) => !seen.has(id)) ? [...new Set(req)].sort() : undefined;
}

export function landingMergeSourceDeltas(
  ctx: Ctx,
  oldRev: readonly Num[],
  earlier: readonly Num[],
  o: Opts,
): Num[] | string {
  const elig: Num[] = [];
  const pend: [number, Row, string[] | null][] = [];
  for (const entry of oldRev) {
    const [n, row] = entry;
    if (!isSet(row.delta_from) || !okOut(row, n, o)) {
      elig.push(entry);
      continue;
    }
    const runs = pendingRuns(ctx, entry, earlier, o);
    if (runs !== undefined) pend.push([n, row, runs]);
    else elig.push(entry);
  }
  if (pend.length > 1) throw new Defer("multi-row pending delta merge source needs Python");
  if (pend.length === 1) {
    const one = pend[0] as [number, Row, string[] | null];
    if (elig.length === 0) return deltaAction(ctx, one, earlier, o);
    const [, pRow, pRuns] = one;
    const runSet = new Set((pRuns ?? []).map(keyOf));
    const allInRuns =
      pRuns !== null && pRuns.length > 0 && elig.every(([, p]) => runSet.has(keyOf(p.run_id)));
    if (allInRuns && g.diffStatus(ctx.git, String(pRow.delta_from), String(pRow.head)) === 0)
      return deltaAction(ctx, one, earlier, o);
    throw new Defer("multi-row pending delta merge source needs Python");
  }
  const done = new Set<string>();
  for (const [, r] of elig)
    if (!hasRangeDiff(r) || isSet(r.delta_from)) for (const id of list(r.resolves)) done.add(id);
  return elig.filter(([, r]) => !done.has(res.runKey(r.run_id) ?? "\0"));
}

export function validateMergeAwareResolutions(
  ctx: Ctx,
  row: Row,
  targets: readonly Num[],
  o: Opts,
  hist: readonly Row[],
): string | undefined {
  const { git, repoDir } = ctx;
  const d = row.delta_from;
  if (g.truthy(d)) {
    const adv = rd.emptyDeltaAction(ctx, row, targets, o, hist);
    if (adv !== undefined) {
      checkReviewedExternalMerge(adv, hist, o);
      return `hold review; ${adv}`;
    }
  }
  const ex: Range = [String(row.base), String(row.head)];
  const cov = g.truthy(d)
    ? deltaCov(git, repoDir, hist, hist, ex[0], String(d), ex[1]).ranges
    : new Set<string>();
  const obs = new VersionObservation(git, repoDir, String(row.ref));
  let mCache: Set<string> | undefined;
  for (const [m, prior] of targets) {
    const src: Range = [String(prior.base), String(prior.head)];
    const k = g.rKey(src[0], src[1]);
    if (cov.has(k)) continue;
    const blk = !g.truthy(d) && g.blocks(prior, m, o);
    if (blk) {
      mCache ??= mergeSources(git, ex, hist, o);
      if (mCache.has(k)) continue;
    }
    const hasAnc = blk && src[0] !== ex[0] && g.isAnc(git, src[1], ex[1]);
    const mSha = hasAnc
      ? git(["rev-list", "--merges", "-1", `${src[1]}..${ex[1]}`]).text.trim()
      : "";
    if (mSha === "") {
      rd.validateResolutionRanges(ctx, row, [[m, prior]], o, hist);
      continue;
    }
    if (obs.preserves(src, ex) || obs.preserves(ex, src) || g.automaticMerge(git, src, ex))
      continue;
    const autoMid = row.result === "clean" && mSha !== ex[1];
    if (autoMid && git(["show", ...REMERGE_FLAGS, "--format=", mSha, "--"]).text.trim() === "")
      throw new Defer("unreviewed automatic merge chain resolution needs Python");
    const run = String(prior.run_id);
    const cmd = fixCmd(ctx, row, { base: src[0], head: null, delta: src[1], resolves: [run] });
    g.fail(
      `--resolves ${shellQuote(run)} is outside review ${String(row.run_id)}'s range; verify the fixes in a review of ${src[0]}..${src[1]} and record it with ${cmd}`,
    );
  }
  return undefined;
}
