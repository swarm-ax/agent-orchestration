// Shared mixed-history verification for merge-resolution, range-diff, and delta review rounds.
import { family, type Catalog } from "../../reviewer-selection/entry.ts";
import { optStr, type LandArgs } from "../landing/command.ts";
import * as mc from "./merge-chain.ts";
import * as mp from "./merge-patch.ts";
import * as mr from "./mixed-resolutions.ts";
import { qualifyingReview, receiptModel } from "./qualifying.ts";
import * as g from "./range-delta-git.ts";
import { sourceCmd, type PairCtx } from "./range-diff-git.ts";
import { Defer } from "./report-text.ts";
import * as res from "./resolutions.ts";

export { Defer };
export { preservesPatch } from "./merge-patch.ts";
export { validateMergeAwareResolutions } from "./mixed-resolutions.ts";

type Row = mc.Row;
type Range = mc.CommitRange;
type Opts = mp.ReviewOptions;
type Num = readonly [number, Row];

export interface MergeBase {
  readonly git: mc.Git;
  readonly repoDir: string;
  readonly preserves: (source: Range, target: Range) => boolean;
  readonly a: LandArgs;
  readonly env?: mc.Env;
  readonly chainAutomaticMerges: boolean;
  readonly crossFamilyHighRisk: boolean;
  readonly allowSameFamily: (fam: string, catalog: Catalog) => boolean;
}

export interface MergeCheckDeps extends MergeBase {
  readonly options: Opts;
  readonly catalog: () => Catalog;
  readonly authorFor: (base: string, head: string) => Row;
  readonly authorRuns: ReadonlySet<string>;
}

const RESULTS: readonly unknown[] = ["clean", "findings", "regression", "design-gap"];
const isStr = (v: unknown): v is string => typeof v === "string";
const cleanRange = (r: Row) => r.dirty === false && isStr(r.base) && isStr(r.head);

export function qualOk(
  rows: readonly Row[],
  ready: readonly Row[],
  cat: Catalog,
  auth: { author: Row; fam: string },
  same: boolean,
  span: Range,
): boolean {
  const sameFamilyRange = same ? ([span[0], span[1]] as readonly [unknown, unknown]) : undefined;
  const opts = { sameFamilyRange, verifiedTransitions: true };
  return qualifyingReview(rows, ready, cat, auth.author, auth.fam, opts) !== undefined;
}

export function mergeRetryCmd(d: MergeCheckDeps, r: Row, author?: string): string {
  const [repo, ref, base, head] = [String(r.repo), String(r.ref), String(r.base), String(r.head)];
  const old: Range = [String(r.old_base), String(r.old_head)];
  const a = author !== undefined ? { model: author } : null;
  return g.rebaseReviewCommand(d.a, {
    repoDir: d.repoDir,
    repo,
    ref,
    old,
    base,
    head,
    author: a,
    merge: true,
  });
}

const scopeNeeded = (d: MergeCheckDeps, ref: string, b: string, h: string, retry: string) =>
  `record scope for ${b}..${h} with ${g.committedScopeCommand(d.a, d.repoDir, mc.inputRef(d.a, ref), b, h)}; then record with ${retry}`;

function rangeAuthor(authorFor: (b: string, h: string) => Row, cat: Catalog, b: string, h: string) {
  const a = authorFor(b, h);
  const m = receiptModel(cat, a);
  const [fam, id] = [family(m), m?.get("id")];
  const okRole = a.role === "implementer" || a.role === "orchestrator";
  return fam !== undefined && isStr(id) && id !== "" && okRole
    ? { ok: true as const, author: { ...a, model: id }, fam }
    : { ok: false as const, b, h };
}

/** `_review_resolution_rows` + `_filter_delta_resolutions` over earlier rows. */
export function resolveEarlierRowsWithDelta(
  earlier: readonly Row[],
  d: MergeCheckDeps,
  impl: ReadonlySet<string>,
): Row[] {
  const { git, repoDir: dir, options: o } = d;
  const checked = mp.resolveEarlierRows(earlier, o, impl);
  const targets = new Map<string, readonly [Row, number]>();
  for (let i = 0; i < checked.length; i++) {
    const row = checked[i] as Record<string, unknown>;
    const list =
      mp.isSet(row.delta_from) && Array.isArray(row.resolves) ? (row.resolves as string[]) : [];
    const blk = list.filter((id) => {
      const t = targets.get(id);
      return t !== undefined && g.blocks(t[0], t[1], o);
    });
    if (blk.length > 0) {
      const prior = checked.slice(0, i);
      if (g.diffStatus(git, String(row.delta_from), String(row.head)) !== 1) {
        const drop = new Set(blk);
        row.resolves = list.filter((id) => !drop.has(id));
      } else {
        const drop = new Set<string>();
        const rows = blk.map((id) => (targets.get(id) as readonly [Row, number])[0]);
        for (const [t, msg] of g.deltaResolutionIssues(git, dir, row, rows, prior)) {
          mr.checkReviewedExternalMerge(msg, prior, o);
          drop.add(res.runKey(t.run_id) ?? "");
        }
        if (drop.size > 0) row.resolves = list.filter((id) => !drop.has(res.runKey(id) ?? ""));
      }
    }
    if (isStr(row.run_id) && res.resolutionTarget(row)) targets.set(row.run_id, [row, i + 1]);
  }
  return checked;
}

