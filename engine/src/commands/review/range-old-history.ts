// NP-1c-2 (R1 F1+F3): historical evaluation of the old range for --rebase-from (deltas + auto-merges).
import { VersionObservation } from "../landing/version-observation.ts";
import { hasFullCoverage } from "./coverage.ts";
import { identifiedReviewRun } from "./final-review.ts";
import * as g from "./range-delta-git.ts";
import * as rd from "./range-diff-git.ts";
import { Defer } from "./report-text.ts";
import {
  resolutionIssue,
  resolutionSourceReady,
  resolutionTarget,
  reviewRowShape,
  runKey,
} from "./resolutions.ts";

type Row = g.Row;
type Range = g.Range;
type Options = g.Options;
type NumRow = readonly [number, Row];
export type OldRangeCtx = rd.PairCtx & {
  readonly crossFamilyHighRisk?: unknown;
  readonly hasTextOnlyPaths?: boolean;
};

function defer(msg: string): never {
  throw new Defer(msg);
}
const strOr = (v: unknown, fallback: string): string =>
  typeof v === "string" && v !== "" ? v : fallback;
const sameRange = (r: Row, span: Range) => r.base === span[0] && r.head === span[1];

function mergeChainSource(earlier: readonly NumRow[], target: Range): Range | undefined {
  const verified = earlier.filter(
    ([, r]) => r.dirty === false && !g.truthy(r._implementer_run) && reviewRowShape(r),
  );
  if (
    verified.some(([, r]) => sameRange(r, target) && !g.truthy(r.delta_from) && !g.hasRangeDiff(r))
  )
    return undefined;
  const clean = verified.filter(([, r]) => r.result === "clean");
  if (clean.some(([, r]) => sameRange(r, target))) return undefined;
  const sources = clean.length > 0 ? clean : verified.filter(([, r]) => !sameRange(r, target));
  const last = sources.at(-1)?.[1];
  return last !== undefined && g.isSha(last.base) && g.isSha(last.head)
    ? [last.base, last.head]
    : undefined;
}

const ANC = (git: g.Git, a: string, b: string) => g.isAnc(git, a, b);
const REV_LIST: readonly string[] = ["rev-list", "--first-parent", "--parents", "--reverse"];

/** Automatic-merge chain from an earlier reviewed range to `target` (orch_merge_review._landing_merge_chain). */
function autoMergeChain(
  ctx: OldRangeCtx,
  earlier: readonly NumRow[],
  target: Range,
): { source: Range; mergeHeads: ReadonlySet<string> } | undefined {
  if (ctx.chainAutomaticMerges !== true) return undefined;
  const source = mergeChainSource(earlier, target);
  if (
    source === undefined ||
    !ANC(ctx.git, source[1], target[1]) ||
    !ANC(ctx.git, source[0], source[1]) ||
    !ANC(ctx.git, source[0], target[0])
  )
    return undefined;
  const rv = ctx.git([...REV_LIST, `${source[1]}..${target[1]}`]);
  const lines = rv.code === 0 && rv.text.trim() !== "" ? rv.text.trim().split("\n") : [];
  const cs = lines.map((l) => l.split(" "));
  if (!cs.some((c) => c.length >= 3)) return undefined;
  let prev = source[1];
  const merges: Range[] = [];
  for (const c of cs) {
    const [sha, p1, p2] = c;
    if (
      c.length !== 3 ||
      p1 !== prev ||
      !g.isSha(sha) ||
      !g.isSha(p2) ||
      !g.isAnc(ctx.git, p2, target[0])
    )
      defer("historical merge chain needs Python");
    const step: Range = [p2, sha];
    if (!g.automaticMerge(ctx.git, [source[0], prev], step))
      defer("historical non-automatic merge needs Python");
    merges.push(step);
    prev = sha;
  }
  if (merges.at(-1)?.[0] !== target[0]) return undefined;
  return { source, mergeHeads: new Set(merges.map((m) => m[1])) };
}

