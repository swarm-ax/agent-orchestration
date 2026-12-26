// The `ok` verdict of a reviewer dispatch checked against its receipt: the guards of
// `_check_receipt_dispatch`. Every doubt defers here, before the first byte.
import { preference } from "../core/entry.ts";
import type { Accepted } from "./receipt-lookup.ts";
import {
  deferNow,
  type DispatchEnv,
  type DispatchResult,
  flagValue,
  type readArgs,
} from "./result.ts";
import { finalSlot, shadowOf } from "./verdict-final.ts";
import { budgetOptions, requireNoHold } from "./verdict-holds.ts";
import type { Plan } from "./verdict-rows.ts";
import { type FileObservation, observationAdvisory, verified } from "./verdict-settings.ts";
import { stampAndHarness } from "./verdict-stamp.ts";
import { checkRetro, requireWorker } from "./verdict-state.ts";
import { record } from "./verdict-write.ts";

type Args = ReturnType<typeof readArgs>;

function decide(args: Args, accepted: Accepted, env: DispatchEnv, file?: FileObservation): Plan {
  const vars = env.env ?? deferNow("no environment");
  const checked = requireWorker(args, accepted, env);
  const { assets, assetsPath, row, ledger } = accepted;
  if (preference(assets, "review.repo_transfers") !== undefined) deferNow("repository transfers");
  const observed = {
    provider: flagValue(args, "--provider"),
    model: flagValue(args, "--model"),
    effort: flagValue(args, "--effort"),
    tier: flagValue(args, "--service-tier"),
    executed: flagValue(args, "--executed-model"),
  };
  const settings = verified(row, observed, assets, assetsPath, file?.catalog);
  const budget = budgetOptions(assets, env);
  const slot = finalSlot(args, checked.run, assets, env, checked.ancestryTip);
  if (checked.subject.ref.length > 160) deferNow("an advisory would shorten the ref");
  requireNoHold(ledger, checked.subject);
  const { now, harness } = stampAndHarness(args, vars, env.cwd, assetsPath);
  const shadowed = shadowOf(ledger, row.run_id, checked.subject, budget, slot, now, checked.bound);
  if (checked.bound !== undefined && shadowed) deferNow("receipt shadow needs Python");
  if (checked.role === "implementer")
    checkRetro(ledger, checked.subject.repo, checked.subject.ref, assets);
  const advisory =
    harness === "t3" && settings.missing.length > 0
      ? observationAdvisory(settings, checked.run)
      : undefined;
  const worker = file?.worker;
  return {
    ...checked,
    ...(worker === undefined ? {} : { worker }),
    now,
    settings,
    harness,
    budget,
    shadowed,
    slot,
    ...(advisory === undefined ? {} : { advisory }),
  };
}

export function runVerdict(
  args: Args,
  accepted: Accepted,
  env: DispatchEnv,
  file?: FileObservation,
): DispatchResult {
  try {
    return record(decide(args, accepted, env, file), accepted, env);
  } catch (error) {
    return deferNow(error instanceof Error ? error.message : "the verdict needs Python");
  }
}
