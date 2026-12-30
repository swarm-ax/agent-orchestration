import * as rev from "../review/entry.ts";
import { defer } from "./complex-ref.ts";
import type { RC } from "./node-reviews.ts";
import { automatic, mergeUpdate, preserves } from "./replay-probe.ts";
import { LandingAdviceError } from "./review-evidence.ts";
import { strict } from "./version-observation.ts";
export { automatic, preserves, strict };
type Git = rev.Git;
const { hasFullCoverage } = rev;
type Row = rev.Row;
type Rows = readonly Row[];
type Pair = readonly [number, Row];
type Options = rev.ReviewOptions;
export function hasEvidence(row: Row): boolean {
  return rev.truthy(row.delta_from) || Object.hasOwn(row, "resolves");
}
function listed(row: Row): string[] {
  return Array.isArray(row.resolves) ? (row.resolves as string[]) : [];
}
function ready(row: Row, options: Options) {
  return ["clean", "nonblocking"].includes(rev.reviewOutcome(row, 1, options));
}
export function directMerge(rows: Rows, r: Row, head: string): boolean {
  const last = rows[1];
  return (
    rows.length === 2 &&
    last?.head === head &&
    last.delta_from === r.head &&
    last.result === "clean" &&
    last.base === r.base
  );
}
// Python checks the first-parent chain separately from the ancestry path of each finding.
// Only a direct predecessor can use the simple unreviewed-merge recovery below.
function span(git: Git, row: Row) {
  const from = String(row.delta_from),
    head = String(row.head);
  const range = from + ".." + head;
  const result = git(["rev-list", "--first-parent", "--parents", range]);
  const commits = result.text
    .trim()
    .split("\n")
    .map((line) => line.split(" "));
  if (result.code !== 0 || commits.at(-1)?.at(-1) !== from) return defer("non-descendant delta");
  const merges = commits.filter((c) => c.length !== 2);
  const diff = git([
    "diff",
    "--quiet",
    "--no-ext-diff",
    "--no-textconv",
    "--ignore-submodules=none",
    from,
    head,
    "--",
  ]);
  if (diff.code !== 0 && diff.code !== 1) return defer("unreadable delta");
  if (!merges.length) return diff.code === 0 ? "delta " + range + " is empty" : null;
  const all = git(["rev-list", "--ancestry-path", "--merges", range]);
  if (all.code !== 0 || all.text.trim() !== merges[0]?.[0] || diff.code === 0)
    return defer("complex delta merge");
  return "delta " + range + " spans unreviewed merge " + all.text.trim();
}

export function classifyRows(
  raw: Git,
  rows: Rows,
  options: Options,
  authors: ReadonlySet<string>,
): Row[] {
  const counts = rev.numberedRounds(rows, { ...options });
  const targets = new Map<string, Pair>();
  const git = strict(raw);
  return rows.map((rawRow, i) => {
    const run = rev.runKey(rawRow.run_id);
    const author = run !== undefined && authors.has(run);
    const row: Record<string, unknown> = {
      ...rawRow,
      _cap_round: counts[i] ?? 0,
      _implementer_run: author,
    };
    if (rev.truthy(row.delta_from) && rev.reviewCommit(git, row.delta_from) !== row.delta_from)
      defer("non-commit delta object");
    if (Object.hasOwn(row, "resolves")) {
      const eligible = !author && rev.resolutionSourceReady(row, i + 1, options);
      row.resolves = eligible
        ? listed(row).filter((id) => {
            const target = targets.get(id);
            if (!target || rev.resolutionIssue(row, target[1], target[0], options) !== undefined)
              return false;
            if (!rev.truthy(row.delta_from) || ready(target[1], options)) return true;
            return span(git, row) === null;
          })
        : [];
    }
    if (run !== undefined && rev.resolutionTarget(row)) targets.set(run, [i + 1, row]);
    return row;
  });
}