function deltaRequirements(
  ctx: OldRangeCtx,
  earlier: readonly NumRow[],
  n: number,
  row: Row,
  options: Options,
): { required: Set<string>; resolved: Set<string> } {
  const [base, head, delta] = [String(row.base), String(row.head), String(row.delta_from)];
  const before = earlier.filter(([m]) => m < n);
  const rows = earlier.map(([, r]) => r);
  const ranges = g.deltaCoverage(ctx.git, ctx.repoDir, rows, base, delta, head);
  const resolved = new Set<string>();
  const seenRanges = new Set<string>([g.rKey(base, delta)]);
  for (const [m, prior] of [...before].reverse()) {
    if (prior.dirty !== false || !seenRanges.has(g.rKey(prior.base, prior.head))) continue;
    if (g.truthy(prior.delta_from)) seenRanges.add(g.rKey(prior.base, prior.delta_from));
    if (g.blocks(prior, m, options)) continue;
    for (const run of g.resList(prior)) {
      const k = runKey(run);
      if (k !== undefined) resolved.add(k);
    }
  }
  const required = new Set<string>();
  for (const [m, prior] of earlier) {
    if (prior.dirty !== false || !ranges.has(g.rKey(prior.base, prior.head))) continue;
    const k = runKey(prior.run_id);
    if (k !== undefined && g.blocks(prior, m, options) && !resolved.has(k))
      required.add(String(prior.run_id));
  }
  return { required, resolved };
}

function deltaReviewAction(
  ctx: OldRangeCtx,
  earlier: readonly NumRow[],
  options: Options,
  n: number,
  row: Row,
  runs: readonly string[] | null,
): never {
  const [base, head, delta] = [String(row.base), String(row.head), String(row.delta_from)];
  const [repo, ref, repoDir] = [String(row.repo), String(row.ref), ctx.repoDir];
  const fix = (
    p: {
      base: string | null;
      head: string | null;
      delta: string | null;
      rebase: readonly [unknown, unknown] | null;
      resolves: readonly string[];
    },
    amend?: string,
  ) => g.reviewFixCommand(ctx.commandArgs, { repoDir, repo, ref, ...p }, amend);
  if (runs === null) {
    const cmd = fix({ base, head, delta: null, rebase: null, resolves: [] });
    g.fail(`restore the review of ${delta} or review the full range and record with ${cmd}`);
  }
  const runKeys = new Set(runs.map((r) => runKey(r) ?? r));
  const targets = earlier.filter(
    ([, p]) => runKeys.has(runKey(p.run_id) ?? "") && resolutionTarget(p),
  );
  const empty = rd.emptyDeltaAction(
    ctx,
    row,
    targets,
    options,
    earlier.map(([, r]) => r),
  );
  if (empty !== undefined) g.fail(empty);
  const rebase: readonly [unknown, unknown] | null =
    row.scope === "range-diff" ? [String(row.old_base), String(row.old_head)] : null;
  const cmd = fix({ base, head, delta, rebase, resolves: runs });
  const action = `re-review ${delta}..${head} for ${runs.join(", ")} and record with ${cmd}`;
  const listed = new Set(g.resList(row));
  const missing = runs.filter((id) => !listed.has(id)).sort();
  if (
    missing.length > 0 &&
    typeof row.run_id === "string" &&
    row.run_id !== "" &&
    !g.truthy(row._implementer_run) &&
    resolutionSourceReady(row, n, options)
  ) {
    const canAmend = missing.every((id) =>
      earlier.some(
        ([m, p]) =>
          m < n &&
          runKey(p.run_id) === runKey(id) &&
          resolutionTarget(p) &&
          resolutionIssue(row, p, m, options) === undefined,
      ),
    );
    if (canAmend) {
      const amend = fix(
        { base: null, head: null, delta: null, rebase: null, resolves: missing },
        row.run_id,
      );
      g.fail(
        `if review ${row.run_id} verified ${missing.join(", ")}, amend with ${amend}; otherwise ${action}`,
      );
    }
  }
  g.fail(action);
}

