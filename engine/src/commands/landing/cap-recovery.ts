// B7a P7b (#617): cap-update conflict-confined recovery (cases a-f) over a read-only Git port.
// Silent Defer on unsupported shapes runs before any git command, write, lockfile, or output.
import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { strip } from "../../core/yaml.ts";
import type { Row } from "../review/projection.ts";
import { isCommitSha, reviewCommit, uniqueMergeBase, type Git } from "../review/refs.ts";
import { Defer, isAscii } from "../review/report-text.ts";
import { validUnexecuted } from "../review/report.ts";
import { optStr, orchCommand, type LandArgs } from "./command.ts";

export const CAP_FILES: readonly string[] = ["assets", "catalog", "ledger"];
type Strs = readonly string[];
type Pair = readonly [string, string];
export type CapRange = { base: string; head: string };
export type CapTarget = { a: LandArgs; root: string; repo: string; ref: string };
type Ct = CapTarget;
export type CapRecoveryInput = CapTarget & CapRange & { final: Row };
type CapPaths = { conflictedPaths?: Strs; outsidePaths?: Strs; unexecuted?: Strs };
type CapMeta = { decision?: string; requiredReview?: string; reason?: string; action?: string };
export type CapRecoveryResult = CapPaths &
  CapMeta & { kind: "a" | "b" | "c" | "d" | "e" | "f" | "hold"; underlyingCase?: "a" | "b" | "e" };
type In = CapRecoveryInput;
type Res = CapRecoveryResult;

export const has = <T>(v: T | undefined): v is T => v !== undefined;
function rawStr(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return s;
}
const cut = (s: string, c: string) => (s.endsWith(c) ? s.slice(0, -1) : s);
const eol = (l: string) => cut(cut(l, "\n"), "\r");
const asLine = (l: string, i: number, xs: Strs) =>
  i + 1 < xs.length ? [l + "\n"] : l !== "" ? [l] : [];
const linesOf = (t: string): string[] => (t === "" ? [] : t.split("\n").flatMap(asLine));
function markW(b: string, ch: "<" | ">", lbl: string): number {
  let w = 0;
  while (w < b.length && b[w] === ch) w++;
  return w >= 7 && b.slice(w) === ` ${lbl}` ? w : 0;
}

/** Splits a merge-tree conflicted blob into its fixed non-conflicted line segments `[F_0..F_k]`. */
export function parseConflictSegments(text: string, nB: string, oH: string): Strs[] | undefined {
  const segs: string[][] = [[]];
  let [cur, mode, w] = [segs[0] ?? [], 0, 0];
  for (const line of linesOf(text)) {
    const b = eol(line);
    if (mode === 0) {
      const s = markW(b, "<", nB);
      if (s > 0) [mode, w] = [1, s];
      else if (markW(b, ">", oH) > 0) return undefined;
      else cur.push(line);
    } else if (mode === 1 ? b === "=".repeat(w) : b === ">".repeat(w) + ` ${oH}`) {
      if (mode === 2) segs.push((cur = []));
      mode = mode === 1 ? 2 : 0;
    } else if (markW(b, "<", nB) > 0) return undefined;
  }
  return mode === 0 && segs.length > 1 ? segs : undefined;
}

const eqAt = (ls: Strs, at: number, seg: Strs) =>
  at >= 0 && at + seg.length <= ls.length && seg.every((l, i) => ls[at + i] === l);
const hasMark = (ls: Strs, lo: number, hi: number, b: string, h: string) =>
  ls.slice(lo, hi).some((l) => markW(eol(l), "<", b) > 0 || markW(eol(l), ">", h) > 0);

/** True iff `resolved` differs from `merged` strictly inside merge-tree conflict blocks. */
export function confinedToConflicts(merged: string, res: string, b: string, h: string): boolean {
  const segs = parseConflictSegments(merged, b, h);
  if (!has(segs)) return false;
  const ls = linesOf(res);
  const [first, last] = [segs[0] ?? [], segs.at(-1) ?? []];
  const end = ls.length - last.length;
  if (first.length > end || !eqAt(ls, 0, first) || !eqAt(ls, end, last)) return false;
  let pos = first.length;
  for (const seg of segs.slice(1, -1)) {
    let at = pos;
    while (at + seg.length <= end && !eqAt(ls, at, seg)) at++;
    if (at + seg.length > end || hasMark(ls, pos, at, b, h)) return false;
    pos = at + seg.length;
  }
  return !hasMark(ls, pos, end, b, h);
}

