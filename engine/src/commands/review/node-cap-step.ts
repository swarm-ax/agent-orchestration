// #617 B7a P5: cap history, range pin, cap-recovery, cap-replacement, and locked cap writer helpers.
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

import * as rec from "../landing/cap-recovery.ts";
import * as rep from "../landing/cap-replacement.ts";
import * as land from "../landing/entry.ts";
import * as rev from "./entry.ts";
import * as h from "./node-round-helpers.ts";
import * as io from "./node-round-io.ts";
import { underReviewsLock } from "./reviews-lock.ts";

export type HoldCtx = Readonly<{
  a: land.LandArgs;
  root: string;
  repo: string;
  env: h.Env;
  conf?: boolean | undefined;
}>;
export type CapIo = Readonly<{
  al: io.Aliases;
  check: () => void;
  realpath: (p: string) => string;
  append: (r: rev.Row, ready: () => void) => void;
}>;
type Claim = Parameters<typeof rep.planReplacementDispatch>[1];
type RH = Readonly<{ caps: readonly rev.Row[]; rounds: readonly rev.Row[] }>;
type RR = Readonly<{ base: string; head: string }>;
type RepOut = Readonly<{ projection: rep.SlotProjection; dispatch: rep.DispatchDecision }>;
const FILES: readonly string[] = ["assets", "catalog", "ledger"];
const CAP_EV: readonly string[] = ["review-round", "review-cap"];
const lowSha = (v: unknown) =>
  h.isStr(v) && rev.isCommitSha(v.toLowerCase()) ? v.toLowerCase() : null;

export function capCmd(
  a: land.LandArgs,
  ref: unknown,
  rp: unknown,
  rt?: unknown,
  ...x: string[]
): string {
  const f = ["--cap", "--ref", String(ref)];
  if (h.isStr(rp)) f.push("--repo-name", rp);
  if (h.isStr(rt)) f.push("--repo-dir", rt);
  return land.orchCommand(a, "review-round", [...f, ...x], FILES);
}

export function nodeCapHistory(
  p: string,
  repo: string,
  ref: unknown,
  al: io.Aliases,
): rev.CapHistory {
  const rk = rev.capRefKey(ref);
  const sc: rev.Positioned<number>[] = [];
  for (const [pos, raw] of rev.reviewEntries(p, { events: CAP_EV, strict: true })) {
    const r = rev.reviewRow(raw);
    if (io.aliasRepo(r.repo, al) === repo && rev.capRefKey(r.ref) === rk) sc.push([pos, r]);
  }
  const [byRun, caps] = [new Map<string, rev.Row>(), [] as rev.Row[]];
  for (const [pos, r] of rev.historical(sc, { evidence: rev.roundEvidence })) {
    if (r.event === "review-cap") caps.push(r);
    else {
      if (Object.hasOwn(r, "_adjudications"))
        throw new io.forge.PyValueError(
          "remove injected dispositions from the raw review ledger and rerun land-check",
        );
      if (rev.truthy(r.adjudication_ids))
        h.defer("adjudicated rounds need the adjudication history");
      const id = rev.runKey(r.run_id) ?? String(pos);
      byRun.set(`${rev.capRefKey(r.ref) ?? "None"}\0${id}`, r);
    }
  }
  const rounds = [...byRun.values()];
  const v1 = caps.some((c) => Object.hasOwn(c, "cap_v1"));
  const dec =
    (v1
      ? (caps.find((c) => c.decision === "close-and-redesign") ??
        [...caps].reverse().find((c) => Object.hasOwn(c, "cap_v1")))
      : caps.at(-1)) ?? {};
  const fin = rev.truthy(dec.cap_v1)
    ? {}
    : (rounds.find((r) => rev.truthy(r.cap_decision) && rev.sameRun(r.run_id, dec.worker_run)) ??
      {});
  return { rounds, decision: dec, final: fin, snapshots: caps };
}

export const evaluateNodeCapRecovery: typeof rec.evaluateCapRecovery = rec.evaluateCapRecovery;

