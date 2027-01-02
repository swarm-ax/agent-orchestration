// Merge-chain histories for native land-check (`orch_merge_review.py:_landing_merge_chain`).
import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import * as sel from "../../reviewer-selection/entry.ts";
import * as rev from "../review/entry.ts";
import { forge } from "../review/node-round-io.ts";
import { defer } from "./complex-ref.ts";
import * as ld from "./entry.ts";
import { checkEffects, mergeChainIdentity } from "./merge-git.ts";
import { loadCat, type RC } from "./node-review-context.ts";
import { receiptFor, scopeRows } from "./review-authors.ts";
import { LandingAdviceError } from "./review-evidence.ts";

type CommitRange = readonly [base: string, head: string];
type Range = { readonly base: string; readonly head: string };
type Row = rev.Row;
type Rows = readonly Row[];
type Git = rev.Git;
type Pair = readonly [number, Row];
type Ctx = { rc: RC; rows: Rows; old: CommitRange; cur: CommitRange; prefix: ReadonlySet<string> };

const RESULTS = new Set<unknown>(rev.REVIEW_RESULTS);
const PRESERVE = ["assets", "catalog", "ledger"];
const shlex = (p: readonly string[]) => p.map(shellQuote).join(" ");
const rArgs = (rc: RC) => ({ ...rc.a, cmd: "review-round" });
const fullFix = (rc: RC, { base, head }: Range) => {
  const { repo, ref } = rc.pol.lp;
  const sp = { repoDir: rc.pre.repoDir, repo: repo ?? "", ref, base, head };
  return rev.reviewFixCommand(rArgs(rc), { ...sp, delta: null, rebase: null, resolves: [] });
};

function staleBase(rc: RC, { base, head }: Range, last: CommitRange, full: string): never {
  const why = `merge ${last[1]} incorporated base ${last[0]}, but the declared base is ${base}`;
  const res = rc.git(["merge-base", "--is-ancestor", base, head]);
  if (res.code === 0)
    throw new ld.LandingError(`${why}; review the full range ${base}..${head} with ${full}`);
  const g = ["git", "-C", rc.pre.repoDir];
  if (res.code !== 1) {
    const anc = shlex([...g, "--no-replace-objects", "merge-base", "--is-ancestor", base, head]);
    throw new ld.LandingError(`${why}; restore Git history and verify ancestry with ${anc}`);
  }
  const [ver, upd, push] = [
    shlex([...g, "rev-parse", "HEAD"]),
    shlex([...g, "merge", "--no-edit", "--no-ff", base]),
    shlex([...g, "push"]),
  ];
  const retryArgs = ["--repo", rc.pre.repoDir, "--ref", rc.pol.lp.ref];
  retryArgs.push("--risk", ld.optStr(rc.a, "risk") ?? "");
  const omit = "repo ref risk base head now".split(" ");
  if (!ld.usesLandingForge(rc.a)) retryArgs.push("--base", base);
  const rec = ld.optStr(rc.a, "receipt") ?? "";
  if (rec !== "") {
    retryArgs.push("--write-receipt", rec);
    omit.push("receipt", "operation");
  }
  const retry = ld.landCheckCommand(rc.a, retryArgs, omit);
  throw new ld.LandingError(
    `${why}; on the branch at ${head}, run test "$(${ver})" = ${head} && ${upd} && ${push} && ${retry}`,
  );
}

function rangeAuthor(read: (b: string, h: string) => Row, cat: sel.Catalog, r: CommitRange) {
  const author = read(r[0], r[1]);
  const model = rev.receiptModel(cat, author);
  const [fam, id] = [sel.family(model), model?.get("id")];
  const ok = author.role === "implementer" || author.role === "orchestrator";
  return fam === undefined || typeof id !== "string" || !ok
    ? { scopeNeeded: r }
    : { author: { ...author, model: id }, fam };
}

export function sameFamily(
  rc: RC,
  read: (b: string, h: string) => Row,
  cat: sel.Catalog,
  fam: string,
): boolean {
  const { lp, parsed } = rc.pol;
  const raw = ld.optStr(rc.a, "available") ?? "";
  const avail = raw
    ? raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
  const v = sel.reviewOffers(cat, rc.pre.assets, avail);
  const [base, head] = [ld.optStr(rc.a, "base"), ld.optStr(rc.a, "head")];
  const author = base !== undefined && head !== undefined ? read(base, head) : {};
  const risk = lp.required ? "high" : (ld.optStr(rc.a, "risk") ?? "");
  const rows = scopeRows(lp, rc.entries ?? []);
  const floor = sel.reviewerFloor(cat, rc.pre.assets, author, { risk, base, head, rows });
  const usable = sel.families(sel.usableModels(cat, v.assets, v.offers, lp.now, floor, v.poolId));
  const [exp, fams] = [rev.explicitCrossFamily(parsed), sel.families(v.models)];
  return rev.sameFamilyAllowed(lp.required, lp.options, exp, fams, fam, usable);
}

