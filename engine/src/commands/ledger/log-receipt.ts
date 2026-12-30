// The `log` flags that describe the selection: `--rubric` and `--service-tier` on an attempt,
// and the `--run-id` a row stores; what Python prices from the catalog defers.
import { text, type Flags } from "../../commands-ledger/argv.ts";
import { rubricOf } from "../../commands-routing/record-rows.ts";
import { pyRepr } from "../../core/entry.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";
import { runKey } from "../shared/run-id.ts";

export { handbackCheck } from "./log-handback.ts";
export { tierOf } from "./log-tier.ts";
export { safeAttemptTarget } from "./log-handback-select.ts";

export type Receipt = {
  rubric: object | undefined;
  tier: string;
  multiplier: 1 | null;
  /** A `--run-id` this row does not store: Python refuses the call. */
  badRun: string | undefined;
};

/** `_log_attempt_rungs` refuses a `--run-id` no row stores, before anything is written. */
export function refuseRun(run: string): CommandResult {
  const shape = "1\u2013200 characters matching [A-Za-z0-9._:/-]+";
  const invalid = `error: invalid --run-id ${pyRepr(run)}; expected a turn ID of ${shape} after up to four percent decodes (%XX)`;
  const action = "action: use a valid --run-id on an implementer select or a handback";
  return handled(1, [...(runKey(run) === undefined ? [invalid] : []), action]);
}

export function receiptOf(flags: Flags, event: string): Receipt {
  const role = text(flags, "--role") || "implementer";
  // Only an implementer select stores `--run-id`; a handback outcome never gets here.
  const run = text(flags, "--run-id");
  const outcome = text(flags, "--outcome");
  const handback = outcome === "incomplete" || outcome === "blocked-design";
  const stored =
    (event === "select" || handback) && role === "implementer" && runKey(run) !== undefined;
  const badRun = flags.has("--run-id") && !stored ? run : undefined;

  const rubric = text(flags, "--rubric");
  // `fast` is priced from the catalog and the pool's probe; only these two need neither.
  const tier = text(flags, "--service-tier");
  if (tier !== "" && tier !== "default" && tier !== "ultrafast" && tier !== "fast")
    deferNow("service tier needs Python");
  return {
    rubric: rubric === "" ? undefined : Object.fromEntries(rubricOf(rubric)),
    tier: tier === "" ? "default" : tier,
    multiplier: tier === "ultrafast" ? null : 1,
    badRun,
  };
}