/** Connects P7b's `#1894` single-projection replacement flow, defaulting `emitReplacement` to `false`. */
export function evaluateNodeCapReplacement(
  h0: RH,
  rng: RR,
  ctx: rep.ReplacementContext,
  claim: Claim,
  open = true,
): RepOut {
  const s = { ...h0, ...rng, obligationOpen: open, resolveFamily: ctx.resolveFamily };
  const projection = rep.projectCapSlot(s);
  const gated: rep.ReplacementContext = {
    ...ctx,
    emitReplacement: ctx.emitReplacement ?? rep.DEFAULT_EMIT_REPLACEMENT,
  };
  return { projection, dispatch: rep.planReplacementDispatch(projection, claim, gated) };
}

export function patchHold(
  c: HoldCtx,
  ref: string,
  final: rev.Row,
  base: unknown,
  head: unknown,
): string | undefined {
  const close = capCmd(c.a, ref, c.repo, c.root, "--close-and-redesign");
  if (!h.isStr(base) || !h.isStr(head)) return `run ${close}`;
  const git = io.checkoutGit({ cwd: c.root, env: c.env });
  const res = rec.evaluateCapRecovery(git, { ...c, ref, final, base, head });
  if (res.kind === "hold") {
    if (res.reason !== "post-cap-base-includes-reviewed-head")
      return h.defer("post-cap range unavailable needs VersionObservation recovery");
    const r = land.optStr(c.a, "risk") ?? "high";
    const lc = land.orchCommand(
      c.a,
      "land-check",
      ["--repo", c.root, "--repo-name", c.repo, "--ref", ref, "--risk", r, "--head", head],
      [...FILES, "available"],
    );
    return `the supplied base includes the reviewed head, so recover the full range with ${lc}`;
  }
  if (res.kind === "a") return undefined;
  if (res.kind === "b" && c.conf === true) return res.action;
  if (res.kind === "f") return c.conf === true ? res.action : undefined;
  if (res.kind === "e") return `run ${close}`;
  const out = res.outsidePaths ?? [];
  const chg = out.length > 0 ? out : (res.conflictedPaths ?? []);
  return chg.length > 0
    ? `the PR patch changed after the cap (${chg.join(", ")}), so run ${close}`
    : `run ${close}`;
}

export function pinRange(
  t: rev.CapTurn,
  ref: string,
  dec: rev.Row,
  env: h.Env,
): readonly [string, string] | string {
  const retry = `run ${capCmd(t.a, ref, t.repo, t.root)} --base "$REVIEW_BASE" --head "$REVIEW_HEAD" with the current PR range`;
  const [start, head] = [lowSha(t.a.base), lowSha(t.a.head)];
  if (start === null || head === null) return retry;
  const git = io.checkoutGit({ cwd: t.root, env });
  const valid = rev.reviewCommit(git, start) === start && rev.reviewCommit(git, head) === head;
  const base = valid ? rev.uniqueMergeBase(git, start, head) : undefined;
  if (base === undefined || base === head) return retry;
  const tip = io.nodeTarget(t.a, t.root, t.assets, env, () => undefined).tip;
  if (tip !== undefined && tip !== "" && git(["merge-base", "--is-ancestor", base, tip]).code !== 0)
    return retry;
  if (rev.truthy(dec) && base !== dec.base) {
    const repo = h.isStr(dec.repo) ? dec.repo : t.repo;
    const hold = patchHold({ a: t.a, root: t.root, repo, env }, ref, dec, base, head);
    if (hold !== undefined) return hold;
  }
  return [base, head];
}

export function runCapLock<T>(path: string, realpath: (p: string) => string, fn: () => T): T {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  return underReviewsLock(realpath(path), undefined, fn);
}

export function capIo(t: rev.CapTurn, cwd: string, env: h.Env): CapIo {
  const [al, f] = [io.repoAliases(t.assets.map), io.forge.nodeStateFiles(cwd)];
  const w = io.reviewWriter(t.path, t.assets, { env, skillVersion: h.installedVersion() });
  const append = (row: rev.Row, ready: () => void): void => {
    const held = w(io.decorateLocal(row), () => undefined, ready);
    if (held !== undefined) throw new io.forge.PyValueError(held);
  };
  return { al, check: w.check, realpath: (p) => f.realpath(p), append };
}
