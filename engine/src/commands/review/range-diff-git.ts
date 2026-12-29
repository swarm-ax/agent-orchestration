// NP-1c-2: range-diff pairing, rebased resolution, and delta/cross-range resolution validation.
import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { orchCommand, type LandArgs } from "../landing/command.ts";
import {
  VersionObservation,
  type Unavailable,
  type VersionFacts,
} from "../landing/version-observation.ts";
import * as d from "./range-delta-git.ts";
import { Defer } from "./report-text.ts";
import { reviewRowShape } from "./resolutions.ts";

export type PairCtx = {
  readonly git: d.Git;
  readonly repoDir: string;
  readonly commandArgs: LandArgs;
  readonly chainAutomaticMerges?: boolean;
};
type Row = d.Row;
type Range = d.Range;
type LinearRead =
  | { readonly kind: "ok"; readonly fact: VersionFacts; readonly count: number }
  | { readonly kind: "unavailable"; readonly error: Unavailable }
  | { readonly kind: "merge" }
  | { readonly kind: "invalid" };

const PAIRED_ALL = pythonRegex(
  String.raw`^ *([0-9]+): +[0-9a-f]+ [=!] +([0-9]+): +[0-9a-f]+(?: |$)`,
  "gm",
);
const PAIRED_ONE = pythonRegex(
  String.raw`^ *([0-9]+): +[0-9a-f]+ [=!] +([0-9]+): +[0-9a-f]+(?: |$)`,
  "m",
);
const DROPPED = pythonRegex(String.raw`^ *[0-9]+: +[0-9a-f]+ < +-:`, "m");
const ADDED = pythonRegex(String.raw`^ *-: +-+ > +[0-9]+:`, "m");
const RD_FLAGS = "--no-color --no-notes --no-ext-diff --no-textconv --no-patch --abbrev=12".split(
  " ",
);

export const authorObj = (row: Row): { readonly model: string } | null =>
  typeof row.implementer === "string" && row.implementer !== "" ? { model: row.implementer } : null;

const fullFixCmd = (
  ctx: PairCtx,
  row: Row,
  base: unknown,
  head: unknown,
  resolves: readonly string[] = [],
  delta: unknown = null,
): string =>
  d.reviewFixCommand(ctx.commandArgs, {
    repoDir: ctx.repoDir,
    repo: String(row.repo),
    ref: String(row.ref),
    base,
    head,
    delta,
    rebase: null,
    resolves,
  });

const PRESERVE: readonly string[] = ["assets", "catalog", "ledger"];
const REV_TAIL =
  ' --run-id "$REVIEW_RUN_ID" --reviewer "$REVIEWER" --from-report "$REVIEW_REPORT_FILE" --evidence "$REVIEW_EVIDENCE"';
const defer = (msg: string): never => {
  throw new Defer(msg);
};
export const sourceCmd = (ctx: PairCtx, ref: string, old: Range, impl?: string): string => {
  const args = ["--repo-dir", ctx.repoDir, "--ref", ref, "--base", old[0], "--head", old[1]];
  if (impl !== undefined) args.push("--implementer", impl);
  const head = orchCommand(ctx.commandArgs, "review-round", args, PRESERVE);
  return impl === undefined ? `${head} --implementer "$IMPLEMENTER"${REV_TAIL}` : head + REV_TAIL;
};
export const rebaseCmd = (
  ctx: PairCtx,
  row: Row,
  old: Range,
  cur: Range,
  author: { readonly model: string } | null,
): string =>
  d.rebaseReviewCommand(ctx.commandArgs, {
    repoDir: ctx.repoDir,
    repo: String(row.repo),
    ref: String(row.ref),
    old,
    base: cur[0],
    head: cur[1],
    author,
    delta: row.delta_from,
  });