export const readUnexecuted = (r: Row): Strs => {
  const v = r.unexecuted;
  if (v === undefined || v === null || (Array.isArray(v) && v.length === 0)) return [];
  if (validUnexecuted(v) !== true) throw new Defer("unsupported unexecuted shape");
  return v as string[];
};
export function capOrch(c: Ct, s: string, l: string, f = "--repo-name", x: Strs = []): string {
  const r = c.repo !== "" ? [f, c.repo] : [];
  const d = c.root !== "" ? ["--repo-dir", c.root] : [];
  return orchCommand(c.a, s, [...l.split(" "), "--ref", c.ref, ...r, ...d, ...x], CAP_FILES);
}
function closeRes(i: In, kind: "c" | "d", conflictedPaths: Strs, outsidePaths: Strs): Res {
  const c = capOrch(i, "review-round", "--cap --close-and-redesign");
  const w = kind === "c" ? "outside conflicted regions" : "after the cap";
  const p = outsidePaths.join(", ");
  const action = p !== "" ? `patch changed ${w} (${p}); run ${c}` : `run ${c}`;
  const h = { kind, decision: "close-and-redesign", reason: "post-cap-patch-changed" } as const;
  return { ...h, conflictedPaths, outsidePaths, action };
}
function acceptOrF(i: In, k: "a" | "b" | "e", [b, h]: Pair, unex: Strs, conf: Strs): Res {
  const p = { conflictedPaths: conf, outsidePaths: [] as Strs };
  if (unex.length === 0 && k !== "b")
    return { kind: k, decision: "accept", requiredReview: "none", ...p };
  const im = typeof i.final.implementer === "string" ? i.final.implementer : "";
  const extra = ["--base", b, "--head", h, ...(im !== "" ? ["--implementer", im] : [])];
  const sel = capOrch(i, "select", "--role reviewer --final-review", "--repo", extra);
  const pre = `run ${sel} --available "$CROSS_FAMILY_OFFERS" --risk "$REVIEW_RISK" and record`;
  if (unex.length > 0) {
    const f = { kind: "f" as const, decision: "full-cross-family-review", underlyingCase: k };
    const r = { requiredReview: "full-cross-family", unexecuted: unex, ...p };
    return { ...f, ...r, action: `${pre} clean full cross-family review` };
  }
  const r = { kind: "b" as const, decision: "restricted-final-review", ...p };
  return { ...r, requiredReview: "restricted-cross-family", action: `${pre} review ${h}` };
}
function unavail(i: In, why: string): Res {
  const cap = capOrch(i, "review-round", `--cap --base ${i.base} --head ${i.head}`);
  const action = `${why}; run git -C ${shellQuote(i.root)} fetch --all and retry ${cap}`;
  return { kind: "hold", reason: "post-cap-range-unavailable", action };
}