function checkLandingDeltas(
  ctx: OldRangeCtx,
  earlier: readonly NumRow[],
  matchOld: readonly NumRow[],
  options: Options,
): { eligible: NumRow[]; deltaResolved: Set<string> } {
  const eligible: NumRow[] = [];
  const deltaResolved = new Set<string>();
  let pending: { n: number; row: Row; runs: string[] | null } | undefined;
  for (const [n, r] of matchOld) {
    if (!g.truthy(r.delta_from) || g.blocks(r, n, options)) {
      eligible.push([n, r]);
      continue;
    }
    const before: (readonly [unknown, Row])[] = [];
    for (const [m, p] of earlier) if (m < n) before.push([m, p]);
    if (
      r.scope !== "range-diff" &&
      !hasFullCoverage(before, r.base, r.delta_from, { verifiedRangeDiffs: true })
    ) {
      pending = { n, row: r, runs: null };
      continue;
    }
    const { required, resolved } = deltaRequirements(ctx, earlier, n, r, options);
    for (const k of resolved) deltaResolved.add(k);
    const listed = new Set(g.resList(r));
    if ([...required].some((id) => !listed.has(id))) {
      pending = { n, row: r, runs: [...required].sort() };
      continue;
    }
    for (const id of g.resList(r)) {
      const k = runKey(id);
      if (k !== undefined) deltaResolved.add(k);
    }
    eligible.push([n, r]);
  }
  if (pending !== undefined) {
    const allCovered =
      pending.runs !== null &&
      eligible.every(([, p]) => pending.runs?.includes(runKey(p.run_id) ?? "") === true);
    if (eligible.length === 0 || allCovered)
      deltaReviewAction(ctx, earlier, options, pending.n, pending.row, pending.runs);
    defer("competing delta qualification needs Python");
  }
  return { eligible, deltaResolved };
}

function strictPrefixOf(git: g.Git, current: Range): (examined: Range) => boolean {
  let curCommits: ReadonlySet<string> | undefined;
  const commits = (base: string, head: string): ReadonlySet<string> | undefined => {
    if (!g.isSha(base) || !g.isSha(head) || base === head) return undefined;
    const rv = git(["rev-list", `${base}..${head}`]);
    return rv.code === 0 ? new Set(rv.text.split("\n").filter((s) => s !== "")) : undefined;
  };
  return (examined: Range): boolean => {
    if (examined[0] !== current[0] || examined[1] === current[1]) return false;
    const src = commits(examined[0], examined[1]);
    if (src === undefined || src.size === 0) return false;
    curCommits ??= commits(current[0], current[1]) ?? new Set();
    if (src.size >= curCommits.size) return false;
    for (const sha of src) if (!curCommits.has(sha)) return false;
    return true;
  };
}

function orderedCoverage(
  target: Range,
  bound: readonly NumRow[],
  matches: (examined: Range, cursor: Range) => boolean,
  ignore?: (examined: Range) => boolean,
): Set<number> {
  const carried = new Set<number>();
  let cursor = target;
  for (let i = bound.length - 1; i >= 0; i--) {
    const [n, r] = bound[i] ?? [0, {}];
    if (r.dirty !== false) continue;
    const examined: Range = [String(r.base), typeof r.head === "string" ? r.head : ""];
    if (!matches(examined, cursor)) {
      if (ignore !== undefined && ignore(examined)) continue;
      break;
    }
    carried.add(n);
    cursor = examined;
  }
  return carried;
}

function matchOldRange(
  ctx: OldRangeCtx,
  row: Row,
  bound: readonly NumRow[],
  old: Range,
  chain: { source: Range; mergeHeads: ReadonlySet<string> } | undefined,
  options: Options,
): NumRow[] {
  if (chain !== undefined)
    return bound.filter(
      ([m, p]) =>
        p.dirty === false &&
        (sameRange(p, chain.source) ||
          (g.blocks(p, m, options) && chain.mergeHeads.has(String(p.head)))),
    );
  const obs = new VersionObservation(ctx.git, ctx.repoDir, String(row.ref));
  const matches = (examined: Range, target: Range): boolean =>
    (examined[0] === target[0] && examined[1] === target[1]) ||
    (g.isSha(examined[0]) &&
      g.isSha(examined[1]) &&
      (obs.preserves(examined, target) || g.automaticMerge(ctx.git, examined, target)));
  const current: Range = [String(row.base), String(row.head)];
  const ignore = old[0] !== current[0] ? strictPrefixOf(ctx.git, current) : undefined;
  const carried = orderedCoverage(old, bound, matches, ignore);
  return bound.filter(([m, p]) => {
    if (p.dirty !== false) return false;
    const examined: Range = [String(p.base), typeof p.head === "string" ? p.head : ""];
    if (sameRange(p, old) || carried.has(m)) return true;
    return g.blocks(p, m, options) && matches(examined, old);
  });
}