export function checkRangeDiffShape(ctx: PairCtx, row: Row): [Range, Range] {
  if (d.truthy(row.resolves) && !d.truthy(row.delta_from))
    d.fail("use --resolves with a full review or same-base delta that verifies the fixes");
  if (row.scope === "range-diff") validateRebaseSource(ctx, row);
  if (!reviewRowShape(row) || row.dirty !== false)
    d.fail("record range-diff evidence on distinct committed ranges from a clean tree");
  const validRes = d.REVIEW_RESULTS.includes(row.result as (typeof d.REVIEW_RESULTS)[number]);
  if (!validRes || row.role !== "reviewer")
    d.fail("record the range-diff with the independent reviewer's result");
  const [old, cur, delta]: [Range, Range, unknown] = [
    [String(row.old_base), String(row.old_head)],
    [String(row.base), String(row.head)],
    row.delta_from,
  ];
  if (d.truthy(delta) && (delta === cur[0] || !d.linearDelta(ctx.git, String(delta), cur[1])))
    d.fail(
      `pass a rebased head followed by a linear delta with --delta-from, or review the full range and record with ${fullFixCmd(ctx, row, cur[0], cur[1])}`,
    );
  if (old[0] === old[1] || cur[0] === cur[1] || old[1] === cur[1] || old[0] === cur[0])
    d.fail("use two distinct, nonempty committed ranges for range-diff review");
  const missing = [old[0], old[1], cur[0], cur[1]].filter(
    (s) => d.reviewCommit(ctx.git, s) === undefined,
  );
  if (missing.length > 0) {
    const fetch = ["git", "-C", ctx.repoDir, "fetch", "--all"].map(shellQuote).join(" ");
    const tail =
      ctx.chainAutomaticMerges === true ? `; restore ${missing.join(", ")} with ${fetch}` : "";
    d.fail(`pass --repo-dir with all four range-diff commits${tail}`);
  }
  return [old, cur];
}

function readLinearSpan(obs: VersionObservation, git: d.Git, span: Range): LinearRead {
  const fact = obs.read(
    { base: span[0], head: span[1] },
    { kind: "manual", identifier: span[1] },
    null,
    span[0],
  );
  if (fact.tag === "unavailable") return { kind: "unavailable", error: fact };
  const rv = git(["rev-list", "--first-parent", "--parents", `${span[0]}..${span[1]}`]);
  if (rv.code !== 0) return { kind: "invalid" };
  const lines = rv.text.trim() === "" ? [] : rv.text.trim().split("\n");
  const cs = lines.map((l) => l.split(" "));
  if (cs.some((c) => c.length > 2)) return { kind: "merge" };
  if (cs.length === 0 || cs.at(-1)?.at(-1) !== span[0] || !cs.every((c) => c.length === 2))
    return { kind: "invalid" };
  return { kind: "ok", fact, count: cs.length };
}

function rebasedResolution(
  git: d.Git,
  repoDir: string,
  old: Range,
  cur: Range,
): boolean | null | Unavailable {
  const obs = new VersionObservation(git, repoDir, cur[1]);
  obs.loadObjects({ base: old[0], head: old[1] }, { base: cur[0], head: cur[1] });
  const [r1, r2] = [readLinearSpan(obs, git, old), readLinearSpan(obs, git, cur)];
  if (r1.kind === "merge" || r2.kind === "merge") return null;
  if (r1.kind === "unavailable") return r1.error;
  if (r2.kind === "unavailable") return r2.error;
  if (r1.kind === "invalid" || r2.kind === "invalid") return false;
  if (r1.fact.base === r2.fact.base || r1.count !== r2.count) return false;
  const mb = git(["merge-base", "--all", r1.fact.base, r2.fact.base]);
  const shared = mb.text.trim();
  if (mb.code !== 0 || (shared !== r1.fact.base && shared !== r2.fact.base)) return false;
  const rev = shared === r2.fact.base;
  const [f1, f2] = rev ? [r2.fact, r1.fact] : [r1.fact, r2.fact];
  const cm = git(["merge-base", "--all", f1.head, f2.base]);
  if (cm.code !== 0 || cm.text.trim() !== f1.base) return false;
  const mt = git(["merge-tree", "--write-tree", `--merge-base=${f1.base}`, f2.base, f1.head]);
  if (mt.code !== 0 || (rev && mt.text.trim() !== f2.tree)) return false;
  const rd = git(["range-diff", ...RD_FLAGS, `${old[0]}..${old[1]}`, `${cur[0]}..${cur[1]}`]);
  if (rd.code !== 0) return false;
  const pairs = [...rd.text.matchAll(PAIRED_ALL)].map((m) => `${m[1]}:${m[2]}`);
  return pairs.length === r1.count && pairs.every((p, i) => p === `${i + 1}:${i + 1}`);
}

