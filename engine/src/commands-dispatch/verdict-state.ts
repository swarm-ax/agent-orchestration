// What keeps the verdict a first, unheld bind of a reviewer receipt: Python answers for any pull
// request with a review row, a held dispatch or a bound receipt.
import { existsSync, readFileSync, realpathSync } from "node:fs";

import { pyJsonLoads, type PyJson, type PyObject } from "../commands/landing/forge/py-json.ts";
import { gateLabel, gateRepoLabel, validEntry } from "../commands/ledger/gate-rows.ts";
import { ledgerLines } from "../commands/ledger/reader.ts";
import { runKey } from "../commands/review/resolutions.ts";
import { pythonRegex } from "../parity/regex.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import type { Accepted } from "./receipt-lookup.ts";
import { deferNow, type DispatchEnv, flagValue, type readArgs } from "./result.ts";
import { plain, subjectOf, type Subject } from "./verdict-subject.ts";

/** A `dispatch-check` hold this pass would resolve, or an index Python would report, is Python's. */
export function requireNoHold(ledger: string, subject: Subject): void {
  const index = `${realpathSync.native(ledger)}.gates.json`;
  if (!existsSync(index)) return;
  const held: unknown = pyJsonLoads(readFileSync(index, "utf8"));
  if (
    !(held instanceof Map) ||
    [...held].some(([key, entry]) => !validEntry(String(key), entry as PyJson))
  )
    return deferNow("gate index needs Python");
  const key = `dispatch-check:${gateRepoLabel(subject.repo)}/${gateLabel(subject.ref)}`;
  if (held.has(key)) deferNow("a held dispatch-check awaits resolution");
}

export function requireUnbound(ledger: string, run: unknown): void {
  for (const { text } of ledgerLines(ledger, { events: ["select"] })) {
    const row = pyJsonLoads(text) as PyObject;
    if (row.get("event") === "select" && row.get("run_id") === run) deferNow("receipt bound");
  }
}

/** The receipt, ref and run a plain reviewer of an unbound, range-less receipt has. */
export function requireReviewer(
  args: ReturnType<typeof readArgs>,
  accepted: Accepted,
  env: DispatchEnv,
): { subject: Subject; receipt: PyObject; run: string } {
  const { row } = accepted;
  if (accepted.bound) deferNow("the receipt is already bound");
  if (row.role !== "reviewer" || (flagValue(args, "--role") ?? row.role) !== row.role)
    deferNow("only a reviewer verdict is ported");
  if (Boolean(row.base) || Boolean(row.head) || row.exact_shorthand === true)
    deferNow("a final range or a shorthand receipt");
  const ref = flagValue(args, "--ref") ?? "";
  const repo = typeof row.repo === "string" ? row.repo : deferNow("receipt repository");
  const subject = subjectOf(ref, repo, accepted.assets, env);
  if (row.ref !== cleanRef(ref)) deferNow("the receipt names another ref");
  const receipt = pyJsonLoads(accepted.line) as PyObject;
  if (JSON.stringify(plain(receipt.get("ref_identity"))) !== JSON.stringify(subject.identity))
    deferNow("the receipt identity differs");
  const run = flagValue(args, "--worker-run") ?? "";
  if (runKey(run) !== run) deferNow("worker run");
  return { subject, receipt, run };
}

/** Defers when a review round or cap row names the pull request's number in any form. */
export function requireFirstRound(number: string, ledger: string): void {
  const names = pythonRegex(String.raw`(?<![0-9])0*${number}(?![0-9])`);
  for (const { text } of ledgerLines(ledger, { events: ["review-round", "review-cap"] })) {
    const row = pyJsonLoads(text) as PyObject;
    const event = row.get("event");
    if (event !== "review-round" && event !== "review-cap") continue;
    const label = row.get("ref");
    const identity: unknown = row.get("ref_identity");
    const item: unknown = identity instanceof Map ? identity.get("item_id") : undefined;
    if ((typeof label === "string" && names.test(label)) || item === number)
      deferNow("the pull request has review rounds");
  }
}
