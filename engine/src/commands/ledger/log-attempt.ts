// One `log` select or complete: what it takes from the ledger, its rungs and its row.
import type { CommandResult } from "../shared/result.ts";
import { sealParts, type LedgerMutationEnv } from "./common.ts";
import { failureSignal } from "./log-item.ts";
import { handbackCheck, receiptOf, refuseRun } from "./log-receipt.ts";
import type { LogCheckout } from "./log-repo.ts";
import { failureOf, identityOf, rowOf } from "./log-row.ts";
import { rungsOf } from "./log-rungs.ts";
import { carried, placeOf, warningsOf } from "./log-select.ts";
import { text, type Flags } from "./log-text.ts";
import { surfaceDefault, writeAttempt } from "./log-write.ts";

function inheritedTier(
  prior: ReturnType<typeof placeOf>["attempt"]["select"],
  receipt: ReturnType<typeof receiptOf>,
  flags: Flags,
): { service_tier: string; quota_multiplier: 1 | null } {
  const row = prior?.row;
  if (flags.has("--service-tier") || row?.get("service_tier") !== "ultrafast")
    return { service_tier: receipt.tier, quota_multiplier: receipt.multiplier };
  return {
    service_tier: "ultrafast",
    quota_multiplier:
      !row.has("quota_multiplier") || row.get("quota_multiplier") === null ? null : 1,
  };
}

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
  const tail = {
    ...identityOf(flags, checked.root, assets, event, role, prior, receipt, rungs),
    ...inheritedTier(attempt.select, receipt, flags),
    ...failure.inferred,
    ...(rungs.mismatch ? { mismatch: true } : {}),
    ...(signal === undefined ? {} : { friction_signature: signal.signature }),
    ...(ref !== "" && prior === undefined ? { ref_identity: item.own } : {}),
  };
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
  const notes = [...failure.warnings, ...warnings, ...failure.notes];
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
