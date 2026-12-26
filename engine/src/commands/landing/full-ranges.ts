import { pyRepr } from "../../core/policy-text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { hasFullCoverage } from "../review/coverage.ts";
import * as rev from "../review/entry.ts";
import { defer } from "./complex-ref.ts";
import type { RC } from "./node-reviews.ts";
import { LandingAdviceError } from "./review-evidence.ts";

type Range = { base: string; head: string };
type Row = rev.Row;
type Git = rev.Git;
const range = (r: Row): Range => ({ base: String(r.base), head: String(r.head) });
const label = (r: Range) => r.base + ".." + r.head;
const ancestor = (git: Git, a: string, b: string) =>
  git(["merge-base", "--is-ancestor", a, b]).code === 0;

function preserves(git: Git, old: Range, next: Range) {
  const a = rev.uniqueMergeBase(git, old.base, old.head);
  const b = rev.uniqueMergeBase(git, next.base, next.head);
  if (a === undefined || b === undefined) return false;
  const tree = git(["rev-parse", next.head + "^{tree}"]).text.trim();
  if (!rev.isCommitSha(tree)) return false;
  if (a === b) return git(["rev-parse", old.head + "^{tree}"]).text.trim() === tree;
  if (!ancestor(git, a, b)) return false;
  const args = ["merge-tree", "--write-tree"];
  let replay = git([...args, "--merge-base=" + a, b, old.head]);
  if (replay.code === 129 && rev.uniqueMergeBase(git, b, old.head) === a)
    replay = git([...args, b, old.head]);
  return replay.code === 0 && replay.text.trim() === tree;
}
function automatic(git: Git, old: Range, next: Range) {
  const parents = git(["rev-list", "--parents", "-n", "1", next.head]).text.trim();
  if (
    parents !== [next.head, old.head, next.base].join(" ") ||
    !ancestor(git, old.base, old.head) ||
    !ancestor(git, old.base, next.base)
  )
    return false;
  const flags =
    "--remerge-diff --no-color --no-ext-diff --no-textconv --no-renames --binary --full-index --src-prefix=a/ --dst-prefix=b/ --unified=3 --submodule=short --ignore-submodules=none";
  const diff = git(["show", ...flags.split(" "), "--format=", next.head, "--"]);
  return diff.code === 0 && !diff.text.trim();
}
function front(git: Git, oid: string) {
  const out = git(["cat-file", "blob", oid]);
  if (out.code !== 0) return defer("unreadable front matter");
  const text = out.text.startsWith("\uFEFF") ? out.text.slice(1) : out.text;
  if (text !== "---" && !text.startsWith("---\n")) return "";
  const lines = text.split("\n");
  const end = lines.indexOf("---", 1);
  return end < 0 ? text : lines.slice(0, end + 1).join("\n") + (end + 1 < lines.length ? "\n" : "");
}
function outside(git: Git, paths: readonly string[], from: string, to: string) {
  if (!paths.length) return [];
  const tail = ["-z", "--no-renames", "--no-ext-diff", from, to, "--"];
  const raw = git(["diff", "--raw", "--no-abbrev", "--ignore-submodules=none", ...tail]);
  if (raw.code !== 0) return ["unreadable range " + from + ".." + to];
  const stats = git(["diff", "--numstat", "--no-textconv", ...tail]);
  if (stats.code !== 0) return ["unreadable text statistics for " + from + ".." + to];
  const binary = stats.stdout
    .split("\0")
    .filter((x) => x.startsWith("-\t-\t"))
    .map((x) => x.slice(4));
  const parts = raw.stdout.split("\0"),
    bad: string[] = [],
    metadata: string[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [a, b, before, after] = (parts[i] ?? "").slice(1).split(" ");
    const path = parts[i + 1] ?? "";
    const allowed = paths.some((x) => (x.endsWith("/") ? path.startsWith(x) : path === x));
    if (!allowed || (a !== "000000" && a !== "100644") || b !== "100644") bad.push(path);
    else if (a !== "000000" && !binary.includes(path)) {
      const left = front(git, String(before)),
        right = front(git, String(after));
      if (left === right) continue;
      const lines = (s: string) => s.split("\n");
      const keys = new Set<string>();
      for (const line of [...lines(left), ...lines(right)]) {
        const k = pythonRegex(String.raw`^([\w.-]+):`).exec(line)?.[1];
        if (k !== undefined && lines(left).includes(line) !== lines(right).includes(line))
          keys.add(k);
      }
      metadata.push(
        path + " (front matter" + (keys.size ? ": " + [...keys].sort().join(", ") : "") + ")",
      );
    }
  }
  return [...bad, ...binary.filter((x) => !bad.includes(x)).sort(), ...metadata];
}
function matcher(git: Git, paths: string[]) {
  const cache = new Map<string, string>();
  return (old: Range, next: Range) => {
    const key = label(old) + " " + label(next);
    const known = cache.get(key);
    if (known !== undefined) return known;
    const text =
      paths.length > 0 &&
      old.base === next.base &&
      ancestor(git, old.head, next.head) &&
      !outside(git, paths, old.head, next.head).length;
    const kind = text
      ? "text-only delta"
      : automatic(git, old, next)
        ? "automatic merge"
        : preserves(git, old, next)
          ? "equivalent patch"
          : "";
    cache.set(key, kind);
    return kind;
  };
}
function fix(rc: RC, current: Range, rows: readonly Row[], delta: string | null = null): string {
  const { repo, ref } = rc.pol.lp;
  const resolves = rows.map((r) => String(r.run_id));
  if (delta !== null) resolves.sort();
  const sp = { ...current, repo: repo ?? "", ref, repoDir: rc.pre.repoDir, delta };
  const a = { ...rc.a, cmd: "review-round" };
  return rev.reviewFixCommand(a, { ...sp, rebase: null, resolves });
}
function stale(rc: RC, rows: readonly Row[], target: Range, paths: string[], open: Row[]) {
  const { base, head } = target;
  const numbered = rows.map((r, i) => [i + 1, r] as const);
  const heads = rows
    .map((r) => String(r.head))
    .reverse()
    .filter((h) => rev.reviewCommit(rc.git, h) !== undefined && hasFullCoverage(numbered, base, h));
  const prior = heads.find((h) => ancestor(rc.git, h, head)) ?? heads[0];
  if (prior === undefined) return defer("prior reviewed base");
  const pending = open.filter((r) => r.base === base && r.head === prior);
  const cmd = fix(rc, target, pending, prior);
  const bad = outside(rc.git, paths, prior, head);
  const details = bad.length
    ? bad.map(pyRepr).join(", ") + " outside the text-only allowance; "
    : "";
  const message =
    details + "re-review the delta " + prior + ".." + head + " and record with " + cmd;
  throw new LandingAdviceError(message, [cmd], ["review evidence: stale " + base + ".." + prior]);
}
function inherited(git: Git, rows: readonly Row[], target: Range, start: number, open: Row[]) {
  const commits = (r: Range) => {
    const out = git(["rev-list", label(r)]);
    if (out.code !== 0) return defer("missing review history");
    return out.text.trim().split("\n").filter(Boolean);
  };
  const result: Row[] = [];
  for (const r of open) {
    if (!rows.slice(start).some((x) => x.run_id === r.run_id)) continue;
    const source = commits(range(r));
    const all = new Set(commits(target));
    if (source.length && source.every((c) => all.has(c)))
      result.push({ ...r, _landing_target: [target.base, target.head] });
  }
  return result;
}
type Match = ReturnType<import("./review-evidence.ts").LandingReviewEvidencePorts["landingReview"]>;
export function fullRanges(rc: RC, rows: readonly Row[], base: string, head: string): Match {
  const target = { base, head };
  const options = rc.pol.lp.options as unknown as rev.ReviewOptions & {
    text_only_paths?: string[];
  };
  const paths = options.text_only_paths ?? [];
  const match = matcher(rc.git, paths);
  const open = rev.openFindings(rows, options);
  const carried = new Set<Row>();
  let cursor = target;
  for (const row of [...rows].reverse()) {
    const old = range(row);
    if (label(old) !== label(cursor) && !match(old, cursor)) break;
    carried.add(row);
    cursor = old;
  }
  const text = new Set<string>(),
    equiv = new Map<string, string>();
  const reviews = rows
    .map((r, i) => [i + 1, r] as const)
    .filter(([, r]) => {
      const old = range(r);
      if (label(old) === label(target)) return true;
      if (!carried.has(r) && !open.some((x) => x.run_id === r.run_id)) return false;
      const kind = match(old, target);
      if (!kind && !carried.has(r)) return false;
      if (kind === "text-only delta") text.add(label(old));
      else equiv.set(label(old), kind || "equivalent patch");
      return true;
    });
  const first = reviews[0];
  if (!first) return stale(rc, rows, target, paths, open);
  const pending = open.filter((x) => !reviews.some(([, r]) => r.run_id === x.run_id));
  const exactClean = (r: Row) => r.base === base && r.head === head && r.result === "clean";
  const last = reviews.findLast(([, r]) => exactClean(r) && !rev.truthy(r._implementer_run));
  const start = last?.[0] ?? first[0];
  const inheritedFindings = inherited(rc.git, rows, target, start, pending);
  const lines = [
    ...[...text]
      .sort()
      .map((k) => "review evidence: text-only delta " + k + " -> " + label(target)),
    ...[...equiv.keys()].sort().map((k) => "review evidence: " + String(equiv.get(k)) + " " + k),
  ];
  return { reviews, head, inheritedFindings, lines };
}

