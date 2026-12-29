import { directInput } from "./direct-input.ts";
import { watchGatesIndex } from "./dispatch-ledger.ts";
import { normalizeObserved } from "./observed.ts";
import { rereadOnce } from "./receipt-lookup.ts";
import {
  deferKeepingReason,
  deferNow,
  type DispatchEnv,
  type DispatchHooks,
  type DispatchResult,
  type readArgs,
} from "./result.ts";
import { finalSlot, requireKeptBase, shadowOf } from "./verdict-final.ts";
import { budgetOptions, precheckDispatchGate, requireUnderCap } from "./verdict-holds.ts";
import { observationAdvisory, verified, observedFlags } from "./verdict-settings.ts";
import { stampAndHarness } from "./verdict-stamp.ts";
import { record, type ReadyAttempt } from "./verdict-write.ts";

type Args = ReturnType<typeof readArgs>;

function prepare(input: Args, env: DispatchEnv, hooks?: DispatchHooks): ReadyAttempt {
  const {
    args,
    expected,
    vars,
    assets,
    assetsPath,
    ref,
    repo,
    subject,
    view,
    journal,
    tip,
    ancestry,
  } = directInput(input, env, hooks);
  const observed =
    normalizeObserved(args, env, assets, assetsPath, true) ?? deferNow("observation");
  const { now, harness, aliasHarness } = stampAndHarness(args, vars, env.cwd, assetsPath);
  const settings = verified(
    expected,
    observedFlags(args),
    assets,
    assetsPath,
    observed.catalog,
    aliasHarness,
  );
  const run = args.flags.has("--final-review")
    ? (observed.run ?? deferNow("final review turn"))
    : "";
  const final = finalSlot(args, run, { assets, assetsPath }, env, tip);
  const { slot } = final;
  if (slot !== undefined) requireKeptBase(slot, env);
  const budget = budgetOptions(assets, env);
  const { shadowed, claim, rounds } = shadowOf(
    view.entries.map(({ row, text }) => ({ row, text })),
    false,
    subject,
    budget,
    final,
    now,
  );
  if (slot === undefined) requireUnderCap(rounds, { repo, ref }, budget);
  if (shadowed || (slot !== undefined && claim === undefined)) deferNow("review history");
  journal.addCheck(ancestry.unchanged);
  watchGatesIndex(journal, view.real, { gate: "dispatch-check", repo, ref });
  precheckDispatchGate(view.real, repo, ref);
  const advisory =
    harness === "t3" && settings.missing.length > 0
      ? observationAdvisory({ ...settings, executed: null }, run)
      : undefined;
  return {
    accepted: { assets, assetsPath, journal, view },
    invalidates: () => true,
    plan: {
      role: expected.role ?? "implementer",
      receipt: null,
      subject: { repo, ref, identity: subject.identity },
      settings,
      now,
      harness,
      run,
      slot,
      claim,
      shadow: undefined,
      ...(advisory === undefined ? {} : { advisory }),
    },
  };
}

export function directObserved(
  args: Args,
  env: DispatchEnv,
  hooks?: DispatchHooks,
): DispatchResult {
  try {
    const load = () => prepare(args, env, hooks);
    return record(rereadOnce(load), load, env, hooks);
  } catch (error) {
    return deferKeepingReason(error, "observed dispatch needs Python");
  }
}
