// What keeps the verdict a first, unheld bind of a reviewer receipt: Python answers for any doubt
// about the pull request's rows, a held dispatch or a bound receipt.
import { pyJsonLoads, type PyObject } from "../commands/landing/forge/py-json.ts";
import { ledgerLines } from "../commands/ledger/reader.ts";
import { parseJson } from "../commands/selection/io.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { type Accepted, type BoundSelect, isRunId } from "./receipt-lookup.ts";
import { deferNow, type DispatchEnv, flagValue, type readArgs } from "./result.ts";
import { type BudgetOptions, requireUnderCap } from "./verdict-holds.ts";
import { finalRange } from "./verdict-range.ts";
import { checkRetro, underRetroLock } from "./verdict-retro.ts";
import {
  localSubjectOf,
  PULL,
  sameIdentity,
  selectHistoryRow,
  selectAncestors,
  subjectOf,
  type Subject,
} from "./verdict-subject.ts";

export { checkRetro, underRetroLock };
export type WorkerRole = "reviewer" | "implementer";
export type BoundGuard = { workerRun: string };

function boundCandidate(
  accepted: Accepted,
  ref: string,
  isFinal: boolean,
): BoundSelect | undefined {
  if (accepted.selectCount === 0) return undefined;
  if (accepted.selectCount > 1) deferNow("receipt bound");
  const bound = accepted.bound ?? deferNow("receipt bound");
  if (isFinal) deferNow("bound final review");
  if (bound.row.exact_run !== true) deferNow("legacy binding");
  if (typeof bound.row.worker_run !== "string" || !isRunId(bound.row.worker_run))
    deferNow("legacy binding");
  if (bound.row.ref_shadow !== undefined) deferNow("receipt shadow needs Python");
  if (Object.hasOwn(bound.row, "worker") && bound.row.worker !== null)
    deferNow("bound receipt carries worker");
  if (bound.row.ref !== cleanRef(ref) || bound.row.repo !== accepted.row.repo)
    deferNow("receipt already bound");
  return bound;
}

function requireRange(
  role: WorkerRole,
  row: Accepted["row"],
  range: ReturnType<typeof finalRange>,
): void {
  if (role === "implementer" && (range !== undefined || Boolean(row.base) || Boolean(row.head)))
    deferNow("a final-review implementer verdict");
  if (range === undefined) {
    if (Boolean(row.base) || Boolean(row.head)) deferNow("a final range receipt");
  } else if (row.base !== range.base || row.head !== range.head) {
    deferNow("the receipt names another range");
  }
}

function checkedRun(
  prior: BoundSelect | undefined,
  supplied: string | undefined,
  range: ReturnType<typeof finalRange>,
): string {
  const run = supplied ?? (typeof prior?.row.worker_run === "string" ? prior.row.worker_run : "");
  // A final review with no turn is refused after every other check, as Python does.
  if (!isRunId(run) && (range === undefined || supplied !== undefined)) deferNow("worker run");
  if (prior !== undefined && prior.row.worker_run !== run)
    deferNow("worker run conflicts with bound receipt");
  return run;
}

function unverifiedIdentity(row: Accepted["row"]): boolean {
  const id = row.ref_identity;
  return (
    typeof id === "object" &&
    id !== null &&
    !Array.isArray(id) &&
    (id as Record<string, unknown>).kind === "unverified"
  );
}