function checkPrior(
  old: Range,
  ref: string,
  earlier: readonly Num[],
  prefix: ReadonlySet<string>,
  d: MergeCheckDeps,
  cat: Catalog,
  retry: string,
) {
  const pCtx: PairCtx = {
    git: d.git,
    repoDir: d.repoDir,
    commandArgs: d.a,
    chainAutomaticMerges: d.chainAutomaticMerges,
  };
  const oldRev = earlier.filter(
    ([, p]) => p.base === old[0] && p.head === old[1] && p.dirty === false,
  );
  if (oldRev.length === 0) {
    const kind = d.crossFamilyHighRisk ? "cross-family" : "independent";
    return `record a ${kind} review of ${old[0]}..${old[1]} before using --merge-from: ${sourceCmd(pCtx, optStr(d.a, "ref") ?? "ITEM", old)}`;
  }
  const auth = rangeAuthor(d.authorFor, cat, old[0], old[1]);
  if (!auth.ok) return scopeNeeded(d, ref, auth.b, auth.h, retry);
  const combined = [...oldRev];
  const baseMerged = mp.mergeSourceReviews(old, earlier, combined, prefix, d.preserves);
  if (isStr(baseMerged)) return baseMerged;
  const merged = combined.some(([, r]) => mp.isSet(r.delta_from))
    ? mr.landingMergeSourceDeltas(pCtx, combined, earlier, d.options)
    : baseMerged;
  if (isStr(merged)) return merged;
  const qual = merged.filter(
    ([, r]) =>
      r.base === old[0] && r.head === old[1] && !d.authorRuns.has(res.runKey(r.run_id) ?? ""),
  );
  const same = d.allowSameFamily(auth.fam, cat);
  const eRows = earlier.map(([, p]) => p);
  if (
    qualOk(
      eRows,
      qual.map(([, p]) => p),
      cat,
      auth,
      same,
      old,
    )
  )
    return undefined;
  const xAuth =
    qual.some(([, r]) => mp.isSet(r.delta_from)) &&
    eRows.some((r) => isStr(r.implementer) && r.implementer !== auth.author.model);
  if (xAuth) throw new Defer("cross-author delta merge verification needs Python");
  const rawRef = (oldRev[0] ?? earlier[0])?.[1]?.ref;
  const cmd = sourceCmd(pCtx, isStr(rawRef) ? rawRef : "ITEM", old, String(auth.author.model));
  return `record a ${same ? "independent" : `cross-family outside ${auth.fam}`} review of ${old[0]}..${old[1]} before using --merge-from: ${cmd}`;
}

function checkCurrent(
  row: Row,
  old: Range,
  cur: Range,
  d: MergeCheckDeps,
  cat: Catalog,
  retry: string,
) {
  const auth = rangeAuthor(d.authorFor, cat, cur[0], cur[1]);
  if (!auth.ok) return scopeNeeded(d, String(row.ref), auth.b, auth.h, retry);
  if (!d.chainAutomaticMerges && !mc.mergeUpdate(d.git, old, cur))
    return "use --merge-from only when HEAD merges the reviewed head and current base";
  if (row.implementer !== auth.author.model || row.author_family !== auth.fam)
    return `pass --implementer ${String(auth.author.model)} from the rebased range's scope receipt`;
  if (d.authorRuns.has(res.runKey(row.run_id) ?? ""))
    return `review run ${String(row.run_id)} is an implementer run; use a distinct reviewer run: ${retry}`;
  const same = d.allowSameFamily(auth.fam, cat);
  if (qualOk([row], [row], cat, auth, same, cur)) return undefined;
  const acc = same ? "an independent reviewer" : `a cross-family reviewer outside ${auth.fam}`;
  return `range-diff ${cur[0]}..${cur[1]} requires ${acc}; record with ${retry}`;
}