type Context = { rc: RC; rows: readonly Pair[]; options: Options; lines: string[] };
function scoped(c: Context, head: unknown) {
  return (
    c.rc.pol.lp.required ||
    c.rc.entries?.some(([, r]) => r.get("event") === "implementation" && r.get("head") === head) ===
      true
  );
}
// Only earlier rows establish edges. Concurrent findings still contribute requirements.
function history(c: Context, n: number, row: Row) {
  const heads = new Set([row.delta_from]);
  const resolved = new Set<string>();
  const spans = [row];
  for (const [, prior] of c.rows.filter(([i]) => i < n).reverse()) {
    if (!heads.has(prior.head)) continue;
    if (rev.truthy(prior.delta_from)) {
      heads.add(prior.delta_from);
      spans.push(prior);
    }
    if (listed(prior).length) {
      if (scoped(c, prior.head)) defer("scoped predecessor qualification");
      for (const run of listed(prior)) resolved.add(run);
    }
  }
  for (const s of spans) {
    const path = c.rc.git([
      "rev-list",
      "--ancestry-path",
      String(s.delta_from) + ".." + String(s.head),
    ]);
    if (path.code !== 0) defer("unreadable delta history");
    const commits = new Set(path.text.trim().split("\n"));
    for (const [, other] of c.rows) {
      if (other.head === s.head || !commits.has(String(other.head))) continue;
      if (listed(other).length) defer("nested delta qualification");
      if (["findings", "regression", "design-gap"].includes(String(other.result)))
        heads.add(other.head);
    }
  }
  const required = c.rows.filter(
    ([, r]) => heads.has(r.head) && !ready(r, c.options) && !resolved.has(String(r.run_id)),
  );
  return { required, heads };
}
function advice(c: Context, [n, row]: Pair, targets: readonly Pair[] | null): never {
  const { rc, lines } = c;
  const { repo, ref } = rc.pol.lp;
  const spec = {
    repo: repo ?? "",
    ref,
    repoDir: rc.pre.repoDir,
    base: row.base,
    head: row.head,
    rebase: null,
  };
  const cmd = (resolves: string[], delta: unknown = null, amend?: string) =>
    rev.reviewFixCommand({ ...rc.a, cmd: "review-round" }, { ...spec, resolves, delta }, amend);
  const from = String(row.delta_from),
    head = String(row.head);
  if (!targets)
    throw new LandingAdviceError(
      "restore the review of " + from + " or review the full range and record with " + cmd([]),
      [cmd([])],
      lines,
    );
  const ids = targets.map(([, r]) => String(r.run_id));
  const issue = targets.some(([, r]) => rev.resolutionTarget(r)) ? span(rc.git, row) : null;
  if (issue !== null) {
    if (targets.some(([, r]) => r.head !== from || !rev.resolutionTarget(r)))
      defer("indirect delta recovery");
    // empty_delta_resolution_action names the row's own claim, which a review-only ref keeps unflattened.
    const own = { ...spec, repo: String(row.repo), ref: String(row.ref), delta: null };
    const resolves = issue.endsWith(" is empty") ? ids : [];
    const full = rev.reviewFixCommand({ ...rc.a, cmd: "review-round" }, { ...own, resolves });
    const message =
      issue +
      "; cannot resolve " +
      ids.join(", ") +
      " from this delta; verify the fixes with a full review: " +
      full;
    throw new LandingAdviceError(message, [full], lines);
  }
  const runs = ids.sort();
  const missing = runs.filter((id) => !listed(row).includes(id));
  const command = cmd(runs, from);
  let action =
    "re-review " + from + ".." + head + " for " + runs.join(", ") + " and record with " + command;
  const canAmend = targets.every(
    ([i, r]) =>
      !missing.includes(String(r.run_id)) ||
      (i < n && rev.resolutionTarget(r) && rev.resolutionIssue(row, r, i, c.options) === undefined),
  );
  if (
    canAmend &&
    !rev.truthy(row._implementer_run) &&
    rev.resolutionSourceReady(row, n, c.options)
  ) {
    const run = String(row.run_id);
    action =
      "if review " +
      run +
      " verified " +
      missing.join(", ") +
      ", amend with " +
      cmd(missing, null, run) +
      "; otherwise " +
      action;
  }
  throw new LandingAdviceError(action, [command], lines);
}
function checkSpans(c: Context, head: string) {
  let directIssue = false;
  const rows = c.rows.map(([, r]) => r);
  for (const [, r] of c.rows) {
    if (!rev.truthy(r.delta_from)) continue;
    const issue = span(c.rc.git, r);
    if (issue === null) continue;
    directIssue = true;
    if (!directMerge(rows, rows[0] ?? {}, head)) defer("indirect non-linear or empty delta");
    if (!ready(r, c.options) || ready(rows[0] ?? {}, c.options)) defer("nonblocking merge history");
  }
  return directIssue;
}
function unresolved(pairs: readonly Pair[]) {
  const resolved = new Set(pairs.flatMap(([, r]) => listed(r)));
  return pairs.filter(([, r]) => !resolved.has(String(r.run_id)));
}
function checkContained(c: Context, n: number, r: Row, heads: ReadonlySet<unknown>) {
  const deferRecovery = () => defer("contained recovery target");
  const first = Math.min(n, c.rows.find(([, x]) => heads.has(x.head))?.[0] ?? n);
  for (const [i, x] of c.rows) {
    if (i > n && heads.has(x.head) && listed(x).length && !ready(r, c.options)) deferRecovery();
    if (x.head === r.head || ready(x, c.options)) continue;
    if (!heads.has(x.head)) defer("finding outside delta history");
    if (i > first && scoped(c, r.head)) defer("scoped contained finding");
    if (i > first && !ready(r, c.options)) deferRecovery();
  }
}
// Without an earlier review of the source, _delta_predecessors adds no ranges.
// Containment still considers findings recorded after this destination.
function evidenceWindow(c: Context, n: number, row: Row): Context {
  if (
    ready(row, c.options) ||
    c.rows.some(([i, p]) => i < n && p.base === row.base && p.head === row.delta_from)
  )
    return c;
  return { ...c, rows: c.rows.filter(([i]) => i >= n) };
}
function evaluate(c: Context, matching: readonly Pair[]) {
  const eligible: Pair[] = [];
  let pending: { pair: Pair; required: readonly Pair[] | null } | undefined;
  const inherited = new Set<Row>();
  for (const pair of matching) {
    const [n, r] = pair;
    if (!rev.truthy(r.delta_from)) {
      eligible.push(pair);
      continue;
    }
    if (
      ready(r, c.options) &&
      !hasFullCoverage(
        c.rows.filter(([i]) => i < n).map(([index, row]): [unknown, rev.Row] => [index, row]),
        r.base,
        r.delta_from,
      )
    ) {
      pending = { pair, required: null };
      continue;
    }
    const window = evidenceWindow(c, n, r);
    const { required, heads } = history(window, n, r);
    if (ready(r, c.options) && required.some(([, x]) => !listed(r).includes(String(x.run_id)))) {
      pending = { pair, required };
      continue;
    }
    checkContained(window, n, r, heads);
    if (!ready(r, c.options)) for (const [, x] of required) inherited.add(x);
    eligible.push(pair);
  }
  if (pending) {
    if (!eligible.length) advice(c, pending.pair, pending.required);
    if (
      pending.required &&
      eligible.every(([, x]) => pending.required?.some(([, y]) => x === y) === true) &&
      span(c.rc.git, pending.pair[1]) !== null
    )
      advice(c, pending.pair, pending.required);
    // _needs_pending_delta cannot prefer a missing predecessor over a full review.
    if (pending.required || eligible.every(([, r]) => rev.truthy(r.delta_from)))
      defer("competing delta qualification");
  }
  return { reviews: unresolved(eligible), inheritedFindings: [...inherited] };
}
/** The rows of the landing base. Python keys every delta range by its base, so a plain review of
 * another base counts only if a range of this walk preserves it or contains its open findings. */