function diffRaw(git: Git, left: string, right: string): Map<string, Strs> {
  const res = git(["diff-tree", "-r", "-z", "--no-renames", "--raw", left, right]);
  const map = new Map<string, Strs>();
  const parts = res.code === 0 ? rawStr(res.stdoutBytes).split("\0") : [];
  for (let k = 0; k + 1 < parts.length; k += 2) {
    const raw = parts[k] ?? "";
    const m = (raw.startsWith(":") ? raw.slice(1) : raw).split(" ");
    if (m.length >= 5 && (parts[k + 1] ?? "") !== "") map.set(parts[k + 1] ?? "", m);
  }
  return map;
}
function findOutside(git: Git, [mT, nT]: Pair, conf: ReadonlySet<string>, nB: string, oH: string) {
  const changed = diffRaw(git, mT, nT);
  const out = new Set<string>();
  for (const p of changed.keys()) {
    const m = changed.get(p);
    if (m === undefined) continue;
    const [a, b] = [git(["cat-file", "blob", m[2] ?? ""]), git(["cat-file", "blob", m[3] ?? ""])];
    const bin = a.stdoutBytes.includes(0) || b.stdoutBytes.includes(0);
    const ok = conf.has(p) && m[4] === "M" && m[0] === m[1] && a.code === 0 && b.code === 0 && !bin;
    if (!ok || !confinedToConflicts(rawStr(a.stdoutBytes), rawStr(b.stdoutBytes), nB, oH))
      out.add(p);
  }
  for (const p of conf) if (!changed.has(p)) out.add(p);
  return [...out].sort();
}
function replayMoved(git: Git, i: In, [oB, oH]: Pair, nR: Pair, unex: Strs): Res {
  const anc = git(["merge-base", "--is-ancestor", oB, nR[0]]);
  if (anc.code !== 0) return anc.code === 1 ? closeRes(i, "c", [], []) : unavail(i, "no ancestry");
  const mt = "-c merge.conflictStyle=merge merge-tree --write-tree -z".split(" ");
  const replay = git([...mt, `--merge-base=${oB}`, nR[0], oH]);
  if (replay.code === 129) throw new Defer("merge-tree --merge-base unsupported");
  const parts = rawStr(replay.stdoutBytes).split("\0");
  const mT = parts[0] ?? "";
  const nT = strip(rawStr(git(["rev-parse", `${nR[1]}^{tree}`]).stdoutBytes));
  if ((replay.code !== 0 && replay.code !== 1) || !isCommitSha(mT) || !isCommitSha(nT))
    return unavail(i, "missing replay tree");
  if (replay.code === 0) {
    const out = [...diffRaw(git, mT, nT).keys()].sort();
    return mT === nT ? acceptOrF(i, "a", nR, unex, []) : closeRes(i, "c", [], out);
  }
  const conf = new Set<string>();
  for (const e of parts.slice(1)) {
    if (e === "") break;
    if (e.includes("\t")) conf.add(e.slice(e.indexOf("\t") + 1));
  }
  const [out, sorted] = [findOutside(git, [mT, nT], conf, nR[0], oH), [...conf].sort()];
  return out.length > 0 ? closeRes(i, "c", sorted, out) : acceptOrF(i, "b", nR, unex, sorted);
}

function checkInput(i: In): Strs {
  const im = i.final.implementer;
  const badIm = im !== undefined && im !== null && (typeof im !== "string" || !isAscii(im));
  if (![i.root, i.repo, i.ref].every(isAscii) || badIm) throw new Defer("non-ASCII cap input");
  return readUnexecuted(i.final);
}

/** Evaluates `#617` cap-update cases a-f for `(final.base..final.head)` -> `(base..head)`. */
export function evaluateCapRecovery(git: Git, i: In): Res {
  const unex = checkInput(i);
  const [oB, oH] = [reviewCommit(git, i.final.base), reviewCommit(git, i.final.head)];
  const [nB, nH] = [reviewCommit(git, i.base), reviewCommit(git, i.head)];
  if (has(oB) && has(oH) && has(nB) && nB !== oB && uniqueMergeBase(git, oH, nB) === oH) {
    const a = ["--repo", i.root, "--repo-name", i.repo, "--ref", i.ref];
    const ex = ["--risk", optStr(i.a, "risk") ?? "high", "--head", i.head];
    const lc = orchCommand(i.a, "land-check", [...a, ...ex], [...CAP_FILES, "available"]);
    return { kind: "hold", reason: "post-cap-base-includes-reviewed-head", action: `run ${lc}` };
  }
  if (!has(oB) || !has(oH) || !has(nB) || !has(nH)) return unavail(i, "missing range objects");
  if (oB === oH || nB === nH || uniqueMergeBase(git, nB, nH) !== nB) return unavail(i, "bad");
  if (nB === oB && nH === oH) return acceptOrF(i, "e", [nB, nH], unex, []);
  if (nB === oB) return closeRes(i, "d", [], [...diffRaw(git, oH, nH).keys()].sort());
  return replayMoved(git, i, [oB, oH], [nB, nH], unex);
}

type FamOpt = string | undefined;
type UnexExp = CapRange & { implementerFamily?: FamOpt; reviewerFamily?: FamOpt };
/** Case f: true iff `r` is a clean full cross-family review on exact `(base, head)` with no UNEXECUTED. */
export function clearsCapUnexecuted(r: Row, e: UnexExp): boolean {
  const [im, rv] = [e.implementerFamily ?? "", e.reviewerFamily ?? ""];
  const ok = isCommitSha(e.base) && isCommitSha(e.head) && im !== "" && rv !== "" && im !== rv;
  const full = (r.delta_from ?? "") === "" && (r.scope ?? "") === "";
  const clean = r.base === e.base && r.head === e.head && r.result === "clean" && r.dirty === false;
  return ok && clean && full && readUnexecuted(r).length === 0;
}