/** Single-row `scope: "merge-resolution"` verifier matching `_check_range_diff(..., merge=True)`. */
export function checkMergeRow(
  row: Row,
  earlier: readonly Num[],
  d: MergeCheckDeps,
  retry: string,
): string | undefined {
  if (mp.isSet(row.resolves) && !mp.isSet(row.delta_from))
    return "use --resolves with a full review or same-base delta that verifies the fixes";
  if (!res.reviewRowShape(row) || row.dirty !== false)
    return "record range-diff evidence on distinct committed ranges from a clean tree";
  if (!RESULTS.includes(row.result) || row.role !== "reviewer")
    return "record the range-diff with the independent reviewer's result";
  const [old, cur]: [Range, Range] = [
    [String(row.old_base), String(row.old_head)],
    [String(row.base), String(row.head)],
  ];
  const chain = d.chainAutomaticMerges;
  if (old[0] === old[1] || cur[0] === cur[1] || old[1] === cur[1] || (old[0] === cur[0] && !chain))
    return "use two distinct, nonempty committed ranges for range-diff review";
  const cat = d.catalog();
  const prefix = chain
    ? mc.verifyReviewMergeChain(d.git, d.repoDir, old, cur, d.a, row, d.env)
    : new Set<string>();
  if (
    !chain &&
    [old[0], old[1], cur[0], cur[1]].some((s) => mc.reviewCommit(d.git, s) === undefined)
  )
    return "pass --repo-dir with all four range-diff commits";
  return (
    checkPrior(old, String(row.ref), earlier, prefix, d, cat, retry) ??
    checkCurrent(row, old, cur, d, cat, retry)
  );
}

function checkHistoryRow(
  row: Row,
  ex: string,
  verified: readonly Num[],
  [rej, acc, lin]: [Set<string>, Set<string>, Set<string>],
  d: MergeCheckDeps,
  checkRd: (r: Row, v: readonly Row[]) => void,
) {
  const pCtx = { commandArgs: d.a, repoDir: d.repoDir };
  if (mp.hasRangeDiff(row)) {
    if (row.scope === "merge-resolution") {
      const msg = checkMergeRow(
        row,
        verified,
        d,
        mergeRetryCmd(d, row, isStr(row.implementer) ? row.implementer : undefined),
      );
      if (msg !== undefined) throw new mc.PyValueError(msg);
      lin.add(ex);
    } else {
      checkRd(
        row,
        verified.map(([, p]) => p),
      );
      if (mp.isSet(row.delta_from)) lin.add(ex);
    }
    return;
  }
  if (!mp.isSet(row.delta_from)) return;
  const pred = g.rKey(row.base, row.delta_from);
  if (rej.has(pred) && !acc.has(pred))
    throw new mc.PyValueError(
      `repair the range-diff evidence used by this delta or review the full range and record with ${mr.fixCmd(pCtx, row)}`,
    );
  if (lin.has(pred)) {
    const [s, e] = [String(row.delta_from), String(row.head)];
    if (!g.linearDelta(d.git, s, e))
      throw new mc.PyValueError(
        `cannot verify ${s}..${e} as a linear delta from its reviewed predecessor; review the full range and record with ${mr.fixCmd(pCtx, row)}`,
      );
    if (row.dirty === false) lin.add(ex);
  }
}

/** `_checked_range_diffs` (`orch_review_ranges.py:322-357`). */
export function checkedRangeDiffs(
  rows: readonly Row[],
  d: MergeCheckDeps,
  checkRd: (r: Row, v: readonly Row[]) => void,
): { readonly verified: readonly Num[]; readonly errors: ReadonlyMap<number, string> } {
  const [verified, errors] = [[] as Num[], new Map<number, string>()];
  const sets: [Set<string>, Set<string>, Set<string>] = [new Set(), new Set(), new Set()];
  for (let i = 0; i < rows.length; i++) {
    const [n, row] = [i + 1, rows[i] as Row];
    for (const k of ["base", "head", "delta_from"])
      if (row[k] !== undefined && row[k] !== null && !isStr(row[k]))
        throw new mc.PyValueError(
          `repair the malformed review round ${res.shown(mp.isSet(row.run_id) ? row.run_id : "unrecorded")}; ${k} must be a commit SHA`,
        );
    const ex = g.rKey(row.base, row.head);
    try {
      checkHistoryRow(row, ex, verified, sets, d, checkRd);
    } catch (err) {
      if (err instanceof g.EvidenceError || err instanceof mc.PyValueError) {
        errors.set(n, err.message);
        if (cleanRange(row)) sets[0].add(ex);
        continue;
      }
      throw err;
    }
    verified.push([n, row]);
    if (cleanRange(row)) sets[1].add(ex);
  }
  return { verified, errors };
}
