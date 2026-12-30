// What keeps the verdict a first, unheld bind of a reviewer receipt: Python answers for any doubt
// about the pull request's rows, a held dispatch or a bound receipt.
import { pyJsonLoads, type PyObject } from "../commands/landing/forge/py-json.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { rowToPyObject } from "./dispatch-ledger.ts";
import { type Accepted, type BoundSelect, isRunId } from "./receipt-lookup.ts";
import { deferNow, type DispatchEnv, flagValue, type readArgs, withoutPython } from "./result.ts";
import { statedSubject } from "./verdict-claim.ts";
import { type BudgetOptions, requireUnderCap } from "./verdict-holds.ts";
import { finalRange } from "./verdict-range.ts";
import {
  boundCandidate,
  type DispatchRole,
  dispatchRole,
  requireFirstShorthandBind,
  requireRange,
  shorthandIdentity,
} from "./verdict-role.ts";
import {
  aliasRepo,
  localSubjectOf,
  CONTROLS,
  hasParentLink,
  type History,
  noteElsewhere,
  noteOwn,
  plainSelectIgnore,
  requireSettled,
  PULL,
  PULL_URL,
  sameIdentity,
  selectHistoryRow,
  selectAncestors,
  dispatchSubjectOf,
  dispatchReviewRow,
  withOldRows,
  type Subject,
} from "./verdict-subject.ts";

export { observedIdentity } from "./observed-identity.ts";
export { contextMismatch } from "./expected-context.ts";
export { buildDispatchInvalidates, checkRetroEntries } from "./verdict-retro.ts";
export { selectAncestors };
export { requireSettledOldRows } from "./verdict-subject.ts";
export type BoundGuard = { workerRun: string; legacy: boolean; worker: string | undefined };

