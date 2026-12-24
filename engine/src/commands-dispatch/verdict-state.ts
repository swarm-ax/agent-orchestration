// What keeps the verdict a first, unheld bind of a reviewer receipt: Python answers for any doubt
// about the pull request's rows, a held dispatch or a bound receipt.
import { pyJsonLoads, type PyObject } from "../commands/landing/forge/py-json.ts";
import { ledgerLines } from "../commands/ledger/reader.ts";
import { parseJson } from "../commands/selection/io.ts";
import { pythonRegex } from "../parity/regex.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { type Accepted, isRunId } from "./receipt-lookup.ts";
import { deferNow, type DispatchEnv, flagValue, type readArgs } from "./result.ts";
import { type BudgetOptions, requireUnderCap } from "./verdict-holds.ts";
import { subjectOf, type Subject } from "./verdict-subject.ts";

/** The receipt, ref and run a plain reviewer of a range-less receipt has. */
export function requireReviewer(
  args: ReturnType<typeof readArgs>,
  accepted: Accepted,
  env: DispatchEnv,
): { subject: Subject; receipt: PyObject; run: string } {
  const { row } = accepted;
  if (row.role !== "reviewer" || (flagValue(args, "--role") ?? row.role) !== row.role)
    deferNow("only a reviewer verdict is ported");
  if (Boolean(row.base) || Boolean(row.head) || row.exact_shorthand === true)
    deferNow("a final range or a shorthand receipt");
  const ref = flagValue(args, "--ref") ?? "";
  const repo = typeof row.repo === "string" ? row.repo : deferNow("receipt repository");
  const subject = subjectOf(ref, repo, accepted.assets, env);
  if (row.ref !== cleanRef(ref)) deferNow("the receipt names another ref");
  const receipt = pyJsonLoads(accepted.line) as PyObject;
  const run = flagValue(args, "--worker-run") ?? "";
  if (!isRunId(run)) deferNow("worker run");
  return { subject, receipt, run };
}

// A gate's record and the skill's own friction signal: no reader of this verdict admits by them.
const signal = (row: Record<string, unknown>): boolean =>
  row.event === "gate" ||
  (row.event === "friction" && row.component === "skill:agent-orchestration");

/** Every string a parsed value holds, at any depth. */
function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(strings);
}

/** Whether the row's ref, or any string of its identity, names the number. Python decodes an
 * encoded label (`%31`), so one is left to it. */
function spelled(row: Record<string, unknown>, names: RegExp): boolean {
  const labels = [...strings(row.ref), ...strings(row.ref_identity)];
  if (labels.some((label) => label.includes("%"))) deferNow("an encoded label needs Python");
  return labels.some((label) => names.test(label));
}

/** Whether the row names another repository, ref or identity than the subject's. */
function differs(row: Record<string, unknown>, { repo, ref, identity }: Subject): boolean {
  if (row.repo !== repo || cleanRef(String(row.ref)) !== cleanRef(ref)) return true;
  return JSON.stringify(row.ref_identity) !== JSON.stringify(identity);
}

/** Python answers for a bad line, a binding, a cap decision, a capped history, another ref or
 * identity of the number, and another repository's row that could stand for this one. Returns
 * whether it passed over a round of another repository, which Python prints an advisory about. */
export function requireFreshPull(
  ledger: string,
  run: unknown,
  subject: Subject,
  budget?: BudgetOptions,
  only: { events?: readonly string[] } = {},
): boolean {
  const rounds: PyObject[] = [];
  // An identity correction can make another repository's row stand for this pull request.
  let [corrected, skipped, round] = [false, false, false];
  const names = pythonRegex(String.raw`(?<![0-9])0*${subject.number}(?![0-9])`);
  for (const { text } of ledgerLines(ledger, only)) {
    const row = parseJson(text) as Record<string, unknown> | null;
    if (typeof row !== "object" || row === null || Array.isArray(row))
      return deferNow("ledger line needs Python");
    if (row.event === "select" && row.run_id === run) deferNow("receipt bound");
    corrected ||= row.event === "identity-correction";
    if (signal(row)) continue;
    if (!spelled(row, names)) continue;
    const advised = subject.elsewhere(row);
    if (advised !== undefined) {
      skipped = true;
      round ||= advised && row.event === "review-round";
      continue;
    }
    if (row.event === "review-cap" || differs(row, subject))
      deferNow("other rows name the pull request");
    if (row.event === "review-round") rounds.push(pyJsonLoads(text) as PyObject);
  }
  if (corrected && skipped) deferNow("identity corrections need Python");
  // A copy: natively an outcome item shares the two-key shape, and a narrowed subject would be one.
  if (budget !== undefined)
    requireUnderCap(rounds, { repo: subject.repo, ref: subject.ref }, budget);
  return round;
}
