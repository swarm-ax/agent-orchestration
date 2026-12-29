import * as rev from "../review/entry.ts";
import { deltaResolutionIssues, diffStatus } from "../review/range-delta-git.ts";
import { defer } from "./complex-ref.ts";
import { strict } from "./version-observation.ts";
export { strict };
type Git = rev.Git;
type Row = rev.Row;
type Rows = readonly Row[];
type Pair = readonly [number, Row];
type Options = rev.ReviewOptions;
export function hasEvidence(row: Row): boolean {
  return rev.truthy(row.delta_from) || Object.hasOwn(row, "resolves");
}
export function listed(row: Row): string[] {
  return Array.isArray(row.resolves) ? (row.resolves as string[]) : [];
}
export function ready(row: Row, options: Options): boolean {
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
/** Python ignores a review by the author: a delta of their own merge leaves the merge to verify. */
export function ownMerge(git: Git, rows: Rows, head: string): boolean {
  const [first = {}, own = {}] = rows;
  if (!directMerge(rows, first, head) || !rev.truthy(own._implementer_run)) return false;
  const line = git(["rev-list", "--first-parent", "--parents", String(first.head) + ".." + head]);
  return (line.text.trimEnd().split("\n").at(-1) ?? "").split(" ").length > 2;
}
export function hasMerge(git: Git, rows: Rows, head: string): boolean {
  return rows.some((r) => {
    if (r.head === head || directMerge(rows, r, head)) return false;
    const m = git(["rev-list", "--merges", "-1", String(r.head) + ".." + head]);
    if (m.code !== 0) defer("merge chain");
    return !!m.text.trim();
  });
}
/** `_delta_diff_status`: whether the delta is empty. Git compares two known commits or defers. */
export function emptyDelta(git: Git, from: string, head: string): boolean {
  const status = diffStatus(git, from, head);
  if (status !== 0 && status !== 1) defer("unreadable delta");
  return status === 0;
}
/** Whether `head` is off the first-parent line of `from`: a rebase, an amend or a side branch. */
function rewritten(git: Git, from: string, head: string): boolean {
  const line = git(["rev-list", "--first-parent", "--parents", from + ".." + head]);
  return line.code !== 0 || !line.text.trimEnd().endsWith(" " + from);
}
/** The Git of the range matcher before the lock. A history with a rewritten fix often defers later,
 * so it defers here rather than replay first. So does a history with base merges (`merges`). */
export function matcherGit(git: Git, rows: Rows, merges = false): Git {
  if (!merges && !rows.some((row) => row._rewritten === true)) return git;
  return (args, input) =>
    args[0] === "merge-tree" || args.includes("--remerge-diff")
      ? defer(merges ? "merge chain" : "replay of a rewritten delta")
      : git(args, input);
}
/** `_filter_delta_resolutions`: a delta resolves a blocking finding only when Git shows the fix. */
function deltaResolves(git: Git, row: Row, targets: readonly Row[], checked: Rows, o: Options) {
  const blocking = targets.filter((target) => !ready(target, o));
  if (blocking.length > 0 && emptyDelta(git, String(row.delta_from), String(row.head)))
    return targets.filter((target) => !blocking.includes(target));
  const issues = deltaResolutionIssues(git, ".", row, blocking, checked);
  return targets.filter((target) => !issues.some(([rejected]) => rejected === target));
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
  const checked: Row[] = [];
  for (const [i, rawRow] of rows.entries()) {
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
      const found = (eligible ? listed(row) : []).flatMap((id) => {
        const [n, target] = targets.get(id) ?? [0, undefined];
        return target && rev.resolutionIssue(row, target, n, options) === undefined ? [target] : [];
      });
      if (rev.truthy(row.delta_from) && found.some((target) => !ready(target, options)))
        row._rewritten = rewritten(git, String(row.delta_from), String(row.head));
      const fixed = rev.truthy(row.delta_from)
        ? deltaResolves(git, row, found, checked, options)
        : found;
      row.resolves = fixed.map((target) => String(target.run_id));
    }
    checked.push(row);
    if (run !== undefined && rev.resolutionTarget(row)) targets.set(run, [i + 1, row]);
  }
  return checked;
}