export function rebasedResolutionAction(
  ctx: PairCtx,
  row: Row,
  cur: Range,
  priors: readonly Row[],
): string {
  const obs = new VersionObservation(ctx.git, ctx.repoDir, String(row.ref));
  let paired = true;
  for (const p of priors) {
    const src: Range = [String(p.base), String(p.head)];
    if (obs.preserves(src, cur) || obs.preserves(cur, src) || d.automaticMerge(ctx.git, src, cur))
      continue;
    const res = rebasedResolution(ctx.git, ctx.repoDir, src, cur);
    if (res === false || res === null) paired = false;
    else if (res !== true)
      return `restore ${res.missing} for ${res.endpoints.join(", ")}: ${res.recovery}`;
  }
  const runs = paired ? priors.map((p) => String(p.run_id)) : [];
  return `review the full range ${cur[0]}..${cur[1]} and record with ${fullFixCmd(ctx, row, cur[0], cur[1], runs)}`;
}

export function emptyDeltaAction(
  ctx: PairCtx,
  row: Row,
  targets: readonly (readonly [number, Row])[],
  options: d.Options,
  verified: readonly Row[],
): string | undefined {
  const blocking = targets.filter(([m, t]) => d.blocks(t, m, options)).map(([, t]) => t);
  if (blocking.length === 0) return undefined;
  const [base, head, delta] = [String(row.base), String(row.head), String(row.delta_from)];
  const status = d.diffStatus(ctx.git, delta, head);
  let [reason, rejected]: [string, readonly Row[]] = ["", blocking];
  if (status === 1) {
    const issues = d.deltaResolutionIssues(ctx.git, ctx.repoDir, row, blocking, verified);
    if (issues.length === 0) return undefined;
    reason = [...new Set(issues.map(([, msg]) => msg))].join("; ");
    rejected = issues.map(([t]) => t);
  } else {
    reason =
      status === 0 ? `delta ${delta}..${head} is empty` : `cannot read delta ${delta}..${head}`;
  }
  const obs = new VersionObservation(ctx.git, ctx.repoDir, String(row.ref));
  const cur: Range = [base, head];
  const covered = new Set<string>();
  for (const t of rejected) {
    const src: Range = [String(t.base), String(t.head)];
    if ((src[0] === base && d.sameTreeSucc(ctx.git, src[1], head)) || obs.preserves(src, cur))
      covered.add(d.rKey(src[0], src[1]));
    else if (src[0] !== base && (status === 0 || status === 1))
      defer("merge-resolution delta recovery is not ported");
  }
  const resolves = rejected
    .filter((t) => covered.has(d.rKey(t.base, t.head)))
    .map((t) => String(t.run_id));
  const ids = rejected.map((t) => String(t.run_id)).join(", ");
  return `${reason}; cannot resolve ${ids} from this delta; verify the fixes with a full review: ${fullFixCmd(ctx, row, base, head, resolves)}`;
}