function mergeAuthor({ rc, rows, old, cur, prefix }: Ctx) {
  if (!rc.entries) return defer("scoped predecessor qualification");
  const read = receiptFor(rc.pol.lp, rc.entries, () => defer("scoped predecessor qualification"));
  const cat = loadCat(rc.pre);
  const oldRes = rangeAuthor(read, cat, old);
  if ("scopeNeeded" in oldRes) return oldRes;
  const hasDelta = (r: Row) =>
    (Array.isArray(r.resolves) && r.resolves.length > 0) || rev.truthy(r.delta_from);
  const other = (r: Row) =>
    r.base !== old[0] && (r.result !== "clean" || prefix.has(String(r.head)));
  if (rows.some(hasDelta) || rows.some(other)) return defer("merge chain");
  const oldRows = rows.filter((r) => r.base === old[0] && r.head === old[1] && r.dirty === false);
  const qual = oldRows.filter((r) => !rev.truthy(r._implementer_run));
  const same = sameFamily(rc, read, cat, oldRes.fam);
  const sameRange: readonly [unknown, unknown] = [old[0], old[1]];
  const opts = { sameFamilyRange: same ? sameRange : undefined, verifiedTransitions: true };
  if (rev.qualifyingReview(rows, qual, cat, oldRes.author, oldRes.fam, opts) === undefined) {
    const acc = same ? "independent" : `cross-family outside ${oldRes.fam}`;
    const rRef = typeof oldRows[0]?.ref === "string" ? oldRows[0].ref : rc.pol.lp.ref;
    const a0 = ["--repo-dir", rc.pre.repoDir, "--ref", rRef, "--base", old[0], "--head", old[1]];
    const tail =
      ' --run-id "$REVIEW_RUN_ID" --reviewer "$REVIEWER" --from-report "$REVIEW_REPORT_FILE" --evidence "$REVIEW_EVIDENCE"';
    const cmd =
      ld.orchCommand(
        rArgs(rc),
        "review-round",
        [...a0, "--implementer", oldRes.author.model],
        PRESERVE,
      ) + tail;
    throw new ld.LandingError(
      `record a ${acc} review of ${old[0]}..${old[1]} before using --merge-from: ${cmd}`,
    );
  }
  const curRes = rangeAuthor(read, cat, cur);
  return "scopeNeeded" in curRes ? curRes : { author: curRes.author };
}

function mergeAction(ctx: Ctx, mr: CommitRange, full: string): never {
  const { rc, old, cur } = ctx;
  if (mr[0] !== cur[0] || mr[1] !== cur[1])
    throw new LandingAdviceError(`review the full range ${cur[0]}..${cur[1]} with ${full}`, [full]);
  const res = mergeAuthor(ctx);
  const [a, dir, repo, ref] = [rArgs(rc), rc.pre.repoDir, rc.pol.lp.repo ?? "", rc.pol.lp.ref];
  const tail = ["--no-replace-objects", "show", ...rev.REMERGE_FLAGS, cur[1], "--"];
  const [show, planned] = [shlex(["git", ...tail]), shlex(["git", "-C", dir, ...tail])];
  const sp = { repoDir: dir, repo, ref, old, base: cur[0], head: cur[1], merge: true };
  if ("scopeNeeded" in res) {
    const scope = rev.committedScopeCommand(a, dir, ref, res.scopeNeeded[0], res.scopeNeeded[1]);
    const cmd = rev.rebaseReviewCommand(a, { ...sp, author: null });
    const msg = `review the merge resolution with ${show}; run ${scope} and rerun land-check before recording the review; record with ${cmd}`;
    throw new LandingAdviceError(msg, [scope], [], true);
  }
  const cmd = rev.rebaseReviewCommand(a, { ...sp, author: res.author });
  throw new LandingAdviceError(`review the merge resolution with ${show}; record with ${cmd}`, [
    planned,
    cmd,
  ]);
}

function fullError(rc: RC, cur: CommitRange, err: forge.PyValueError, full: string): never {
  const { repo, ref } = rc.pol.lp;
  const w = rev.fullMergeReviewError(rArgs(rc), rc.pre.repoDir, repo ?? "", ref, cur, err, true);
  throw new LandingAdviceError(w.message, [full]);
}

function pickSource(rows: Rows, { base, head }: Range): Row | undefined {
  const isOk = (r: Row) =>
    r.dirty === false && !rev.truthy(r._implementer_run) && rev.reviewRowShape(r);
  const ok = rows.filter(isOk);
  const clean = ok.filter((r) => r.result === "clean");
  const onTarget = (r: Row) => r.base === base && r.head === head;
  if (ok.some((r) => onTarget(r) && !rev.truthy(r.delta_from)) || clean.some(onTarget))
    return undefined;
  const src = clean.length ? clean : ok.filter((r) => RESULTS.has(r.result) && !onTarget(r));
  return src[src.length - 1];
}