function sameBase(
  c: Omit<Context, "rows">,
  rows: Rows,
  matching: readonly Pair[],
  target: { base: string; head: string },
  probe: boolean,
): Pair[] {
  const numbered = rows.map((r, i): Pair => [i + 1, r]);
  const other = numbered.filter(([, r]) => r.base !== target.base);
  if (!other.length) return numbered;
  const same = numbered.filter(([, r]) => r.base === target.base);
  const sources = same.flatMap(([, r]) =>
    rev.truthy(r.delta_from) ? [{ base: target.base, head: String(r.delta_from) }] : [],
  );
  const commits = (base: string, head: string) => {
    const out = c.rc.git(["rev-list", base + ".." + head]);
    if (out.code !== 0) return defer("cross-base delta");
    return out.text.split("\n").filter(Boolean);
  };
  const landed = new Set(commits(target.base, target.head));
  const reaches = ([n, r]: Pair) => {
    const old = { base: String(r.base), head: String(r.head) };
    if (matching.some(([m]) => m === n) || rev.truthy(r.delta_from)) return true;
    if (Object.hasOwn(r, "resolves") || Object.hasOwn(r, "scope")) return true;
    const blocks = !ready(r, c.options);
    const open = blocks ? commits(old.base, old.head) : [];
    if (open.length && open.every((sha) => landed.has(sha))) return true;
    return [target, ...sources].some(
      (s) =>
        // An unsure probe reaches: delegate here, not after the lock.
        preserves(c.rc.git, old, s, probe, true) ||
        // Topology alone: a remerge diff would replay before the lock. Python reads it.
        (blocks && (preserves(c.rc.git, s, old, probe, true) || mergeUpdate(c.rc.git, s, old))) ||
        automatic(c.rc.git, old, s, probe, true),
    );
  };
  // The carried and full-review branches below read the rows by position.
  if (!matching.some(([, r]) => rev.truthy(r.delta_from)) || other.some(reaches))
    defer("cross-base delta");
  return same;
}
// A clean history has no inherited findings or fixes to qualify. Still verify every
// span before evaluating predecessor coverage in ledger order.
function cleanDestination(
  c: Context,
  rows: Rows,
  matching: readonly Pair[],
  target: { base: string; head: string },
) {
  if (matching.some(([, r]) => r.head !== target.head)) return false;
  if (
    rows.some(
      (r) =>
        r.base !== target.base ||
        r.result !== "clean" ||
        !ready(r, c.options) ||
        listed(r).length > 0,
    )
  )
    return false;
  const needsChain =
    c.rc.pol.lp.options["chain_automatic_merges"] !== false &&
    !matching.some(([, r]) => !rev.truthy(r._implementer_run));
  for (const r of rows) {
    if (rev.truthy(r.delta_from) && span(c.rc.git, r) !== null && needsChain) return false;
  }
  return true;
}
export function landing(
  rc: RC,
  rows: Rows,
  matching: readonly Pair[],
  target: { base: string; head: string },
  lines: string[],
  probe: boolean,
): { reviews: Pair[]; inheritedFindings: Row[]; head: string; lines: string[] } {
  if (!matching.length) return defer("stale delta history");
  const { head } = target;
  if (rows.some((r) => rev.runKey(r.run_id) === undefined)) defer("missing delta run");
  const options = rc.pol.lp.options as unknown as Options;
  const context = { rc, options, lines };
  const c = { ...context, rows: sameBase(context, rows, matching, target, probe) };
  if (cleanDestination(c, rows, matching, target)) return { ...evaluate(c, matching), head, lines };
  const directIssue = checkSpans(c, head);
  if (directIssue && c.rows.length !== rows.length) defer("cross-base delta");
  if (matching.some(([, r]) => r.head !== head) && !directIssue) defer("carried delta");
  const hasDelta = matching.some(([, r]) => rev.truthy(r.delta_from));
  if (matching.length > 1 && hasDelta && !directIssue) defer("multiple delta destinations");
  if (!hasDelta && rows.some((r) => r.head !== head)) {
    if (
      matching.some(
        ([, r]) =>
          r.result === "clean" && !rev.truthy(r._implementer_run) && r.role !== "implementer",
      ) &&
      rows.at(-1)?.head === head &&
      !rows.slice(matching[0]?.[0] ?? 0).some((r) => r.head !== head) &&
      !scoped(c, head)
    )
      return { reviews: unresolved(matching), inheritedFindings: [], head, lines };
    defer("full review over delta history");
  }
  const { reviews, inheritedFindings } = evaluate(c, matching);
  return { reviews, inheritedFindings, head, lines };
}
