// #1716 for B7: a finding belongs to the code, not to the ref it was recorded under. The PR's and its
// linked issues' reviews are judged together in ledger order under the PR's rule (`openFindings`)
// on the landing range: a blocking finding clears only through an eligible --resolves of its run, an
// issue's recorded under the PR or the issue, the PR's under the PR alone as Python's PR check rules
// (#1729 r2), and a later clean round alone clears nothing. Each round counts only its own ref's
// rounds, so an issue's rounds never move a PR finding to the cap. An issue holds exactly the rows
// Python's linked-issue check calls blocking (`_is_blocking_row`, which `_issue_collect_blockers`
// keeps across ranges), the PR rule judging only the PR's rows, until a --resolves clears one or the
// caller proves it is another PR's: the one difference from Python is that eligible resolution. A
// head missing from the branch is no proof, as a rebase drops heads too. A recorded --resolves
// counts as it stands: a round records one over linked rounds only through `linkedResolutions`,
// whose range check is a required port. This replaces the retired identity layer's collection and
// is not wired yet.
import { refRounds } from "./outcome.ts";
import type { ReviewOptions } from "./outcome.ts";
import type { Row } from "./projection.ts";
import { isCommitSha } from "./refs.ts";
import { Defer } from "./report-text.ts";
import { checkResolutions, openFindings, runKey } from "./resolutions.ts";
import type { Independence, Retry } from "./resolutions.ts";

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

/** A run recorded under two refs defers: a --resolves of it names no one finding. */
function distinctRuns(rows: readonly Pick<Recorded, "ref" | "row">[]): void {
  const owners = new Map<string, string>();
  for (const { ref, row } of rows) {
    const key = runKey(row.run_id);
    if (key === undefined) continue;
    if ((owners.get(key) ?? ref) !== ref) throw new Defer("a run is recorded under two refs");
    owners.set(key, ref);
  }
}

/** `_BLOCKING_RESULTS`, lowered. */
const BLOCKING = ["findings", "blocking", "blocked", "fail", "failed", "redesign"];
/** `_is_blocking_row`. `str.lower` and `toLowerCase` agree on what lowers to ASCII: of the letters
 *  that are not ASCII, only the Kelvin sign, to k. */
function pythonBlocking(row: Row): boolean {
  const { result, findings } = row;
  if (row.blocking === true || (Array.isArray(findings) && findings.length > 0)) return true;
  return typeof result === "string" && BLOCKING.includes(result.toLowerCase());
}

/** Each row's index in `linked`, carried through `openFindings`' copies under a key no ledger row has. */
const SOURCE = Symbol("recorded");
type Sourced = Row & { readonly [SOURCE]: number };

/** The open findings on the landing range; `foreign(finding)` proves an issue's is another PR's. */
export function linkedFindings(
  input: LinkedInput,
  foreign?: (finding: Recorded) => boolean,
): LinkedVerdict {
  const own = new Set(input.pr);
  const linked = linkedRows(input.pr, input.issues);
  distinctRuns(linked.map(({ ref, row }) => ({ ref, row })));
  const rows = linked.map((source, index) => ({ ...source.row, [SOURCE]: index }));
  const issueRule = (index: number) => {
    const source = linked[index];
    return source === undefined || own.has(source) ? undefined : pythonBlocking(source.row);
  };
  const open = openFindings(rows, input.options, input.independence, {
    landing: input.landing,
    refs: linked.map(({ ref }) => ref),
    blocking: issueRule,
  }) as Sourced[];
  const [holds, ignored]: [Finding[], Finding[]] = [[], []];
  for (const { [SOURCE]: index } of open) {
    const source = linked[index];
    if (source === undefined) continue;
    const { ref, row } = source;
    const theirs = !own.has(source) && foreign?.(source) === true;
    (theirs ? ignored : holds).push({ ref, run: row.run_id, base: row.base, head: row.head });
  }
  return { holds, ignored };
}

/**
 * `_validate_resolutions` for the round `turn`'s --resolves over the PR's and its linked issues'
 * rounds before it, in ledger order: a PR's finding takes one only from a PR round, each round
 * counts only its own ref's rounds, and a run recorded under two refs defers. `ranges` takes the
 * accepted (round, target) pairs and must run Python's empty-delta and range checks
 * (`empty_delta_resolution_action`, `_validate_resolution_ranges`); without them a review of another
 * range would clear a finding. Its refusal, else undefined.
 */
export function linkedResolutions(
  turn: Pick<Recorded, "ref" | "row">,
  runs: readonly string[],
  linked: Pick<LinkedInput, "pr" | "issues">,
  options: ReviewOptions,
  retry: Retry,
  ranges: (pairs: readonly (readonly [number, Row])[]) => string | undefined,
): string | undefined {
  if (runs.length === 0) return undefined;
  const [own, earlier] = [new Set(linked.pr), linkedRows(linked.pr, linked.issues)];
  const rounds: Pick<Recorded, "ref" | "row">[] = earlier.map(({ ref, row }) => ({ ref, row }));
  rounds.push({ ref: turn.ref, row: turn.row });
  distinctRuns(rounds);
  const rows = rounds.map(({ row }) => row);
  const counts = refRounds(
    rows,
    rounds.map(({ ref }) => ref),
    { round_counting: options.round_counting },
  );
  const check = checkResolutions(
    turn.row,
    rows.length,
    options,
    runs,
    earlier.map((round) => (own.has(round) && round.ref !== turn.ref ? {} : round.row)),
    retry,
    counts,
  );
  return check.kind === "invalid" ? check.message : ranges(check.resolutions);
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
