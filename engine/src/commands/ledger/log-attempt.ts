// One `log` select or complete: what it takes from the ledger, its rungs and its row.
import { deferNow, handled, type CommandResult } from "../shared/result.ts";
import { sealParts, SKIP_NOTE, unlocatedNow, type LedgerMutationEnv } from "./common.ts";
import { failureSignal } from "./log-item.ts";
import { handbackCheck, receiptOf, refuseRun, safeAttemptTarget, tierOf } from "./log-receipt.ts";
import type { LogCheckout } from "./log-repo.ts";
import { failureOf, identityOf, rowOf } from "./log-row.ts";
import { rungsOf } from "./log-rungs.ts";
import { carried, fullNotes, placeOf, warningsOf } from "./log-select.ts";
import { text, type Flags } from "./log-text.ts";
import { surfaceDefault, writeAttempt } from "./log-write.ts";

const needsSafeTarget = (flags: Flags): boolean => flags.has("--full") || flags.has("--catalog");

export function logAttempt(
  flags: Flags,
  env: LedgerMutationEnv,
  checked: LogCheckout,
  event: string,
  ref: string,
  forge: Parameters<typeof placeOf>[5],
): CommandResult {
  const receipt = receiptOf(flags, event);
  const place = placeOf(flags, env, checked, event, ref, forge);
  const { assets, repo, ts, target, item, attempt } = place;
  if (needsSafeTarget(flags)) safeAttemptTarget(target, checked);
  const handback = handbackCheck(flags, event, target, checked, repo, item.ref, assets, ts);
  const prior = attempt.select?.row;
  const role =
    text(flags, "--role") ||
    (event === "complete" && prior === undefined ? "unknown" : "implementer");
  const copies = event === "complete" && role === "orchestrator" && !flags.has("--effective");
  const rungFlags =
    handback === undefined ? flags : new Map(flags).set("--effective", handback.effective);
  const rungs = rungsOf(rungFlags, env, role, copies ? carried(prior, "effective") : "");
  if (rungs.refusal !== undefined) return rungs.refusal;
  if (receipt.badRun !== undefined) return refuseRun(receipt.badRun);
  const failure = failureOf(flags, item.ref, role);
  const signal = failureSignal(flags, env, ts, repo, item.ref);
  const tier = tierOf(prior, receipt, flags, assets, target, checked, rungs.effective, env.cwd);
  const tail = {
    ...identityOf(flags, checked.root, assets, event, role, prior, receipt, rungs),
    ...tier,
    ...failure.inferred,
    ...(rungs.mismatch ? { mismatch: true } : {}),
    ...(signal === undefined ? {} : { friction_signature: signal.signature }),
    ...(ref !== "" && prior === undefined ? { ref_identity: item.own } : {}),
  };
  if (unlocatedNow(flags, env)) {
    if (handback !== undefined) deferNow("handback without a ledger location");
    return handled(0, [SKIP_NOTE, `ok: skipped ${event} write`]);
  }
  const seal = sealParts(env);
  const warnings = event === "complete" && ref !== "" ? warningsOf(attempt, item.ref, role) : [];
  if (rungs.warning !== undefined) warnings.push(rungs.warning);
  const fallback = surfaceDefault(event, role, item.ref);
  const line = (host: string): string =>
    rowOf(flags, ts, event, repo, item, prior, fallback, {
      ...tail,
      host_id: host,
      idempotency_key: seal.key,
      skill_version: seal.version,
    }) + (signal?.line(host) ?? "");
  // Validate inherited row values before any directory or lock can be created.
  line("");
  const notes = [
    ...failure.warnings,
    ...warnings,
    ...failure.notes,
    ...fullNotes(flags, event, prior, item.ref, role),
  ];
  return writeAttempt(
    target,
    env,
    { event, repo, ref: item.ref, role },
    line,
    notes,
    flags,
    handback?.check,
  );
}
