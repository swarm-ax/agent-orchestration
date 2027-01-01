// #617 B7a P5: cap history, range pin, cap-recovery, cap-replacement, and locked cap writer helpers.
import { mkdirSync } from "node:fs";

import * as rec from "../landing/cap-recovery.ts";
import * as rep from "../landing/cap-replacement.ts";
import { identifiedReviewRun } from "./final-review.ts";
import { capCmd, included, queryHold } from "./node-cap-query.ts";
import { movedHold, plainPath } from "./node-cap-update.ts";
import * as rev from "./node-round-adapters.ts";
import * as h from "./node-round-helpers.ts";
import * as io from "./node-round-io.ts";
import { withReviewSnapshot } from "./record-snapshot.ts";

export { capCmd };
export { checkQueryAuthors } from "./node-cap-query.ts";
type RepCtx = rep.ReplacementContext;
type Claim = Parameters<typeof rep.planReplacementDispatch>[1];
type RH = Readonly<{ caps: readonly rev.Row[]; rounds: readonly rev.Row[] }>;
type RR = Readonly<{ base: string; head: string }>;
type RepOut = Readonly<{ projection: rep.SlotProjection; dispatch: rep.DispatchDecision }>;
type Pin = readonly [string, string] | string;
export type HoldCtx = {
  a: rev.Row;
  root: string;
  repo: string;
  env: h.Env;
  git?: ReturnType<typeof rev.reviewGit>;
  conf?: boolean | undefined;
};
export type CapIo = {
  al: io.Aliases;
  check: () => void;
  rp: (p: string) => string;
  append: (r: rev.Row, f: () => void) => void;
};
const CAP_EV: readonly string[] = ["review-round", "review-cap"];
const BAD_ADJ = "remove injected dispositions from the raw review ledger and rerun land-check";
const lowSha = (v: unknown) =>
  h.isStr(v) && rev.isCommitSha(v.toLowerCase()) ? v.toLowerCase() : null;

export function nodeCapHistory(
  p: string,
  rp: string,
  rf: unknown,
  al: io.Aliases,
  shadowMatch?: (row: rev.Row, admitted: boolean, reader: string) => boolean,
): rev.CapHistory {
  const [rk, sc]: [unknown, rev.Positioned<number>[]] = [rev.capRefKey(rf), []];
  for (const [pos, raw] of rev.reviewEntries(p, { events: CAP_EV, strict: true })) {
    const r = rev.reviewRow(raw);
    const hit = io.aliasRepo(r.repo, al) === rp && rev.capRefKey(r.ref) === rk;
    if (shadowMatch ? shadowMatch(r, hit, "cap") : hit) sc.push([pos, r]);
  }
  return projectCapHistory(sc, undefined, () => rev.readAdjudicationRows(p));
}

/** The rounds, decision and final review in rows already scoped to one cap key. */
export function projectCapHistory(
  sc: rev.Positioned<number>[],
  adjudicated = "adjudicated rounds need history",
  history?: () => Iterable<rev.Row>,
): rev.CapHistory {
  const [byRun, caps] = [new Map<string, rev.Row>(), [] as rev.Row[]];
  for (const [pos, r] of rev.historical(sc, { evidence: rev.roundEvidence })) {
    if (r.event === "review-cap") caps.push(r);
    else {
      if (Object.hasOwn(r, "_adjudications")) throw new io.forge.PyValueError(BAD_ADJ);
      if (history === undefined && rev.truthy(r.adjudication_ids)) h.defer(adjudicated);
      byRun.set(JSON.stringify([rev.capRefKey(r.ref), rev.runKey(r.run_id) ?? pos]), r);
    }
  }
  let rounds: readonly rev.Row[] = [...byRun.values()];
  if (history !== undefined) {
    const attached = rev.attach(rounds, history);
    if ("message" in attached) throw new io.forge.PyValueError(attached.message);
    rounds = attached.rows;
  }
  const v1 = caps.some((c) => Object.hasOwn(c, "cap_v1"));
  const closeCap = caps.find((c) => c.decision === "close-and-redesign");
  const lv1 = [...caps].reverse().find((c) => Object.hasOwn(c, "cap_v1"));
  const dec = closeCap ?? (v1 ? lv1 : caps.at(-1)) ?? {};
  const closeRound = rounds.findLast((r) => r.cap_decision === "close-and-redesign");
  const fin =
    closeRound ??
    (rev.truthy(dec.cap_v1)
      ? {}
      : (rounds.find((r) => rev.truthy(r.cap_decision) && rev.sameRun(r.run_id, dec.worker_run)) ??
        {}));
  return { rounds, decision: dec, final: fin, snapshots: caps };
}