export function validateResolutionRanges(
  ctx: PairCtx,
  row: Row,
  res: readonly (readonly [number, Row])[],
  options: d.Options,
  hist: readonly Row[],
): void {
  const [ex, delta] = [[String(row.base), String(row.head)] as Range, row.delta_from];
  const covered = d.truthy(delta)
    ? d.deltaCoverage(ctx.git, ctx.repoDir, hist, ex[0], String(delta), ex[1])
    : new Set<string>();
  const obs = new VersionObservation(ctx.git, ctx.repoDir, String(row.ref));
  for (const [m, prior] of res) validateOne(ctx, row, prior, m, options, covered, obs);
}

function checkRebasedCrossBase(ctx: PairCtx, row: Row, src: Range, ex: Range): boolean {
  if (d.truthy(row.delta_from) || d.hasRangeDiff(row) || src[0] === ex[0]) return false;
  const r = rebasedResolution(ctx.git, ctx.repoDir, src, ex);
  if (r === true) return true;
  if (r === false)
    d.fail(`resolve unpaired ranges with a full review: ${fullFixCmd(ctx, row, ex[0], ex[1])}`);
  if (r !== null) d.fail(`restore ${r.missing} for ${r.endpoints.join(", ")}: ${r.recovery}`);
  return false;
}

function validateOne(
  ctx: PairCtx,
  row: Row,
  prior: Row,
  round: number,
  options: d.Options,
  covered: ReadonlySet<string>,
  obs: VersionObservation,
): void {
  const [ex, delta] = [[String(row.base), String(row.head)] as Range, row.delta_from];
  const src: Range = [String(prior.base), String(prior.head)];
  if ((src[0] === ex[0] && src[1] === ex[1]) || covered.has(d.rKey(src[0], src[1]))) return;
  if (obs.preserves(src, ex) || (!d.truthy(delta) && obs.preserves(ex, src))) return;
  if (!d.truthy(delta) && d.blocks(prior, round, options)) {
    if (
      (src[0] === ex[0] && d.sameTreeSucc(ctx.git, src[1], ex[1])) ||
      d.automaticMerge(ctx.git, src, ex)
    )
      return;
    const hasMerge =
      src[0] !== ex[0] &&
      d.isAnc(ctx.git, src[1], ex[1]) &&
      ctx.git(["rev-list", "--merges", "-1", `${src[1]}..${ex[1]}`]).text.trim() !== "";
    if (hasMerge) defer("merge-resolution history is not ported");
  }
  if (checkRebasedCrossBase(ctx, row, src, ex)) return;
  const run = String(prior.run_id);
  const cmd = fullFixCmd(ctx, row, src[0], null, [run], src[1]);
  d.fail(
    `--resolves ${shellQuote(run)} is outside review ${String(row.run_id)}'s range; verify the fixes in a review of ${src[0]}..${src[1]} and record it with ${cmd}`,
  );
}

function rebasedPrefix(git: d.Git, repoDir: string, old: Range, cur: Range): string | null {
  const cnt = git(["rev-list", "--first-parent", "--count", `${old[0]}..${old[1]}`]);
  const n = cnt.code === 0 ? Number(cnt.text.trim()) : 0;
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  const cs = git(["rev-list", "--first-parent", "--reverse", `${cur[0]}..${cur[1]}`]);
  const list = cs.text.trim() === "" ? [] : cs.text.trim().split("\n");
  if (cs.code !== 0 || list.length <= n) return null;
  const pref = list[n - 1] ?? "";
  const obs = new VersionObservation(git, repoDir, old[1]);
  return obs.preserves(old, [cur[0], pref]) && d.linearDelta(git, pref, cur[1]) ? pref : null;
}

function rejectUnmatchedNew(ctx: PairCtx, old: Range, row: Row | null): never {
  const reason = "git range-diff omits the content of unmatched new commits";
  if (row === null) d.fail(reason);
  const cur: Range = [String(row.base), String(row.head)];
  const pref = !d.truthy(row.delta_from) ? rebasedPrefix(ctx.git, ctx.repoDir, old, cur) : null;
  if (pref !== null) {
    const cmd = d.rebaseReviewCommand(ctx.commandArgs, {
      repoDir: ctx.repoDir,
      repo: String(row.repo),
      ref: String(row.ref),
      old,
      base: cur[0],
      head: cur[1],
      author: authorObj(row),
      delta: pref,
    });
    d.fail(
      `${reason}; review the rebase with git range-diff ${old[0]}..${old[1]} ${cur[0]}..${pref} and the fix with git diff ${pref} ${cur[1]}; record with ${cmd}`,
    );
  }
  d.fail(
    `${reason}; review the full range and record with ${fullFixCmd(ctx, row, cur[0], cur[1])}`,
  );
}

