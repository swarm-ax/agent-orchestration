// NP-1c-2: pure Git checks for delta resolution issues, coverage, and merge ancestry.
import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { PyValueError } from "../landing/forge/errors.ts";
import { reviewOutcome, type ReviewOptions } from "./outcome.ts";
import { truthy, type Row } from "./projection.ts";
import { isCommitSha, reviewCommit, type Git } from "./refs.ts";
import { REVIEW_RESULTS } from "./report.ts";
import { resolutionIssue, resolutionSourceReady, reviewRowShape, runKey } from "./resolutions.ts";
import { committedScopeCommand, rebaseReviewCommand, reviewFixCommand } from "./round-commands.ts";

export {
  committedScopeCommand,
  PyValueError,
  rebaseReviewCommand,
  reviewCommit,
  reviewFixCommand,
  reviewOutcome,
  REVIEW_RESULTS,
  truthy,
};
export type { Git, ReviewOptions, Row };
export type Range = readonly [string, string];
export type Options = ReviewOptions;

export class EvidenceError extends Error {}
export function fail(msg: string): never {
  throw new EvidenceError(msg);
}

const WS = pythonRegex(String.raw`\s+`, "g");
const ZERO_OID = pythonRegex(String.raw`^0+\Z`);
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const NON_CLEAN = new Set<unknown>(REVIEW_RESULTS.slice(1));
const REMERGE_FLAGS = (
  "--remerge-diff --no-color --no-ext-diff --no-textconv --no-renames --binary " +
  "--full-index --src-prefix=a/ --dst-prefix=b/ --unified=3 --submodule=short --ignore-submodules=none"
).split(" ");

export const hasRangeDiff = (r: Row): boolean =>
  ["scope", "old_base", "old_head"].some((k) => Object.hasOwn(r, k));
export const isSha = (v: unknown): v is string => typeof v === "string" && isCommitSha(v);
export const rKey = (b: unknown, h: unknown): string => `${String(b)}\0${String(h)}`;
export const blocks = (r: Row, n: number, o: Options): boolean =>
  !["clean", "nonblocking"].includes(reviewOutcome(r, n, o));
export const resList = (r: Row): string[] =>
  Array.isArray(r.resolves) ? (r.resolves as string[]) : [];
export const isAnc = (git: Git, a: string, b: string): boolean =>
  git(["merge-base", "--is-ancestor", a, b]).code === 0;