function checkStrayOpen(
  ctx: OldRangeCtx,
  bound: readonly NumRow[],
  matchOld: readonly NumRow[],
  old: Range,
  cleared: ReadonlySet<string>,
  options: Options,
): void {
  const isCleanFull = (p: Row) =>
    !g.truthy(p.delta_from) &&
    !g.hasRangeDiff(p) &&
    p.result === "clean" &&
    !g.truthy(p._implementer_run);
  const lastFull = matchOld.reduce((max, [m, p]) => (isCleanFull(p) ? Math.max(max, m) : max), 0);
  const matchSet = new Set(matchOld.map(([m]) => m));
  const stray = bound.some(
    ([m, p]) =>
      p.dirty === false &&
      m > lastFull &&
      !matchSet.has(m) &&
      g.blocks(p, m, options) &&
      !cleared.has(runKey(p.run_id) ?? "") &&
      !cleared.has(String(p.run_id)) &&
      (p.base === old[0] || (g.isSha(p.head) && ANC(ctx.git, p.head, old[1]))),
  );
  if (stray) defer("contained historical finding needs Python");
}

export function findOldReady(
  ctx: OldRangeCtx,
  row: Row,
  earlier: readonly NumRow[],
  old: Range,
  options: Options,
): { ready: readonly NumRow[]; ref: string; reviewed: Range } {
  if (
    earlier.some(([, r]) => r.scope === "range-diff") &&
    earlier.some(([m, r]) => g.blocks(r, m, options))
  )
    defer("chained range-diff historical evidence needs Python");
  if (ctx.hasTextOnlyPaths === true) defer("text_only_paths historical range-diff needs Python");
  const bound = earlier.filter(([, p]) => g.truthy(p.base));
  const chain = autoMergeChain(ctx, bound, old);
  const reviewed: Range = chain === undefined ? old : chain.source;
  let matchOld = matchOldRange(ctx, row, bound, old, chain, options);
  if (matchOld.length === 0) {
    const kind = g.truthy(ctx.crossFamilyHighRisk) ? "cross-family" : "independent";
    const cmd = rd.sourceCmd(ctx, strOr(ctx.commandArgs.ref, "ITEM"), old);
    g.fail(
      `record a clean ${kind} review of ${old[0]}..${old[1]} before using --rebase-from: ${cmd}`,
    );
  }
  if (matchOld.some(([, p]) => !reviewRowShape(p) || typeof p.run_id !== "string"))
    g.fail("repair the malformed review evidence on the previously reviewed range");
  const lastExact = bound.filter(([, p]) => sameRange(p, old)).at(-1)?.[1];
  if (lastExact !== undefined && lastExact.dirty !== false)
    defer("dirty exact review on old range needs Python");
  const finIdx = matchOld.findLastIndex(
    ([, p]) =>
      p.cap_decision === "land" &&
      !Object.hasOwn(p, "unexecuted") &&
      sameRange(p, reviewed) &&
      !g.truthy(p._implementer_run) &&
      identifiedReviewRun(p),
  );
  if (finIdx > 0) matchOld = matchOld.slice(finIdx);
  const lastMatch = matchOld.at(-1)?.[0] ?? 0;
  if (earlier.some(([m, p]) => m > lastMatch && !g.truthy(p.base)))
    defer("unbound review after matching range needs Python");
  const { eligible, deltaResolved } = checkLandingDeltas(ctx, bound, matchOld, options);
  const resolved = new Set(
    eligible.flatMap(([, p]) => (!g.hasRangeDiff(p) || g.truthy(p.delta_from) ? g.resList(p) : [])),
  );
  const active = eligible.filter(([, p]) => !resolved.has(String(p.run_id)));
  if (active.some(([m, p]) => g.blocks(p, m, options)))
    g.fail(`resolve all findings on ${old[0]}..${old[1]} before using --rebase-from`);
  checkStrayOpen(ctx, bound, matchOld, old, new Set([...deltaResolved, ...resolved]), options);
  const ready = active.filter(
    ([m, p]) => !g.blocks(p, m, options) && !g.truthy(p._implementer_run),
  );
  return { ready, ref: strOr(matchOld[0]?.[1].ref ?? earlier[0]?.[1].ref, "ITEM"), reviewed };
}