/** The receipt, ref and run a plain reviewer of a range-less receipt has. */
export function requireWorker(
  args: ReturnType<typeof readArgs>,
  accepted: Accepted,
  env: DispatchEnv,
): {
  role: WorkerRole;
  subject: Subject;
  receipt: PyObject;
  run: string;
  bound?: BoundGuard;
  ancestry?: ReturnType<typeof selectAncestors>;
  ancestryTip?: { value?: string };
} {
  const { row } = accepted;
  const role = row.role;
  if (
    (role !== "reviewer" && role !== "implementer") ||
    (flagValue(args, "--role") ?? role) !== role
  )
    deferNow("only a worker verdict is ported");
  if (row.exact_shorthand === true) deferNow("a shorthand receipt");
  const range = finalRange(args);
  requireRange(role, row, range);
  const ref = flagValue(args, "--ref") ?? "";
  const repo = typeof row.repo === "string" ? row.repo : deferNow("receipt repository");
  if (row.ref !== cleanRef(ref)) deferNow("the receipt names another ref");
  if (unverifiedIdentity(row)) deferNow("unverified receipt");
  const prior = boundCandidate(accepted, ref, range !== undefined);
  const run = checkedRun(prior, flagValue(args, "--worker-run"), range);
  // `--repo-dir` names the checkout Git reads; the paths of the call stay relative to `cwd`.
  const where = args.flags.has("--repo-dir") ? { ...env, cwd: env.repoRoot } : env;
  const ancestryTip: { value?: string } = {};
  const ancestry =
    range === undefined
      ? undefined
      : selectAncestors(
          { cwd: env.repoRoot, env: env.env ?? deferNow("no environment") },
          accepted.assets,
          () => ancestryTip.value,
        );
  const subject =
    PULL.exec(ref) !== null
      ? subjectOf(ref, repo, accepted.assets, where, ancestry?.evidence)
      : localSubjectOf(ref, repo, accepted.assets, where);
  if (prior !== undefined && !sameIdentity(prior.row.ref_identity, subject.identity))
    deferNow("receipt already bound");
  const receipt = pyJsonLoads(accepted.line) as PyObject;
  const bound = prior === undefined ? undefined : { workerRun: prior.row.worker_run as string };
  return {
    role,
    subject,
    receipt,
    run,
    ...(bound === undefined ? {} : { bound }),
    ...(ancestry === undefined ? {} : { ancestry, ancestryTip }),
  };
}

// A gate's record and the skill's own friction signal: no reader of this verdict admits by them.
const signal = (row: Record<string, unknown>): boolean =>
  row.event === "gate" ||
  row.event === "usage" ||
  row.event === "quota-sample" ||
  (row.event === "friction" && row.component === "skill:agent-orchestration");

/** Every string a parsed value holds, at any depth. */
function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(strings);
}

/** Whether the row's ref, or any string of its identity, names the item. Python decodes an
 * encoded label (`%31`), so one is left to it. */
function spelled(row: Record<string, unknown>, names: Subject["names"]): boolean {
  const labels = [...strings(row.ref), ...strings(row.ref_identity)];
  if (labels.some((label) => label.includes("%"))) deferNow("an encoded label needs Python");
  return labels.some(names);
}

/** Whether the row names another repository, ref or identity than the subject's. */
function differs(row: Record<string, unknown>, { repo, ref, identity }: Subject): boolean {
  if (row.repo !== repo || (row.ref !== ref && row.ref !== cleanRef(ref))) return true;
  return !sameIdentity(row.ref_identity, identity);
}

/** Keeps a round of the item, or its `review-cap` row for a caller that reads them. */
function keep(
  row: Record<string, unknown>,
  source: Source,
  subject: Subject,
  rounds: PyObject[],
  caps: PyObject[] | undefined,
  allowSameOther: boolean,
): boolean {
  const cap = row.event === "review-cap";
  if ((cap && caps === undefined) || differs(row, subject)) {
    if (allowSameOther && subject.sameRow?.(row) === true) return false;
    if (allowSameOther && caps === undefined && subject.unverifiedReceipt?.(row) === true)
      return true;
    deferNow("other rows name the pull request");
  }
  if (cap) caps?.push(parsedRow(source));
  if (row.event === "review-round") rounds.push(parsedRow(source));
  return false;
}

/** What the ledger holds under the item. */
export type Scan = {
  /** The item's own review rounds. */
  rounds: PyObject[];
  /** A round of another repository was passed over, which Python prints an advisory about. */
  round: boolean;
  /** So was another row of another repository that names the item. */
  other: boolean;
};

/** A ledger row as parsed, and its line when the caller read the file. */
export type Source = { row: unknown; text?: string };

/** The rows of the ledger file, read as they are needed. */
export function* fileRows(ledger: string, only: { events?: readonly string[] }): Generator<Source> {
  for (const { text } of ledgerLines(ledger, only)) yield { row: parseJson(text), text };
}

function parsedRow({ row, text }: Source): PyObject {
  const written = text ?? JSON.stringify(row);
  // `parseJson` keeps a float apart, which a parsed row cannot be written back from.
  if (text === undefined && written.includes(String.raw`\u0000float`))
    deferNow("a float in a review round needs Python");
  return pyJsonLoads(written) as PyObject;
}