export function rebased(
  rc: RC,
  [base, head]: readonly [string, string],
  rows: readonly Row[],
): string {
  const cmd = fix(rc, { base, head }, rows);
  return `review the full range ${base}..${head} and record with ${cmd}`;
}

// A stale rebase without a matching review still needs Python. Decide before reviews.lock.
export function checkRanges(context: () => RC, rows: Row[], a: Row): void {
  if (!rows.length || rows.every((r) => r.base === a.base && r.head === a.head)) return;
  const rc = context();
  if (rows.some((r) => r.ref !== rc.pol.lp.ref || r.base === r.head)) return;
  const base = rev.reviewCommit(rc.git, a.base),
    head = rev.reviewCommit(rc.git, a.head ?? "HEAD");
  if (base === undefined || head === undefined) return defer("unresolvable range");
  try {
    fullRanges(rc, rows, base, head);
  } catch (e) {
    if (!(e instanceof LandingAdviceError)) throw e;
  }
}

export function recoveryCommands(
  rc: RC,
  q: { rows: readonly Row[]; fix: boolean },
): { text: string }[] {
  const isOk = (r: Row) => rev.truthy(r.base) && typeof r.run_id === "string" && r.run_id !== "";
  const rs = q.rows.filter(isOk);
  const groups = new Map<string, Row[]>();
  for (const r of rs) {
    const key = String(r.base) + ".." + String(r.head);
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  return [...groups.values()].flatMap((group) => commandFor(rc, group, q.fix));
}
function commandFor(rc: RC, rs: Row[], fixing: boolean) {
  if (rs[0] === undefined) return [];
  const ids = [...new Set(rs.map((r) => String(r.run_id)))].sort();
  const [a, p, r0] = [{ ...rc.a, cmd: "review-round" }, rc.pol.lp, rs[0]];
  const to: unknown = Array.isArray(r0._landing_target) ? r0._landing_target[1] : null;
  const [base, head, delta] = [r0.base, fixing ? null : to, r0.head];
  const sp = { repoDir: rc.pre.repoDir, repo: p.repo ?? "", ref: p.ref, base, head, delta };
  return [{ text: rev.reviewFixCommand(a, { ...sp, rebase: null, resolves: ids }) }];
}