function readPath(rc: RC, old: CommitRange, cur: CommitRange, full: string) {
  const opts = { allowLeading: true, allowDivergent: true };
  try {
    return rev.mergeChain(rc.git, rc.pre.repoDir, old, cur, opts);
  } catch (err) {
    if (!(err instanceof forge.PyValueError)) throw err;
    fullError(rc, cur, err, full);
  }
}

function verifyMerges(ctx: Ctx, rawGit: Git, merges: readonly CommitRange[], full: string): void {
  for (const mr of merges) {
    let auto: boolean;
    try {
      auto = rev.remergeEmpty(rawGit, ctx.rc.pre.repoDir, mr[1], ctx.rc.o.env, ctx.rc.exec);
    } catch (err) {
      if (err instanceof forge.PyValueError) fullError(ctx.rc, ctx.cur, err, full);
      throw err;
    }
    if (!auto) mergeAction(ctx, mr, full);
  }
}

function resolutionChain(
  rc: RC,
  rows: Rows,
  resolution: Row,
  target: Range,
  chain: Record<string, unknown> | undefined,
) {
  // A full independent review of this exact range stands on its own.
  if (
    rows.some(
      (r) =>
        r.base === target.base &&
        r.head === target.head &&
        !Object.hasOwn(r, "scope") &&
        !rev.truthy(r.delta_from) &&
        !rev.truthy(r._implementer_run) &&
        r.dirty === false &&
        rev.reviewRowShape(r),
    )
  )
    return;
  const old: CommitRange = [String(resolution.old_base), String(resolution.old_head)];
  const path = rev.mergeChain(rc.git, rc.pre.repoDir, old, [target.base, target.head]);
  if (chain)
    Object.assign(chain, {
      base: target.base,
      review_base: old[0],
      review_head: old[1],
      merges: path.merges.map(([, sha]) => sha),
      resolution_run: resolution.run_id,
    });
}

export function landingMergeChain(
  rc: RC,
  rawGit: Git,
  rows: Rows,
  target: Range,
  chain: Record<string, unknown> | undefined,
  probe: boolean,
): { readonly ranges: readonly CommitRange[]; readonly active: Rows; readonly matches: Pair[] } {
  const none = { ranges: [] as readonly CommitRange[], active: rows, matches: [] as Pair[] };
  if (chain !== undefined) for (const k of Object.keys(chain)) delete chain[k];
  if (rc.mergeHistory?.active !== true) return none;
  const unmatched = () => {
    if (probe) checkEffects(rc, rows, target, []);
    return none;
  };
  const resolution = rows.find(
    (r) =>
      typeof rc.a["_merge_run"] === "string" &&
      r.scope === "merge-resolution" &&
      r.run_id === rc.a["_merge_run"] &&
      r.base === target.base &&
      r.head === target.head,
  );
  if (resolution) {
    if (!probe) resolutionChain(rc, rows, resolution, target, chain);
    return unmatched();
  }
  const source = pickSource(rows, target);
  if (source === undefined) return unmatched();
  const old: CommitRange = [String(source.base), String(source.head)];
  const cur: CommitRange = [target.base, target.head];
  const full = fullFix(rc, target);
  const info = readPath(rc, old, cur, full);
  const last = info.merges[info.merges.length - 1];
  if (last === undefined) return unmatched();
  if (last[0] !== target.base) staleBase(rc, target, last, full);
  if (info.leading !== old[1] || info.trailing)
    throw new LandingAdviceError(`review the merge and fixes together with ${full}`, [full]);
  const merges = info.merges.map(([, s]) => s);
  if (probe) checkEffects(rc, rows, target, merges);
  const prefix = new Set(merges.slice(0, -1));
  const ctx: Ctx = { rc, rows, old, cur, prefix };
  const ranges: readonly CommitRange[] = [old, ...info.merges];
  const heads = new Set(ranges.map(([, h]) => h));
  const opts = rc.pol.lp.options as unknown as rev.ReviewOptions;
  const matches = rows
    .map((r, i) => [i + 1, r] as const)
    .filter(([n, r]) => {
      const blocking = !["clean", "nonblocking"].includes(rev.reviewOutcome(r, n, opts));
      return (r.base === old[0] && r.head === old[1]) || (blocking && heads.has(String(r.head)));
    });
  if (probe) {
    if (rc.a.plan === true) return defer("merge chain");
    mergeChainIdentity(rc.git, rc.pol.lp.repo, rc.pol.lp.ref);
    try {
      mergeAuthor(ctx);
    } catch (err) {
      if (!(err instanceof ld.LandingError)) throw err;
    }
    if (chain !== undefined) chain.merges = merges;
    return { ranges, active: [], matches };
  }
  verifyMerges(ctx, rawGit, info.merges, full);
  if (chain !== undefined)
    Object.assign(chain, {
      base: target.base,
      review_base: old[0],
      review_head: old[1],
      review_run: source.run_id ?? null,
      merges,
    });
  return { ranges, active: [], matches };
}