export const diffStatus = (git: Git, a: string, b: string): number =>
  git(["diff", "--quiet", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", a, b, "--"])
    .code;
export const sameTreeSucc = (git: Git, a: string, b: string): boolean =>
  a === b || (isAnc(git, a, b) && diffStatus(git, a, b) === 0);

export function linearDelta(git: Git, a: string, b: string): boolean {
  const res = git(["rev-list", "--first-parent", "--parents", `${a}..${b}`]);
  const lines = res.text.trim() === "" ? [] : res.text.trim().split("\n");
  const cs = lines.map((l) => l.split(" "));
  return (
    res.code === 0 && cs.length > 0 && cs.at(-1)?.at(-1) === a && cs.every((c) => c.length === 2)
  );
}

function deltaCommits(git: Git, repoDir: string, a: string, b: string): Set<string> {
  if (repoDir === "" || a === b || !isSha(a) || !isSha(b)) return new Set();
  const res = git(["rev-list", "--ancestry-path", `${a}..${b}`]);
  if (res.code !== 0) {
    const fetch = ["git", "-C", repoDir, "fetch", "--all"].map(shellQuote).join(" ");
    fail(`restore the Git history for delta ${a}..${b} with ${fetch} and retry`);
  }
  return new Set(res.text.split("\n").filter((s) => s !== ""));
}

export function automaticMerge(git: Git, old: Range, cur: Range): boolean {
  const p = git(["rev-list", "--parents", "-n", "1", cur[1]]).text.trim();
  if (p !== `${cur[1]} ${old[1]} ${cur[0]}`) return false;
  if (!isAnc(git, old[0], old[1]) || !isAnc(git, old[0], cur[0])) return false;
  const d = git(["show", ...REMERGE_FLAGS, "--format=", cur[1], "--"]);
  return d.code === 0 && d.text.trim() === "";
}

export function droppedBaseMerge(
  git: Git,
  base: string,
  oldM: Set<string>,
  newM: Set<string>,
): boolean {
  const miss = [...oldM].filter((m) => !newM.has(m));
  if (miss.length !== 1 || [...newM].some((m) => !oldM.has(m))) return false;
  const merge = miss[0] ?? "";
  const p = git(["rev-list", "--parents", "-n", "1", merge]);
  const pair = p.text.trim().split(" ").slice(1);
  if (p.code !== 0 || pair.length !== 2 || pair[1] !== base) return false;
  if (git(["merge-base", "--is-ancestor", pair[0] ?? "", base]).code !== 1) return false;
  const d = git(["show", ...REMERGE_FLAGS, "--format=", merge, "--"]);
  return d.code === 0 && d.text.trim() === "";
}

function normBlob(buf: Uint8Array, utf8: boolean): string | null {
  try {
    const text = utf8
      ? UTF8_FATAL.decode(buf)
      : Array.from(buf, (c) => String.fromCharCode(c)).join("");
    return text.replaceAll(WS, "");
  } catch {
    return null;
  }
}

function blobsNonSubstantive(a: Uint8Array, b: Uint8Array): boolean {
  if (a.includes(0) || b.includes(0)) return false;
  const [au, bu] = [normBlob(a, true), normBlob(b, true)];
  if (au !== null && bu !== null) return au === bu;
  const [al, bl] = [normBlob(a, false), normBlob(b, false)];
  return al === bl || (au ?? al) === (bu ?? bl);
}

function readBlob(git: Git, oid: string): Uint8Array | null {
  if (ZERO_OID.test(oid)) return new Uint8Array();
  const r = git(["cat-file", "blob", oid]);
  return r.code === 0 ? r.stdoutBytes : null;
}

function isSubstantiveEntry(git: Git, hdr: string): boolean | null {
  const parts = hdr.slice(1).split(" ");
  if (parts.length < 5) return null;
  const [om, nm, ooid, noid] = parts;
  if (ooid === noid) return false;
  if (om === "160000" || om === "120000" || nm === "160000" || nm === "120000") return true;
  const [ob, nb] = [readBlob(git, ooid ?? ""), readBlob(git, noid ?? "")];
  return ob === null || nb === null ? null : !blobsNonSubstantive(ob, nb);
}

function substantivePaths(
  git: Git,
  a: string,
  b: string,
  cand: ReadonlySet<string>,
): Set<string> | null {
  if (cand.size === 0 || a === b) return new Set();
  const res = git([
    "diff",
    "--raw",
    "-z",
    "--no-renames",
    "--no-abbrev",
    "--no-ext-diff",
    "--ignore-submodules=none",
    a,
    b,
    "--",
  ]);
  if (res.code !== 0) return null;
  const out = new Set<string>();
  const raw = res.stdout.endsWith("\0") ? res.stdout.slice(0, -1) : res.stdout;
  const toks = raw === "" ? [] : raw.split("\0");
  for (let i = 0; i + 1 < toks.length; i += 2) {
    const path = toks[i + 1] ?? "";
    if (!cand.has(path)) continue;
    const sub = isSubstantiveEntry(git, toks[i] ?? "");
    if (sub === null) return null;
    if (sub) out.add(path);
  }
  return out;
}

function internalMergeReviewed(
  sha: string,
  base: string,
  head: string,
  verified: readonly Row[],
): boolean {
  return (
    sha === head &&
    verified.some(
      (p) =>
        p.base === base &&
        p.head === sha &&
        !truthy(p.delta_from) &&
        !hasRangeDiff(p) &&
        p.dirty === false &&
        !truthy(p._implementer_run) &&
        !Object.hasOwn(p, "unexecuted") &&
        reviewRowShape(p) &&
        p.result === "clean",
    )
  );
}

function checkPreMergeSubstantive(
  git: Git,
  span: { delta: string; head: string; tBase: string; tHead: string },
  pre: readonly string[],
): string | undefined {
  const ch = git([
    "diff",
    "--name-only",
    "-z",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "--ignore-submodules=none",
    span.tBase,
    span.tHead,
    "--",
  ]);
  if (ch.code !== 0) return `cannot read changed paths for ${span.tBase}..${span.tHead}`;
  let rem = new Set(ch.stdout.split("\0").filter((p) => p !== ""));
  if (rem.size === 0)
    return `delta ${span.delta}..${span.head} lacks substantive evidence for pre-merge finding`;
  for (const s of new Set([span.delta, ...pre, span.tHead])) {
    const sub = substantivePaths(git, s, span.head, rem);
    if (sub === null) return `cannot read substantive changes for ${s}..${span.head}`;
    rem = new Set([...rem].filter((p) => sub.has(p)));
    if (rem.size === 0)
      return `delta ${span.delta}..${span.head} does not substantively cover pre-merge finding`;
  }
  return undefined;
}

function deltaResolutionIssue(
  git: Git,
  repoDir: string,
  row: Row,
  target: Row,
  verified: readonly Row[],
  dCommits: ReadonlySet<string> | null,
): string | undefined {
  const [base, head, delta, tBase, tHead] = [
    row.base,
    row.head,
    row.delta_from,
    target.base,
    target.head,
  ];
  if (
    repoDir === "" ||
    !isSha(base) ||
    !isSha(head) ||
    !isSha(delta) ||
    !isSha(tBase) ||
    !isSha(tHead) ||
    tHead === head
  )
    return undefined;
  const rv = git([
    "rev-list",
    "--ancestry-path",
    "--parents",
    "--topo-order",
    "--reverse",
    `${tHead}..${head}`,
  ]);
  if (rv.code !== 0) return `cannot verify merge history for ${tHead}..${head}`;
  const lines = rv.text.trim() === "" ? [] : rv.text.trim().split("\n");
  const entries = lines.map((l) => l.split(" "));
  const lineage = new Set([tHead, ...entries.map((e) => e[0] ?? "")]);
  const merges = entries
    .filter((e) => e.length > 2)
    .map((e) => ({ sha: e[0] ?? "", external: e.slice(1).some((p) => !lineage.has(p)) }));
  if (merges.length === 0) return undefined;
  if (dCommits === null) return `cannot read delta ${delta}..${head}`;
  const encloses = dCommits.has(tHead);
  const unrev = merges.filter(
    (m) =>
      dCommits.has(m.sha) &&
      (m.external || !encloses) &&
      (m.external || !internalMergeReviewed(m.sha, base, head, verified)),
  );
  if (unrev.length > 0)
    return `delta ${delta}..${head} spans unreviewed merge ${unrev.at(-1)?.sha ?? ""}`;
  const pre = merges.filter((m) => !dCommits.has(m.sha)).map((m) => m.sha);
  return pre.length === 0
    ? undefined
    : checkPreMergeSubstantive(git, { delta, head, tBase, tHead }, pre);
}

export function deltaResolutionIssues(
  git: Git,
  repoDir: string,
  row: Row,
  blocking: readonly Row[],
  verified: readonly Row[],
): readonly (readonly [Row, string])[] {
  let dc: Set<string> | null = null;
  try {
    dc = deltaCommits(git, repoDir, String(row.delta_from), String(row.head));
  } catch {
    dc = null;
  }
  const out: [Row, string][] = [];
  for (const t of blocking) {
    const issue = deltaResolutionIssue(git, repoDir, row, t, verified, dc);
    if (issue !== undefined) out.push([t, issue]);
  }
  return out;
}

export function deltaCoverage(
  git: Git,
  repoDir: string,
  rows: readonly Row[],
  base: string,
  start: string,
  end: string,
): Set<string> {
  const ranges = new Set<string>([rKey(base, start)]);
  const hist: Row[] = [];
  for (const r of [...rows].reverse()) {
    if (r.dirty !== false || !ranges.has(rKey(r.base, r.head))) continue;
    hist.push(r);
    if (truthy(r.delta_from)) ranges.add(rKey(r.base, r.delta_from));
  }
  const addInter = (b: string, s: string, e: string) => {
    const cands = new Set(
      rows
        .filter(
          (r) =>
            r.base === b &&
            r.dirty === false &&
            r.head !== s &&
            r.head !== e &&
            NON_CLEAN.has(r.result),
        )
        .map((r) => String(r.head)),
    );
    if (cands.size === 0) return;
    for (const sha of deltaCommits(git, repoDir, s, e))
      if (cands.has(sha)) ranges.add(rKey(b, sha));
  };
  addInter(base, start, end);
  for (const r of hist)
    if (truthy(r.delta_from)) addInter(String(r.base), String(r.delta_from), String(r.head));
  return ranges;
}

export function filterRowResolves(
  git: Git,
  repoDir: string,
  row: Row,
  num: number,
  seen: ReadonlyMap<string, readonly [Row, number]>,
  earlier: readonly Row[],
  options: Options,
): string[] {
  if (row._implementer_run !== false || !resolutionSourceReady(row, num, options)) return [];
  const kept = resList(row).filter((t) => {
    const f = seen.get(t);
    return f !== undefined && resolutionIssue(row, f[0], f[1], options) === undefined;
  });
  if (!truthy(row.delta_from) || kept.length === 0) return kept;
  const bl = kept.filter((t) => {
    const f = seen.get(t);
    return f !== undefined && blocks(f[0], f[1], options);
  });
  if (bl.length === 0) return kept;
  const bad =
    diffStatus(git, String(row.delta_from), String(row.head)) !== 1
      ? new Set(bl)
      : new Set(
          deltaResolutionIssues(
            git,
            repoDir,
            row,
            bl.map((t) => seen.get(t)?.[0] ?? {}),
            earlier,
          ).map(([t]) => runKey(t.run_id) ?? ""),
        );
  return kept.filter((t) => !bad.has(runKey(t) ?? ""));
}