export function rangeDiffPair(
  ctx: PairCtx,
  old: Range,
  cur: Range,
  row: Row | null,
  inferredBase = false,
): void {
  const reqFull = (reason: string): never => {
    if (row === null) d.fail(reason);
    d.fail(`${reason} with a full review: ${fullFixCmd(ctx, row, row.base, row.head)}`);
  };
  if (!d.isAnc(ctx.git, old[0], old[1]) || !d.isAnc(ctx.git, cur[0], cur[1]))
    d.fail("use ranges whose bases are ancestors of their heads for range-diff review");
  if (ctx.git(["merge-base", old[0], cur[0]]).code !== 0)
    d.fail("use ranges with shared base history for range-diff review");
  const merges = (r: Range) => {
    const out = ctx.git(["rev-list", "--merges", `${r[0]}..${r[1]}`]);
    if (out.code !== 0) d.fail("restore access to both Git ranges for range-diff review");
    return new Set(out.text.split("\n").filter((s) => s !== ""));
  };
  const [om, nm] = [merges(old), merges(cur)];
  const diffM = om.size !== nm.size || [...om].some((m) => !nm.has(m));
  if (diffM && (inferredBase || !d.droppedBaseMerge(ctx.git, old[0], om, nm)))
    reqFull("review unpaired merge commits");
  const rd = ctx.git(["range-diff", ...RD_FLAGS, `${old[0]}..${old[1]}`, `${cur[0]}..${cur[1]}`]);
  if (rd.code !== 0) d.fail("restore access to both Git ranges for range-diff review");
  if (!PAIRED_ONE.test(rd.text)) d.fail("git range-diff pairs no commits between the two ranges");
  if (DROPPED.test(rd.text)) reqFull("review other dropped commits");
  if (ADDED.test(rd.text)) rejectUnmatchedNew(ctx, old, row);
}

function validateRebaseSource(ctx: PairCtx, row: Row): void {
  const [ob, oh, b, h] = [row.old_base, row.old_head, row.base, row.head];
  if (!d.truthy(b) || !d.truthy(h)) return;
  if (d.reviewCommit(ctx.git, ob) === undefined || d.reviewCommit(ctx.git, oh) === undefined)
    return;
  const mb = ctx.git(["merge-base", String(ob), String(oh)]);
  const corr = mb.text.trim();
  if (corr === ob) return;
  const [cur, delta] = [[String(b), String(h)] as Range, row.delta_from];
  const reason = `${String(ob)} is not an ancestor of ${String(oh)}`;
  if (mb.code === 0 && corr !== oh && corr !== b) {
    try {
      const targetEnd = d.truthy(delta) ? String(delta) : cur[1];
      rangeDiffPair(ctx, [corr, String(oh)], [cur[0], targetEnd], null, true);
      const cmd = d.rebaseReviewCommand(ctx.commandArgs, {
        repoDir: ctx.repoDir,
        repo: String(row.repo),
        ref: String(row.ref),
        old: [corr, String(oh)],
        base: cur[0],
        head: cur[1],
        author: authorObj(row),
        delta,
      });
      d.fail(`${reason}; rerun with ${cmd}`);
    } catch (e) {
      if (e instanceof d.EvidenceError && e.message.startsWith(`${reason}; rerun with `)) throw e;
    }
  }
  d.fail(
    `${reason}; review the full range and record with ${fullFixCmd(ctx, row, cur[0], cur[1])}`,
  );
}
