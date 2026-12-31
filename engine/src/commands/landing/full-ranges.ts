import { pyRepr } from "../../core/policy-text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import * as rev from "../review/entry.ts";
import { defer } from "./complex-ref.ts";
import * as deltas from "./delta-ranges.ts";
import {
  contributingScope,
  type ScopeContext,
  type RC,
  type Catalog,
} from "./node-review-context.ts";
import {
  checkRangeObjects,
  requireLinear,
  explore,
  settle,
  reports,
  snapshot,
  type Replay,
} from "./range-plan.ts";
import { authorRuns } from "./review-authors.ts";
import { LandingAdviceError } from "./review-evidence.ts";
import { reviewDecisions } from "./review-rows-gate.ts";

type Range = { base: string; head: string };
type Row = rev.Row;
type Rows = readonly Row[];
type Git = rev.Git;
const { hasFullCoverage } = rev;
const range = (r: Row): Range => ({ base: String(r.base), head: String(r.head) });
const label = (r: Range) => r.base + ".." + r.head;
const ancestor = (git: Git, a: string, b: string) =>
  git(["merge-base", "--is-ancestor", a, b]).code === 0;
const NON_CLEAN = new Set<unknown>(["findings", "regression", "design-gap"]);
const SPLIT_LINES = pythonRegex(
  String.raw`[^\n\v\f\x1c-\x1e\x85\u2028\u2029]*[\n\v\f\x1c-\x1e\x85\u2028\u2029]|[^\n\v\f\x1c-\x1e\x85\u2028\u2029]+`,
  "g",
);
function byCodePoint(a: string, b: string): number {
  const [x, y] = [Array.from(a), Array.from(b)];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const diff = (x[i]?.codePointAt(0) ?? 0) - (y[i]?.codePointAt(0) ?? 0);
    if (diff !== 0) return diff;
  }
  return x.length - y.length;
}

