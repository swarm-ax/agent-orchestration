// `orch_landing_base.recheck_ledger_before_execution` (B5f) before land-check's own port (B7a):
// only land-check's flow sets the ledger revision it revalidates, before `_finish_landing`, so the
// finish and one-call plans defer on one before any effect and the recheck never meets it later.
import { Defer } from "../../review/report-text.ts";
import type { LandArgs } from "../command.ts";
import type { LandingStop } from "../stop.ts";

/** `vars(a).get(key) is None`. */
const none = (a: LandArgs, key: string): boolean => a[key] === undefined || a[key] === null;

/** Defers when land-check's flow set the revision and the callback the recheck revalidates with. */
export function deferRevalidation(a: LandArgs): void {
  if (!none(a, "_landing_evidence_revision") && !none(a, "_revalidate_ledger_decision"))
    throw new Defer("the ledger recheck's revalidation runs in land-check's port (B7a)");
}

/** `recheck_ledger_before_execution(core, a, ledger_path)`: without a revision, no hold. */
export function recheckLedger(a: LandArgs): LandingStop | null {
  deferRevalidation(a);
  return null;
}
