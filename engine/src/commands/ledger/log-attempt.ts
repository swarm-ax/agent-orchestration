// One `log` select or complete: what it takes from the ledger, its rungs and its row.
import type { CommandResult } from "../shared/result.ts";
import { appendPreflight, sealParts, type LedgerMutationEnv } from "./common.ts";
import { failureSignal, type Seen } from "./log-item.ts";
import { handbackCheck, receiptOf, refuseRun, safeAttemptTarget, tierOf } from "./log-receipt.ts";
import type { LogCheckout } from "./log-repo.ts";
import { failureOf, identityOf, rowOf } from "./log-row.ts";
import { logCatalog, rungsOf, type Rungs } from "./log-rungs.ts";
import { carried, checkSelect, fullNotes, placeOf, warningsOf } from "./log-select.ts";
import { text, type Flags } from "./log-text.ts";
import { surfaceDefault, writeAttempt, type StageCompletion } from "./log-write.ts";

const needsSafeTarget = (flags: Flags): boolean => flags.has("--full") || flags.has("--catalog");

type ReportCompletion = {
  stage: StageCompletion | undefined;
  selected: Seen | undefined;
  rungs: Rungs;
  check: () => boolean;
  retry: string;
};

function attemptInputs(
  flags: Flags,
  env: LedgerMutationEnv,
  checked: LogCheckout,
  event: string,
  place: ReturnType<typeof placeOf>,
  report: ReportCompletion | undefined,
) {
  const { target, item, attempt } = place;
  if (report !== undefined) {
    appendPreflight(target.real, target.rotateAt);
    if (report.selected !== undefined) {
      checkSelect(report.selected, item.own);
      attempt.select = report.selected;
    }
  }
  const handback = report === undefined ? handbackCheck(flags, event, checked, place) : undefined;
  const fastTarget = handback === undefined ? { target, checked } : ("handback" as const);
  if (fastTarget !== "handback" && needsSafeTarget(flags)) safeAttemptTarget(target, checked);
  const prior = handback?.prior ?? attempt.select?.row;
  const role = report === undefined ? roleOf(flags, event, prior) : "implementer";
  const copies = event === "complete" && role === "orchestrator" && !flags.has("--effective");
  const rungFlags =
    handback === undefined ? flags : new Map(flags).set("--effective", handback.effective);
  const catalog = logCatalog(flags, env);
  const rungs =
    report?.rungs ?? rungsOf(rungFlags, catalog, role, copies ? carried(prior, "effective") : "");
  return { prior, role, rungs, fastTarget, catalog, check: report?.check ?? handback?.check };
}

const roleOf = (flags: Flags, event: string, prior: Seen["row"] | undefined): string =>
  text(flags, "--role") ||
  (event === "complete" && prior === undefined ? "unknown" : "implementer");

export function logAttempt(
  flags: Flags,
  env: LedgerMutationEnv,
  checked: LogCheckout,
  event: string,
  ref: string,
  forge: Parameters<typeof placeOf>[5],
  report?: ReportCompletion,
): CommandResult {
  const receipt = receiptOf(flags, event);
  const place = placeOf(flags, env, checked, event, ref, forge);
  const { assets, repo, ts, target, item, attempt } = place;
  const { prior, role, rungs, fastTarget, catalog, check } = attemptInputs(
    flags,
    env,
    checked,
    event,
    place,
    report,
  );
  if (rungs.refusal !== undefined) return rungs.refusal;
  if (receipt.badRun !== undefined) return refuseRun(receipt.badRun);
  const failure = failureOf(flags, item.ref, role);
  const signal = failureSignal(flags, env, ts, repo, item.ref);
  const tier = tierOf(prior, receipt, flags, assets, fastTarget, rungs.effective, catalog);
  const selection = identityOf(flags, checked.root, assets, event, role, prior, receipt, rungs);
  const tail = {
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
      selection,
      tier,
      outcome: {
        ...tail,
        host_id: host,
        idempotency_key: seal.key,
        skill_version: seal.version,
      },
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
    check,
    report?.retry,
    report?.stage,
  );
}
export type { StageCompletion };