function front(git: Git, oid: string): string[] | null {
  const out = git(["cat-file", "blob", oid]);
  if (out.code !== 0) return null;
  const text = out.text.startsWith("\uFEFF") ? out.text.slice(1) : out.text;
  const lines = text.match(SPLIT_LINES) ?? [];
  if (lines[0] !== "---\n" && lines[0] !== "---") return [];
  const end = lines.findIndex((line, i) => i > 0 && (line === "---\n" || line === "---"));
  return end < 0 ? lines : lines.slice(0, end + 1);
}
function frontIssue(git: Git, path: string, before: string, after: string) {
  const left = front(git, before),
    right = left === null ? null : front(git, after);
  if (left === null || right === null) {
    return path + " (unreadable front matter)";
  }
  if (left.length === right.length && left.every((line, idx) => line === right[idx]))
    return undefined;
  const beforeLines = new Set(left),
    afterLines = new Set(right);
  const keys = new Set<string>();
  for (const line of [...beforeLines, ...afterLines]) {
    const k = pythonRegex(String.raw`^([\w.-]+):`).exec(line)?.[1];
    if (k !== undefined && beforeLines.has(line) !== afterLines.has(line)) keys.add(k);
  }
  return (
    path + " (front matter" + (keys.size ? ": " + [...keys].sort(byCodePoint).join(", ") : "") + ")"
  );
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
      const issue = frontIssue(git, path, String(before), String(after));
      if (issue !== undefined) metadata.push(issue);
    }
  }
  return [...bad, ...binary.filter((x) => !bad.includes(x)).sort(byCodePoint), ...metadata];
}
function matcher(
  git: Git,
  paths: string[],
  automaticAllowed: boolean,
  probe: boolean,
  replay: Replay,
) {
  return (old: Range, next: Range) => {
    const text =
      paths.length > 0 &&
      old.base === next.base &&
      old.head !== next.head &&
      ancestor(git, old.head, next.head) &&
      !outside(git, paths, old.head, next.head).length;
    if (text) return "text-only delta";
    if (automaticAllowed && deltas.automatic(git, old, next, probe, false, replay))
      return "automatic merge";
    return deltas.preserves(git, old, next, probe, false, replay) ? "equivalent patch" : "";
  };
}
type Span = Pick<Row, "base" | "head">;
function fix(rc: RC, current: Span, rows: Rows, delta: string | null = null): string {
  const { repo, ref } = rc.pol.lp;
  const resolves = [...new Set(rows.map((r) => String(r.run_id)))];
  if (delta !== null) resolves.sort(byCodePoint);
  const sp = { ...current, repo: repo ?? "", ref, repoDir: rc.pre.repoDir, delta };
  const a = { ...rc.a, cmd: "review-round" };
  return rev.reviewFixCommand(a, { ...sp, rebase: null, resolves });
}
function stale(rc: RC, rows: Rows, target: Range, paths: string[], open: Row[]) {
  const { base, head } = target;
  const numbered = rows.map((r, i): [unknown, rev.Row] => [i + 1, r]);
  const heads = rows
    .filter((r) => r.base === base)
    .map((r) => String(r.head))
    .reverse()
    .filter((h) => rev.reviewCommit(rc.git, h) !== undefined && hasFullCoverage(numbered, base, h));
  const prior = heads.find((h) => ancestor(rc.git, h, head)) ?? heads[0];
  if (prior === undefined) return defer("prior reviewed base");
  const pending = open.filter((r) => r.base === base && r.head === prior);
  if (pending.length !== open.length) defer("intermediate findings");
  if (pending.length) {
    requireLinear(rc.git, prior, head);
    const diff = rc.git([
      "diff",
      "--quiet",
      "--no-ext-diff",
      "--no-textconv",
      "--ignore-submodules=none",
      prior,
      head,
      "--",
    ]);
    if (diff.code !== 1) defer("empty stale delta");
  }
  const cmd = fix(rc, target, pending, prior);
  const bad = outside(rc.git, paths, prior, head);
  const outsidePaths = bad.map(pyRepr).join(", ");
  const details = bad.length ? outsidePaths + " outside the text-only allowance; " : "";
  const message =
    details + "re-review the delta " + prior + ".." + head + " and record with " + cmd;
  throw new LandingAdviceError(message, [cmd], ["review evidence: stale " + base + ".." + prior]);
}
function inherited(git: Git, rows: Rows, target: Range, start: number, open: Row[]) {
  const commits = (r: Range) => {
    const out = git(["rev-list", label(r)]);
    if (out.code !== 0) return defer("missing review history");
    return out.text.trim().split("\n").filter(Boolean);
  };
  const result: Row[] = [];
  for (const r of open) {
    const n = Number(r._position);
    if (n < start) continue;
    if (rows.slice(n).some((x) => x.result === "clean" && label(range(x)) !== label(target)))
      defer("intermediate review");
    const source = commits(range(r));
    const all = new Set(commits(target));
    if (source.length && source.every((c) => all.has(c)))
      result.push({ ...r, _landing_target: [target.base, target.head] });
  }
  return result;
}
type Match = ReturnType<import("./review-evidence.ts").LandingReviewEvidencePorts["landingReview"]>;
export function fullRanges(
  raw: RC,
  rows: Rows,
  base: string,
  head: string,
  scope?: ScopeContext,
): Match {
  const rc = { ...raw, git: snapshot(deltas.strict(raw.git)) };
  const read = (replay: Replay, planned: boolean) => {
    if (scope) contributingScope(rc, scope, rows, { base, head }, replay);
    return matchRanges(rc, rows, base, head, planned, replay);
  };
  return settle(
    (replay) => read(replay, true),
    (replay) => read(replay, false),
  );
}
function matchRanges(
  rc: RC,
  rows: Rows,
  base: string,
  head: string,
  probe: boolean,
  replay: Replay,
): Match {
  const target = { base, head };
  type Options = rev.ReviewOptions & { text_only_paths?: string[] };
  const options = rc.pol.lp.options as unknown as Options;
  const paths = options.text_only_paths ?? [];
  const match = matcher(
    rc.git,
    paths,
    rc.pol.lp.options["chain_automatic_merges"] === false,
    probe,
    replay,
  );
  const open = rev.openFindings(
    rows.map((r, i) => ({ ...r, _position: i + 1 })),
    { ...options },
  );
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
    .filter(([n, r]) => {
      const old = range(r);
      if (label(old) === label(target)) return true;
      if (!carried.has(r) && !open.some((x) => x._position === n)) return false;
      const kind = match(old, target);
      if (!kind && !carried.has(r)) return false;
      if (kind === "text-only delta") text.add(label(old));
      else equiv.set(label(old), kind || "equivalent patch");
      return true;
    });
  const outsideReviews = open.filter((x) => !reviews.some(([n]) => n === x._position));
  // _after_final_review keeps the last identified verdict and subsequent reviews.
  const final = reviews.findLastIndex(
    ([, r]) =>
      r.cap_decision === "land" &&
      !Object.hasOwn(r, "unexecuted") &&
      r.base === base &&
      r.head === head &&
      !rev.truthy(r._implementer_run) &&
      rev.identifiedReviewRun(r),
  );
  if (final > 0) reviews.splice(0, final);
  if (rows.some((r) => r.ref !== rc.pol.lp.legacyItem?.ref && deltas.hasEvidence(r))) {
    if (
      !reviews.length &&
      rows.every((r) => r.base === base && r.result === "clean") &&
      !open.length
    )
      return stale(rc, rows, target, paths, open);
    const lines = reports(text, equiv, label(target), rc.a.full === true);
    return deltas.landing(rc, rows, reviews, target, lines, probe);
  }
  const first = reviews[0];
  if (!first) return stale(rc, rows, target, paths, open);
  const hasFindings = rows.some((r) => NON_CLEAN.has(r.result));
  if (hasFindings && outsideReviews.some((x) => x.result === "clean"))
    defer("clean contained finding");
  const pending = hasFindings ? outsideReviews : [];
  const exactClean = (r: Row) => r.base === base && r.head === head && r.result === "clean";
  const receipt =
    rc.entries === undefined ||
    rc.entries.some(
      ([, r]) =>
        r.get("event") === "implementation" && r.get("base") === base && r.get("head") === head,
    );
  const unqualified = (r: Row) =>
    exactClean(r) &&
    (rc.pol.lp.required || rc.a.risk === "high" || receipt || r.role !== "reviewer");
  if (pending.some((x) => rows.slice(Number(x._position)).some(unqualified)))
    defer("review qualification");
  const last = reviews.findLast(
    ([, r]) => exactClean(r) && r.role !== "implementer" && !rev.truthy(r._implementer_run),
  );
  const start = last?.[0] ?? first[0];
  const inheritedFindings = inherited(rc.git, rows, target, start, pending);
  return {
    reviews,
    head,
    inheritedFindings,
    lines: reports(text, equiv, label(target), rc.a.full === true),
  };
}
export function rebased(rc: RC, [base, head]: readonly [string, string], rows: Rows): string {
  const cmd = fix(rc, { base, head }, rows);
  return `review the full range ${base}..${head} and record with ${cmd}`;
}