function validBoundRow(
  row: Record<string, unknown>,
  subject: Subject,
  bound: BoundGuard | undefined,
): boolean {
  return (
    bound !== undefined &&
    row.exact_run === true &&
    row.worker_run === bound.workerRun &&
    row.ref_shadow === undefined &&
    (!Object.hasOwn(row, "worker") || row.worker === null) &&
    row.repo === subject.repo &&
    row.ref === cleanRef(subject.ref) &&
    sameIdentity(row.ref_identity, subject.identity)
  );
}

function checkBoundSeen(
  row: Record<string, unknown>,
  run: unknown,
  subject: Subject,
  bound: BoundGuard | undefined,
  seen: number,
): number {
  if (row.event !== "select" || row.run_id !== run) return seen;
  if (!validBoundRow(row, subject, bound) || seen >= 1) deferNow("receipt bound");
  return seen + 1;
}

function ledgerObject(source: Source): Record<string, unknown> {
  const row = source.row as Record<string, unknown> | null;
  if (typeof row !== "object" || row === null || Array.isArray(row))
    return deferNow("ledger line needs Python");
  return row;
}

/** Only select scans without a binding. An uncertain identity alongside rounds can
 * trigger a correction hold even when the ordinary cap would give a different action. */
function selectionHistory(
  row: Record<string, unknown>,
  subject: Subject,
  source: Source,
  rounds: PyObject[],
): boolean | undefined {
  if (!differs(row, subject)) return;
  const history = selectHistoryRow(row, subject);
  if (history === undefined) return;
  if (history === "round") rounds.push(parsedRow(source));
  return history === "uncertain";
}

function hasReviewHistory(rounds: PyObject[], selecting: boolean, caps?: PyObject[]): boolean {
  return rounds.length > 0 || (selecting && (caps?.length ?? 0) > 0);
}

/** Python answers for a bad line, a binding, a cap decision, a capped history, another ref or
 * identity of the number, and another repository's row that could stand for this one. A `run`
 * no row can hold, such as `false`, looks for no binding. */
export function scanItem(
  rows: Iterable<Source>,
  run: unknown,
  subject: Subject,
  caps?: PyObject[],
  allowSameOther = false,
  bound?: BoundGuard,
): Scan {
  const rounds: PyObject[] = [];
  // An identity correction can make another repository's row stand for this pull request.
  let [corrected, skipped, uncertain] = [false, false, false];
  const selecting = run === false && !allowSameOther;
  let boundSeen = 0;
  // The events of the rows passed over that Python prints an advisory about.
  const passed = new Set<unknown>();
  for (const source of rows) {
    const row = ledgerObject(source);
    boundSeen = checkBoundSeen(row, run, subject, bound, boundSeen);
    corrected ||= row.event === "identity-correction";
    if (signal(row)) continue;
    if (!spelled(row, subject.names)) continue;
    const advised = subject.elsewhere(row);
    if (advised !== undefined) {
      skipped = true;
      if (advised) passed.add(row.event);
      continue;
    }
    const history = selecting ? selectionHistory(row, subject, source, rounds) : undefined;
    if (history !== undefined) {
      skipped = true;
      uncertain ||= history;
      continue;
    }
    const plain = keep(row, source, subject, rounds, caps, allowSameOther);
    uncertain ||= plain;
  }
  if (bound !== undefined && boundSeen !== 1) deferNow("receipt bound");
  if (uncertain && hasReviewHistory(rounds, selecting, caps))
    deferNow("other rows name the pull request");
  if (corrected && skipped) deferNow("identity corrections need Python");
  const round = passed.has("review-round");
  return { rounds, round, other: passed.size > (round ? 1 : 0) };
}

/** Runs before the first byte, like `requireFreshPull`: the ancestors read must still hold. */
export function requireSameAncestry(
  ancestry: ReturnType<typeof selectAncestors> | undefined,
): void {
  if (ancestry?.unchanged() === false) deferNow("Git ancestry changed during dispatch");
}

/** `scanItem` for a dispatch that must also be under its cap. Returns `round`. */
export function requireFreshPull(
  ledger: string,
  run: unknown,
  subject: Subject,
  budget?: BudgetOptions,
  only: { events?: readonly string[] } = {},
  bound?: BoundGuard,
): boolean {
  const { rounds, round } = scanItem(fileRows(ledger, only), run, subject, undefined, true, bound);
  // A copy: natively an outcome item shares the two-key shape, and a narrowed subject would be one.
  if (budget !== undefined)
    requireUnderCap(rounds, { repo: subject.repo, ref: subject.ref }, budget);
  return round;
}
