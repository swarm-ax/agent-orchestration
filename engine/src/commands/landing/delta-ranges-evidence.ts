import * as rev from "../review/entry.ts";
import { defer } from "./complex-ref.ts";
import { strict } from "./version-observation.ts";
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
// Python checks the first-parent chain separately from the ancestry path of each finding.
// Only a direct predecessor can use the simple unreviewed-merge recovery below.
export function span(git: Git, row: Row): string | null {
  const from = String(row.delta_from),
    head = String(row.head);
  const range = from + ".." + head;
  const result = git(["rev-list", "--first-parent", "--parents", range]);
  const commits = result.text
    .trim()
    .split("\n")
    .map((line) => line.split(" "));
  if (result.code !== 0 || commits.at(-1)?.at(-1) !== from) return defer("non-descendant delta");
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
  // Empty diffs take precedence over merge history in empty_delta_resolution_action.
  if (diff.code === 0) return "delta " + range + " is empty";
  // checkSpans admits only the direct pair for merge recovery. Neither row can
  // certify an intervening merge. Match _ancestry_merges order, including side branches.
  if (diff.code === 1 && commits.every((c) => c.length === 2)) return null;
  const history =
    diff.code === 1
      ? git(["rev-list", "--ancestry-path", "--parents", "--topo-order", "--reverse", range])
      : undefined;
  const merge = history?.text
    .trim()
    .split("\n")
    .findLast((line) => line.split(" ").length > 2);
  if (history?.code !== 0 || merge === undefined) return defer("unreadable delta");
  return "delta " + range + " spans unreviewed merge " + merge.split(" ")[0];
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
