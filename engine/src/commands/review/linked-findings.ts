// #1716 for B7: a finding belongs to the code, not to the ref it was recorded under. The PR's and its
// linked issues' reviews are judged together in ledger order under the PR's rule (`openFindings`)
// on the landing range: a blocking finding clears only through an eligible --resolves of its run,
// recorded under the PR or the issue, and a later clean round alone clears nothing. An issue's
// finding leaves the verdict only when the caller proves it is another PR's; a head missing from the
// branch is no proof, as a rebase drops heads too. Python keeps every blocking linked-issue row
// (`_issue_collect_blockers`, the retired identity layer); this replaces it, and is not wired yet.
import type { ReviewOptions } from "./outcome.ts";
import type { Row } from "./projection.ts";
import { isCommitSha } from "./refs.ts";
import { Defer } from "./report-text.ts";
import { openFindings, runKey } from "./resolutions.ts";
import type { Independence } from "./resolutions.ts";

/** A review row at its ledger position `at`, under the ref the caller read it for. */
export interface Recorded {
  readonly at: number;
  readonly ref: string;
  readonly row: Row;
}

/** An open finding: the ref it was recorded under, its run, and the range it was found on. */
export interface Finding {
  readonly ref: string;
  readonly run: unknown;
  readonly base: unknown;
  readonly head: unknown;
}

export interface LinkedInput {
  /** The PR's reviews and its linked issues' reviews. */
  readonly pr: readonly Recorded[];
  readonly issues: readonly Recorded[];
  /** The range the PR lands. */
  readonly landing: { readonly base?: unknown; readonly head?: unknown };
  readonly options: ReviewOptions;
  readonly independence?: Independence;
}

export interface LinkedVerdict {
  /** The findings that hold landing. */
  readonly holds: readonly Finding[];
  /** The issue findings `foreign` proved are another PR's. */
  readonly ignored: readonly Finding[];
}

/** The PR's and the issues' reviews in ledger order. */
export const linkedRows = (pr: readonly Recorded[], issues: readonly Recorded[]): Recorded[] =>
  [...pr, ...issues].sort((left, right) => left.at - right.at);

/** Each row's `Recorded`, carried through `openFindings`' copies under a key no ledger row has. */
const SOURCE = Symbol("recorded");
type Sourced = Row & { readonly [SOURCE]: Recorded };

/** The open findings on the landing range; `foreign(finding)` proves an issue's is another PR's. */
export function linkedFindings(
  input: LinkedInput,
  foreign?: (finding: Recorded) => boolean,
): LinkedVerdict {
  const own = new Set(input.pr);
  const rows = linkedRows(input.pr, input.issues).map((source) => ({
    ...source.row,
    [SOURCE]: source,
  }));
  const open = openFindings(rows, input.options, input.independence, input.landing) as Sourced[];
  const [holds, ignored]: [Finding[], Finding[]] = [[], []];
  for (const { [SOURCE]: source } of open) {
    const { ref, row } = source;
    const theirs = !own.has(source) && foreign?.(source) === true;
    (theirs ? ignored : holds).push({ ref, run: row.run_id, base: row.base, head: row.head });
  }
  return { holds, ignored };
}

const commit = (value: unknown) => typeof value === "string" && isCommitSha(value);

/**
 * The hold's lines and action, or undefined when nothing holds. `fix(runs)` is the PR's
 * `_review_fix_command` with `--resolves` for each run. Without it, or when a finding's ref or run is
 * not a plain key or its range not two commits, it defers: the hold names only ledger values.
 */
export function holdAction(
  verdict: LinkedVerdict,
  fix?: (runs: readonly string[]) => string,
): { readonly lines: readonly string[]; readonly action: string } | undefined {
  if (verdict.holds.length === 0) return undefined;
  if (fix === undefined) throw new Defer("the hold needs the resolving command");
  const lines = verdict.holds.map(({ ref, run, base, head }) => {
    const [plainRef, plainRun] = [runKey(ref), runKey(run)];
    if (plainRef === undefined || plainRun === undefined || !commit(base) || !commit(head))
      throw new Defer("the hold names a ref, run or range outside plain ledger values");
    return `review findings: ${plainRun} on ${plainRef} at ${String(base)}..${String(head)}`;
  });
  const runs = [...new Set(verdict.holds.map(({ run }) => String(run)))];
  return { lines, action: `hold landing; resolve the findings with ${fix(runs)}` };
}
