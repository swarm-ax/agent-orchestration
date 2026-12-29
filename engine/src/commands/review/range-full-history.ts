// Full reviews in _range_diff_prerequisites. Keep row identity for qualifyingReview.
import { classifyVersion, VersionObservation } from "../landing/version-observation.ts";
import { numberedRounds } from "./outcome.ts";
import * as g from "./range-delta-git.ts";
import type { RangeEvidenceContext } from "./range-evidence.ts";
import { checkTextHistory, deferTextHistory } from "./range-text-history.ts";
import { Defer } from "./report-text.ts";
import { checkedResolutionRows, reviewRowShape, runKey } from "./resolutions.ts";

type Row = g.Row;
type Range = g.Range;

function complex(): never {
  throw new Defer("complex historical rebase-from needs Python");
}

function nonExact(): never {
  throw new Defer("non-exact historical rebase-from needs Python");
}

function fullRows(rows: readonly Row[]): boolean {
  const seen = new Set<string>();
  for (const row of rows) {
    const key = runKey(row.run_id);
    if (
      key === undefined ||
      seen.has(key) ||
      row.role !== "reviewer" ||
      !g.truthy(row.base) ||
      g.hasRangeDiff(row) ||
      Object.hasOwn(row, "delta_from") ||
      Object.hasOwn(row, "unexecuted") ||
      g.truthy(row.cap_decision) ||
      (row.dirty === true &&
        (row.result !== "clean" || g.truthy(row.finding_classes) || g.truthy(row.carb_decision))) ||
      !g.REVIEW_RESULTS.some((result) => result === row.result) ||
      !reviewRowShape(row)
    )
      return false;
    seen.add(key);
  }
  return true;
}

// Compare commit trees only after confirming both supplied bases. A normalized base change
// would require a replay, which can create Git objects even if the caller eventually defers.
function sameTree(obs: VersionObservation, old: Range, head: string): boolean {
  const target = { base: old[0], head: old[1] };
  const prior = { base: old[0], head };
  obs.loadObjects(target, prior);
  const source = obs.read(prior, { kind: "historical", identifier: head });
  const current = obs.read(target, { kind: "manual", identifier: old[1] });
  if (
    source.tag !== "facts" ||
    current.tag !== "facts" ||
    source.base !== old[0] ||
    current.base !== old[0]
  )
    return nonExact();
  return classifyVersion(source, current).kind === "identical";
}

// Same-base full reviews can carry through an unchanged tree. A different tree ends the
// backwards walk, but exact reviews still stand independently on either side of that break.
function matchingHeads(ctx: RangeEvidenceContext, rows: readonly Row[], old: Range): Set<Row> {
  const matching = new Set<Row>();
  const obs = new VersionObservation(ctx.git, ctx.repoDir, String(ctx.commandArgs.ref));
  const preserved = new Map<string, boolean>();
  // A clean exact review by a non-author bypasses merge-chain discovery. Otherwise the
  // chain may start at a different review from the last one in ledger order.
  const independent = (row: Row) => !ctx.implementerRuns.has(runKey(row.run_id) ?? "");
  const source = rows.some((row) => row.head === old[1] && independent(row))
    ? undefined
    : rows.findLast((row) => row.result === "clean" && independent(row));
  let carry = true;
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index];
    if (row === undefined) continue;
    if (row.head === old[1]) {
      matching.add(row);
      continue;
    }
    if (!carry) {
      if (row === source && !g.linearDelta(ctx.git, String(row.head), old[1])) return nonExact();
      continue;
    }
    const head = String(row.head);
    let same = preserved.get(head);
    if (same === undefined) {
      // No automatic merge can intervene on a linear suffix. Never replay a moved base.
      if (preserved.size === 0) {
        const shallow = ctx.git(["rev-parse", "--is-shallow-repository"]);
        if (shallow.code !== 0 || shallow.stdout !== "false\n") return nonExact();
      }
      if (g.reviewCommit(ctx.git, head) !== head || !g.linearDelta(ctx.git, head, old[1]))
        return nonExact();
      same = sameTree(obs, old, head);
      preserved.set(head, same);
    }
    if (same) matching.add(row);
    else carry = false;
  }
  return matching;
}

// Keep unsupported histories on the original preflight route, before reading range objects.
// Delay source verdicts until the four commits and the current record have been validated.
export function prepareFullHistory(
  ctx: RangeEvidenceContext,
  rows: readonly Row[],
  old: Range,
  paths: readonly unknown[],
): (options: g.Options) => readonly Row[] {
  if (!fullRows(rows)) return paths.length > 0 ? deferTextHistory() : complex();
  if (rows.some((row) => row.base !== old[0])) {
    if (paths.length > 0) return deferTextHistory();
    if (rows.some((row) => row.result !== "clean")) return complex();
    return nonExact();
  }
  // Non-exact findings can be inherited outside ordered coverage. Leave containment to Python.
  if (
    paths.length === 0 &&
    rows.some(
      (row) =>
        row.head !== old[1] &&
        (row.result !== "clean" ||
          g.truthy(row.finding_classes) ||
          g.truthy(row.carb_decision) ||
          g.truthy(row.resolves)),
    )
  )
    return complex();
  return (options) => fullHistory(ctx, rows, old, paths, options);
}

function coverage(
  ctx: RangeEvidenceContext,
  rows: readonly Row[],
  old: Range,
  paths: readonly unknown[],
): Set<Row> {
  const clean = rows.filter((row) => row.dirty === false);
  if (paths.length > 0) {
    checkTextHistory(ctx.git, clean, old, paths);
    return new Set(clean);
  }
  if (clean.every((row) => row.head === old[1])) return new Set(clean);
  return matchingHeads(ctx, clean, old);
}

function fullHistory(
  ctx: RangeEvidenceContext,
  rows: readonly Row[],
  old: Range,
  paths: readonly unknown[],
  options: g.Options,
): readonly Row[] {
  const matching = coverage(ctx, rows, old, paths);
  if (matching.size === 0) return [];
  if (rows.findLast((row) => row.head === old[1])?.dirty === true)
    g.fail(
      `review the committed range ${old[0]}..${old[1]}; current evidence is from a dirty tree`,
    );

  // Number the complete history before filtering. A later clean verdict alone clears nothing.
  const checked = checkedResolutionRows(
    rows,
    options,
    numberedRounds(rows, { round_counting: options.round_counting }),
    (run) => ctx.implementerRuns.has(runKey(run) ?? ""),
  );
  const resolved = new Set<unknown>();
  for (const [row, n] of checked) {
    const raw = rows[n - 1];
    if (raw !== undefined && matching.has(raw) && Array.isArray(row.resolves))
      for (const run of row.resolves) resolved.add(run);
  }
  const ready: Row[] = [];
  for (const [row, n] of checked) {
    const raw = rows[n - 1];
    if (raw === undefined || !matching.has(raw) || resolved.has(row.run_id)) continue;
    if (g.blocks(row, n, options))
      g.fail(`resolve all findings on ${old[0]}..${old[1]} before using --rebase-from`);
    if (row._implementer_run === false) ready.push(raw);
  }
  return ready;
}