function checkedRun(
  prior: BoundSelect | undefined,
  supplied: string | undefined,
  allowMissing: boolean,
  observed: boolean,
): string {
  const run = supplied ?? (typeof prior?.row.worker_run === "string" ? prior.row.worker_run : "");
  // These paths report a missing turn after checking the receipt and settings.
  if (!isRunId(run) && !(allowMissing && supplied === undefined)) deferNow("worker run");
  if (!observed && prior !== undefined && prior.row.worker_run !== run)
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

export function workerSubject(
  ref: string,
  repo: string,
  assets: Accepted["assets"],
  where: DispatchEnv,
  ancestry: ReturnType<typeof selectAncestors>,
): Subject {
  return PULL.exec(ref) !== null || PULL_URL.exec(ref) !== null
    ? dispatchSubjectOf(ref, repo, assets, where, ancestry.evidence)
    : localSubjectOf(ref, repo, assets, where);
}

function boundGuard(prior: BoundSelect | undefined): BoundGuard | undefined {
  if (prior === undefined) return undefined;
  const worker = typeof prior.row.worker === "string" ? prior.row.worker : undefined;
  return {
    workerRun: prior.row.worker_run as string,
    legacy: prior.row.exact_run !== true,
    worker,
  };
}

/** The receipt, ref and run of a supported dispatch. */
export function requireAttempt(
  args: ReturnType<typeof readArgs>,
  accepted: Accepted,
  env: DispatchEnv,
): {
  role: DispatchRole;
  subject: Pick<Subject, "repo" | "ref" | "identity">;
  workerScope: Subject | undefined;
  receipt: PyObject;
  run: string;
  bound?: BoundGuard;
  ancestry: ReturnType<typeof selectAncestors>;
  ancestryTip: { value?: string };
} {
  const { row, assets, journal } = accepted;
  const role = dispatchRole(row);
  const orchestrator = role === "orchestrator";
  const shorthand = row.exact_shorthand === true;
  const range = finalRange(args);
  requireRange(role, row, range);
  requireFirstShorthandBind(accepted, role, range !== undefined);
  const ref = flagValue(args, "--ref") ?? "";
  const repo = typeof row.repo === "string" ? row.repo : deferNow("receipt repository");
  if (row.ref !== cleanRef(ref)) deferNow("the receipt names another ref");
  const where = args.flags.has("--repo-dir") ? { ...env, cwd: env.repoRoot } : env;
  // A range or `--repo-name` changes how Python reads a claim, which is not modelled.
  const unclaimable = range !== undefined || args.flags.has("--repo-name");
  const suffixed = statedSubject(ref, repo, accepted, where, unclaimable);
  if (!shorthand && unverifiedIdentity(row) && suffixed === undefined)
    deferNow("unverified receipt");
  const observed = args.flags.has("--observed");
  const prior = boundCandidate(accepted, ref, range !== undefined, observed);
  const run = checkedRun(
    prior,
    flagValue(args, "--worker-run"),
    range !== undefined || orchestrator,
    observed,
  );
  // `--repo-dir` names the checkout Git reads; the paths of the call stay relative to `cwd`.
  const ancestryTip: { value?: string } = {};
  const root = { cwd: env.repoRoot, env: env.env ?? deferNow("no environment") };
  const ancestry = selectAncestors(root, assets, () => ancestryTip.value, journal);
  const found = shorthand
    ? undefined
    : (suffixed ?? workerSubject(ref, repo, assets, where, ancestry));
  // A final review and `--repo-name` read those rows for more than this verdict models.
  const workerScope = withOldRows(found, assets, row.run_id, [unclaimable, args.flags]);
  const identity = workerScope === undefined ? shorthandIdentity(ref) : workerScope.identity;
  if (orchestrator && run.includes("%")) deferNow("an encoded worker turn");
  if (prior !== undefined && !sameIdentity(prior.row.ref_identity, identity))
    deferNow("receipt already bound");
  const receipt =
    accepted.line !== undefined
      ? (pyJsonLoads(accepted.line) as PyObject)
      : rowToPyObject(accepted.row);
  const bound = boundGuard(prior);
  return {
    role,
    subject: { repo, ref, identity },
    workerScope,
    receipt,
    run,
    ...(bound === undefined ? {} : { bound }),
    ancestry,
    ancestryTip,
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

/** Whether the row names the subject's repository, resolving configured `repo_aliases`. */
function sameRepo(raw: unknown, { repo, aliases }: Pick<Subject, "repo" | "aliases">): boolean {
  return (aliases === undefined ? raw : aliasRepo(raw, aliases)) === repo;
}

/** Whether the row names another repository, ref or identity than the subject's. */
function differs(row: Record<string, unknown>, subject: Subject): boolean {
  const { ref, identity } = subject;
  if (!sameRepo(row.repo, subject) || (row.ref !== ref && row.ref !== cleanRef(ref))) return true;
  return !sameIdentity(row.ref_identity, identity);
}

type CapMatcher = (row: Record<string, unknown>) => boolean;

// Legacy local rows have no identity snapshot. Only accept the exact local label and
// events whose admission is determined here; corrections and shadow metadata need Python.
function legacyLocal(row: Record<string, unknown>, subject: Subject): boolean {
  return (
    subject.identity.kind === "local" &&
    sameRepo(row.repo, subject) &&
    row.ref === subject.ref &&
    row.ref_identity === undefined &&
    row.ref_shadow === undefined &&
    ["base", "head", "old_base", "old_head", "delta_from", "candidate_parent"].every(
      (field) => row[field] === undefined,
    ) &&
    ["select", "dispatch-check", "friction", "review-round"].includes(String(row.event)) &&
    !hasParentLink(row) &&
    !CONTROLS.some((field) => Boolean(row[field])) &&
    (row.linked_issues === undefined ||
      (Array.isArray(row.linked_issues) && row.linked_issues.length === 0))
  );
}

/** Keeps a round of the item, or its `review-cap` row for a caller that reads them. */
function keep(
  row: Record<string, unknown>,
  source: Source,
  subject: Subject,
  rounds: PyObject[],
  caps: PyObject[] | undefined,
  allowSameOther: boolean,
  acceptsCap: CapMatcher | undefined,
): boolean {
  const cap = row.event === "review-cap";
  if (cap && caps !== undefined && acceptsCap !== undefined) {
    if (!acceptsCap(row)) deferNow("other rows name the pull request");
  } else if ((cap && caps === undefined) || differs(row, subject)) {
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

/** A ledger row as parsed, and its line when the caller read the file live. */
export type Source = { row: unknown; text?: string | undefined };

function parsedRow({ row, text }: Source): PyObject {
  if (text !== undefined) return pyJsonLoads(text) as PyObject;
  // `parseJson` keeps a float apart, which a parsed row cannot be written back from.
  if (JSON.stringify(row).includes(String.raw`\u0000float`))
    deferNow("a float in a review round needs Python");
  return rowToPyObject(row);
}

function validBoundRow(
  row: Record<string, unknown>,
  subject: Subject,
  bound: BoundGuard | undefined,
): boolean {
  const rowWorker = row.worker === null ? undefined : row.worker;
  return (
    bound !== undefined &&
    (row.exact_run !== true) === bound.legacy &&
    row.worker_run === bound.workerRun &&
    row.ref_shadow === undefined &&
    rowWorker === bound.worker &&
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
): History {
  if (!differs(row, subject)) return;
  const history = selectHistoryRow(row, subject);
  if (history === "round") rounds.push(parsedRow(source));
  return history ?? (plainSelectIgnore(row, subject, source.text) ? "uncertain" : undefined);
}

function itemHistory(
  row: Record<string, unknown>,
  subject: Subject,
  source: Source,
  rounds: PyObject[],
  caps: PyObject[] | undefined,
  selecting: boolean,
  allowSameOther: boolean,
): History {
  if (selecting) return selectionHistory(row, subject, source, rounds);
  if (!allowSameOther) return;
  if (subject.oldRow?.(row) === true) return "skip";
  if (legacyLocal(row, subject)) {
    if (row.event === "review-round") rounds.push(parsedRow(source));
    return "skip";
  }
  if (row.event !== "review-cap" && row.event !== "review-round") return;
  if (!differs(row, subject)) return;
  const scope = dispatchReviewRow(row, subject);
  if (scope === "distinct") return "skip";
  const review = row.event === "review-round" ? rounds : caps;
  if (scope !== "same" || review === undefined) return;
  review.push(parsedRow(source));
  return "skip";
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
  acceptsCap?: CapMatcher,
  numbered?: (row: Record<string, unknown>) => History,
): Scan {
  const rounds: PyObject[] = [];
  // An identity correction can make another repository's row stand for this pull request.
  let [corrected, skipped] = [false, false];
  const doubts = new Set<unknown>();
  const selecting = run === false && !allowSameOther;
  let boundSeen = 0;
  // The events of the rows passed over that Python prints an advisory about.
  const passed = new Set<unknown>();
  for (const source of rows) {
    const row = ledgerObject(source);
    boundSeen = checkBoundSeen(row, run, subject, bound, boundSeen);
    if (row.event === "identity-correction") {
      // The correction flow is retired without Python, so its rows are passed over.
      if (withoutPython()) continue;
      corrected = true;
    }
    if (signal(row)) continue;
    if (!spelled(row, subject.names)) continue;
    noteOwn(row, sameRepo(row.repo, subject), doubts);
    const proven = selecting ? numbered?.(row) : undefined;
    if (proven !== undefined) {
      skipped = true;
      doubts.add(proven);
      continue;
    }
    const advised = subject.elsewhere(row, selecting);
    if (advised !== undefined) {
      skipped = true;
      noteElsewhere(advised, row.event, { selecting, passed, doubts });
      continue;
    }
    const history = itemHistory(row, subject, source, rounds, caps, selecting, allowSameOther);
    if (history !== undefined) {
      skipped = true;
      doubts.add(history);
      continue;
    }
    if (keep(row, source, subject, rounds, caps, allowSameOther, acceptsCap))
      doubts.add("uncertain");
  }
  if (bound !== undefined && boundSeen !== 1) deferNow("receipt bound");
  requireSettled(doubts, hasReviewHistory(rounds, selecting, caps), passed);
  if (corrected && skipped) deferNow("identity corrections need Python");
  const round = passed.has("review-round");
  return { rounds, round, other: passed.size > (round ? 1 : 0) };
}

/** `scanItem` over preloaded entries for a dispatch that must also be under its cap. */
export function requireFreshPull(
  entries: Iterable<Source>,
  run: unknown,
  subject: Subject,
  budget?: BudgetOptions,
  bound?: BoundGuard,
): { rounds: PyObject[]; round: boolean } {
  const { rounds, round } = scanItem(entries, run, subject, undefined, true, bound);
  // A copy: natively an outcome item shares the two-key shape, and a narrowed subject would be one.
  if (budget !== undefined)
    requireUnderCap(rounds, { repo: subject.repo, ref: subject.ref }, budget);
  return { rounds, round };
}