export const evaluateNodeCapRecovery: typeof rec.evaluateCapRecovery = rec.evaluateCapRecovery;

/** Connects P7b's `#1894` single-projection replacement flow, defaulting `emitReplacement` to `false`. */
export function evaluateNodeCapReplacement(
  h0: RH,
  rng: RR,
  ctx: RepCtx,
  c: Claim,
  open = true,
): RepOut {
  const s = { ...h0, ...rng, obligationOpen: open, resolveFamily: ctx.resolveFamily };
  const [projection, emit] = [
    rep.projectCapSlot(s),
    ctx.emitReplacement ?? rep.DEFAULT_EMIT_REPLACEMENT,
  ];
  const gated: RepCtx = { ...ctx, emitReplacement: emit };
  return { projection, dispatch: rep.planReplacementDispatch(projection, c, gated) };
}

function includesReviewedHead(git: rev.Git, head: unknown, base: string) {
  return (
    h.isStr(head) &&
    rev.isCommitSha(head) &&
    rev.reviewCommit(git, base) === base &&
    rev.uniqueMergeBase(git, head, base) === head
  );
}

function changedPaths(
  res: rec.CapRecoveryResult,
  sameBase: boolean,
  allowMovedChange: boolean,
): readonly string[] {
  const out = res.outsidePaths ?? [];
  const conf = res.conflictedPaths ?? [];
  if (!sameBase && (!allowMovedChange || conf.length > 0 || out.length === 0))
    return h.defer("changed-base post-cap patch hold needs Python");
  const chg = out.length > 0 ? out : conf;
  if (chg.some((k) => !plainPath(k))) return h.defer("non-ASCII diff path needs Python");
  return chg;
}

export function patchHold(
  c: HoldCtx,
  ref: string,
  fin: rev.Row,
  b: unknown,
  hd: unknown,
  allowMovedChange = false,
): string | undefined {
  const close = capCmd(c.a, ref, c.repo, c.root, "--close-and-redesign");
  if (!h.isStr(b) || !h.isStr(hd)) return `run ${close}`;
  const git = c.git ?? io.checkoutGit({ cwd: c.root, env: c.env });
  if (
    allowMovedChange &&
    b !== fin.base &&
    c.conf !== true &&
    !includesReviewedHead(git, fin.head, b)
  )
    return movedHold(c, ref, fin, b, hd, close);
  const res = rec.evaluateCapRecovery(git, { ...c, ref, final: fin, base: b, head: hd });
  if (res.kind === "hold") {
    if (res.reason !== "post-cap-base-includes-reviewed-head")
      return h.defer("post-cap range unavailable");
    return included(c, ref, hd);
  }
  if (res.kind === "a") return undefined;
  if (res.kind === "b" && c.conf === true) return res.action;
  if (res.kind === "f") return c.conf === true ? res.action : undefined;
  if (res.kind === "e") return `run ${close}`;
  const chg = changedPaths(res, b === fin.base, allowMovedChange);
  return chg.length > 0
    ? `the PR patch changed after the cap (${chg.join(", ")}), so run ${close}`
    : `run ${close}`;
}

const RANGE_KEYS = ["scope", "old_base", "old_head"] as const;
const FINAL_BLOCKING = [
  "regression-vs-base",
  "security",
  "data-loss",
  "false-pass",
  "hang",
  "ci-fail",
] as const;

function rebaseFindingsBlocked(row: rev.Row): boolean {
  if (rev.truthy(row.unexecuted)) return true;
  if (row.result === "clean") return false;
  if (row.result === "regression" || row.result === "design-gap") return true;
  const counts = rev.isMap(row.finding_classes) ? row.finding_classes : undefined;
  return (
    !counts ||
    Object.keys(counts).length === 0 ||
    FINAL_BLOCKING.some((kind) => Object.hasOwn(counts, kind))
  );
}

/** `check_cap_rebase` (orch_review_cap.py:633): runs `patchHold` first, then validates a fresh
 *  identified review of the updated range and derives `{ full_rebase: true, cap_decision: "land" }`. */