function classify(rc: RC & { catalog: Catalog }, rows: Rows) {
  const p = rc.pol.lp,
    cap = rev.truthy(rc.a.cap_source),
    options = p.options as unknown as rev.ReviewOptions;
  const authors = authorRuns(p, () => rc.entries ?? []);
  const runs = authors(p.ref, true, cap);
  if (p.legacyItem) for (const id of authors(p.legacyItem.ref, true, cap)) runs.add(id);
  for (const id of rev.disqualifiedRuns(rows, () => rc.catalog)) runs.add(id);
  return deltas.classifyRows(rc.git, rows, options, runs);
}
function checkRecovery(rc: RC, match: Match, target: Range, replay: Replay) {
  const { reviews, inheritedFindings: inheritedRows } = match;
  const options = rc.pol.lp.options as unknown as rev.ReviewOptions;
  const { blocked } = reviewDecisions(reviews, options);
  for (const row of blocked) {
    if (row.base === target.base) continue;
    const old = range(row);
    if (
      deltas.preserves(rc.git, old, target, true, false, replay) ||
      deltas.preserves(rc.git, target, old, true, false, replay)
    )
      continue;
    if (
      rc.pol.lp.options["chain_automatic_merges"] === false &&
      deltas.automatic(rc.git, old, target, true, false, replay)
    )
      continue;
    defer("indirect review recovery");
  }
  if (blocked.length > 0) return;
  for (const row of inheritedRows) {
    if (row.base === target.base || row.head === target.head || !rev.resolutionTarget(row))
      continue;
    requireLinear(rc.git, String(row.head), target.head, "inherited merge recovery");
  }
}

