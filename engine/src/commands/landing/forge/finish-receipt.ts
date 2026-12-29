// F14.4-F14.6, `_finish_landing`'s receipts: a `--write-receipt` run saves the decision after the
// effect guard, and a `--receipt` run's receipt must be the decision, queued only under an
// executable merge queue.
import { Defer } from "../../review/report-text.ts";
import { given } from "../command.ts";
import type { LandArgs } from "../command.ts";
import { PyValueError } from "./errors.ts";
import type { FinishCommands, FinishPlan, FinishPorts, LandingPreflight } from "./finish-ports.ts";
import { expandUser, sortedDumps } from "./markers.ts";
import type { PyObject } from "./py-json.ts";
import { at, pyEq, sameItem } from "./py-value.ts";
import { manualQueue } from "./queue-text.ts";
import { alignSavedReceipt } from "./receipt-checks.ts";

/** `a.name` as text; Python fails on anything else. */
function text(a: LandArgs, name: string): string {
  const value = a[name];
  if (typeof value !== "string") throw new Defer(`a ${name} that is not text`);
  return value;
}

/** The `--write-receipt` branch: the step that follows. A `--forge-state` queue prints its manual
 * route once the receipt is written. */
export function writeReceipt(
  ports: FinishPorts,
  a: LandArgs,
  preflight: LandingPreflight,
  plan: FinishPlan,
): string {
  const { files, context, out } = ports.queue;
  const path = expandUser(text(a, "write_receipt"), context.env);
  const receipt = sortedDumps(plan.decision) + "\n";
  const lines: string[] = [];
  let next: string;
  if (given(a, "forge_state")) {
    next = "pass the receipt to the repository's landing process";
    if (plan.useQueue) {
      if (plan.land === undefined) throw new Defer("a policy without Land");
      const head = at(preflight.current, "head");
      if (typeof head !== "string") throw new Defer("a head that is not text");
      manualQueue(text(a, "ref"), head, plan.land, (line) => lines.push(line));
      next += " for queue admission and status";
    }
  } else {
    const operation = plan.useQueue || a["adapter"] === "github" ? "merge" : "queue or merge";
    next = `pass the receipt to land-check --receipt FILE --operation ${operation}`;
  }
  const validate = () => ports.queue.validateEffect(null);
  if (ports.publish) ports.publish(path, receipt, validate);
  else {
    validate();
    files.atomicText(path, receipt);
  }
  for (const line of lines) out(line);
  return next + plan.suffix;
}

/** `align_saved_receipt`, then the `--receipt` receipt against the decision. */
export function checkSavedReceipt(
  ports: FinishPorts,
  a: LandArgs,
  { item, current }: LandingPreflight,
  saved: PyObject,
  plan: FinishPlan,
  commands: FinishCommands,
): void {
  const aligned = alignSavedReceipt(
    ports.git,
    a,
    { repoDir: plan.repoDir, item, current, saved, freshReceipt: commands.fresh },
    { useQueue: plan.useQueue, mergedCheck: plan.mergedCheck, policyBlob: plan.policyBlob },
  );
  if (pyEq(at(aligned, "decision"), "queued")) {
    if (!plan.useQueue || a["operation"] !== "merge" || a["adapter"] === "github")
      throw new PyValueError("already queued; run " + commands.status);
    plan.decision.set("decision", "queued");
  }
  if (!sameItem(aligned, plan.decision))
    throw new PyValueError(
      "receipt does not match current policy or evidence; rerun " + commands.fresh,
    );
}
