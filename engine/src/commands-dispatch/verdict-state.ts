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

/** Python answers for a bad line, a binding, a cap decision, a capped history and another repo,
 * ref or identity of the number. */
export function requireFreshPull(
  ledger: string,
  run: unknown,
  subject: Subject,
  budget?: BudgetOptions,
  only: { events?: readonly string[] } = {},
): undefined {
  const rounds: PyObject[] = [];
  const names = pythonRegex(String.raw`(?<![0-9])0*${subject.number}(?![0-9])`);
  const [ref, identity] = [cleanRef(subject.ref), JSON.stringify(subject.identity)];
  for (const { text } of ledgerLines(ledger, only)) {
    const row = parseJson(text) as Record<string, unknown> | null;
    if (typeof row !== "object" || row === null || Array.isArray(row))
      return deferNow("ledger line needs Python");
    if (row.event === "select" && row.run_id === run) deferNow("receipt bound");
    // A recorded hold or pass of a gate: no reader of this verdict admits by it.
    if (row.event === "gate") continue;
    const [label, held] = [row.ref, row.ref_identity];
    const item = (held as { item_id?: unknown } | null | undefined)?.item_id;
    if (!(typeof label === "string" && names.test(label)) && item !== subject.number) continue;
    const other = row.repo !== subject.repo || cleanRef(String(label)) !== ref;
    if (row.event === "review-cap" || other || JSON.stringify(held) !== identity)
      deferNow("other rows name the pull request");
    if (row.event === "review-round") rounds.push(pyJsonLoads(text) as PyObject);
  }
  // A copy: natively an outcome item shares the two-key shape, and a narrowed subject would be one.
  if (budget !== undefined)
    requireUnderCap(rounds, { repo: subject.repo, ref: subject.ref }, budget);
}