// A stale rebase without a matching review still needs Python. Decide before reviews.lock.
export function checkRanges(context: () => RC & { catalog: Catalog }, rows: Row[], a: Row): void {
  const exact = rows.every((r) => r.base === a.base && r.head === a.head);
  if (exact && !rows.some(deltas.hasEvidence)) {
    for (const r of rows) if (r.cap_decision === "land") rev.identifiedReviewRun(r);
    return;
  }
  const rawRc = context();
  // landingRows rejects legacy deltas and nonempty or malformed resolutions before classification.
  const legacy = rawRc.pol.lp.legacyItem;
  if (exact && legacy && rows.every((r) => r.ref === legacy.ref || !deltas.hasEvidence(r))) return;
  const rc = { ...rawRc, git: snapshot(deltas.strict(rawRc.git)) };
  if (
    rows.some(
      (r) => rev.truthy(r.cap_decision) && !(r.cap_decision === "land" && r.result === "clean"),
    )
  )
    defer("cap decision");
  if (rows.some((r) => r.ref !== rc.pol.lp.ref || r.base === r.head || !rev.reviewRowShape(r)))
    defer("invalid cross-range");
  const { names, trustedNames } = rc.pol.lp;
  if (names.size !== trustedNames.size || [...names].some((n) => !trustedNames.has(n)))
    defer("untrusted repo cross-range");
  const base = rev.reviewCommit(rc.git, a.base),
    head = rev.reviewCommit(rc.git, a.head ?? "HEAD");
  if (base === undefined || head === undefined) return defer("unresolvable range");
  checkRangeObjects({ ...rc }, rows, base, head);
  try {
    const checked = classify(rc, rows);
    const rewritten = checked.some((row) => row._rewritten === true);
    explore((replay) => {
      // A history with a rewritten fix often defers later, so it defers here rather than replay.
      const ask: Replay = rewritten ? () => defer("replay of a rewritten delta") : replay;
      const found = matchRanges({ ...rc }, checked, base, head, true, ask);
      checkRecovery({ ...rc }, found, { base, head }, ask);
    });
  } catch (e) {
    if (!(e instanceof LandingAdviceError)) throw e;
  }
}

export function recoveryCommands(rc: RC, q: { rows: Rows; fix: boolean }): { text: string }[] {
  const isOk = (r: Row) => rev.truthy(r.base) && typeof r.run_id === "string" && r.run_id !== "";
  const groups = new Map<string, Row[]>();
  for (const r of q.rows.filter(isOk)) {
    const target = r._landing_target;
    if (
      !q.fix &&
      Array.isArray(target) &&
      (target[0] !== r.base || target[1] === r.head || r.dirty !== false)
    )
      return [{ text: fix(rc, { base: String(target[0]), head: String(target[1]) }, []) }];
    const key = label(range(r));
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  return [...groups.values()].flatMap((group) => {
    const r = group[0];
    if (!r) return [];
    const to = r._landing_target;
    const head: unknown = !q.fix && Array.isArray(to) ? to[1] : null;
    return [{ text: fix(rc, { base: r.base, head }, group, String(r.head)) }];
  });
}