export function checkCapRebase(
  hc: HoldCtx,
  row: rev.Row,
  fin: rev.Row,
  rounds: readonly rev.Row[],
  updated: rev.CapHooks["updatedRangeAction"],
): rev.Row | string {
  const hold = patchHold(hc, String(row.ref), fin, row.base, row.head, true);
  if (hold !== undefined) return hold;
  const base = h.isStr(row.base) ? row.base : "";
  const head = h.isStr(row.head) ? row.head : "";
  const git = hc.git ?? io.checkoutGit({ cwd: hc.root, env: hc.env });
  const moved = base !== "" && head !== "" && base !== fin.base && head !== fin.head;
  const validRange =
    moved &&
    base !== head &&
    !RANGE_KEYS.some((key) => Object.hasOwn(row, key)) &&
    !rev.truthy(row.delta_from) &&
    row.dirty === false &&
    identifiedReviewRun(row) &&
    rounds.every((prior) => !rev.sameRun(prior.run_id, row.run_id)) &&
    rev.uniqueMergeBase(git, base, head) === base;
  const close = capCmd(hc.a, row.ref, row.repo, hc.root, "--close-and-redesign");
  if (validRange) {
    return {
      full_rebase: true,
      cap_decision: rebaseFindingsBlocked(row) ? "close-and-redesign" : "land",
    };
  }
  if (moved) return updated(fin, base, head);
  return `run ${close}`;
}

// Keep the original recovery path for unchanged bases and legacy coordinates.
// A moved range needs the same transition proof for a verdict and for a repin.
export function capQueryHold(
  c: HoldCtx,
  ref: string,
  final: rev.Row,
  base: unknown,
  head: unknown,
): string | undefined {
  const sha = (v: unknown): v is string => h.isStr(v) && rev.isCommitSha(v);
  if (base === final.base || !sha(base) || !sha(head) || !sha(final.base) || !sha(final.head))
    return patchHold(c, ref, final, base, head);
  return queryHold(c, ref, { ...final, base: final.base, head: final.head }, base, head);
}

export function pinRange(
  t: rev.CapTurn,
  ref: string,
  dec: rev.Row,
  env: h.Env,
  admission?: h.Admission,
): Pin {
  const retry = `run ${capCmd(t.a, ref, t.repo, t.root)} --base "$REVIEW_BASE" --head "$REVIEW_HEAD" with the current PR range`;
  const [start, head] = [lowSha(t.a.base), lowSha(t.a.head)];
  if (start === null || head === null) return retry;
  const git = io.checkoutGit({ cwd: t.root, env });
  const ok = rev.reviewCommit(git, start) === start && rev.reviewCommit(git, head) === head;
  const base = ok ? rev.uniqueMergeBase(git, start, head) : undefined;
  if (base === undefined || base === head) return retry;
  const tip = io.nodeTarget(t.a, t.root, t.assets, env, () => undefined, admission?.git).tip;
  if (tip !== undefined && tip !== "" && git(["merge-base", "--is-ancestor", base, tip]).code !== 0)
    return retry;
  if (rev.truthy(dec) && base !== dec.base) {
    const repo = h.isStr(dec.repo) ? dec.repo : t.repo;
    const hold = capQueryHold({ a: t.a, root: t.root, repo, env }, ref, dec, base, head);
    if (hold !== undefined) return hold;
  }
  return [base, head];
}

export function runCapLock<T>(
  t: rev.CapTurn,
  cap: CapIo,
  opts: import("./node-round-ports.ts").NodeRoundOptions,
  prepare: () => () => T,
): T {
  let prepared = false;
  return withReviewSnapshot(
    t.path,
    {
      env: opts.env,
      ...(opts.lockBudget === undefined ? {} : { locks: opts.lockBudget }),
      realpath: cap.rp,
      makedirs: (dir) => mkdirSync(dir, { recursive: true }),
      refresh: opts.admission?.verify ?? (() => undefined),
    },
    { targetRepos: [t.repo], targetRefs: [t.ref], aliases: cap.al },
    (lines, current) => {
      try {
        opts.admission?.prepare(t.repo, lines, current);
        const write = prepare();
        prepared = true;
        return write;
      } catch (error) {
        if (error instanceof h.Changed) throw error;
        if (prepared && h.deferralReason(error) !== undefined)
          throw new io.forge.PyValueError("review ledger state changed; rerun review-round");
        throw error;
      }
    },
  );
}

export function capIo(t: rev.CapTurn, cwd: string, env: h.Env, admission?: h.Admission): CapIo {
  const [al, f] = [io.repoAliases(t.assets.map), io.forge.nodeStateFiles(cwd)];
  const w = io.reviewWriter(
    t.path,
    { map: t.assets.map, text: t.assets.text },
    { env, skillVersion: h.installedVersion() },
  );
  const append = (row: rev.Row, ready: () => void): void => {
    const held = w(
      io.decorateLocal(row, t.a.ref, admission?.identity, admission?.differences()),
      admission?.verify ?? (() => undefined),
      ready,
    );
    if (held !== undefined) throw new io.forge.PyValueError(held);
  };
  return { al, check: w.check, rp: (p) => f.realpath(p), append };
}
