import { directInput } from "./direct-input.ts";
import { watchGatesIndex } from "./dispatch-ledger.ts";
import { normalizeObserved, recordedTurn, type ObservedUse } from "./observed.ts";
import { rereadOnce } from "./receipt-lookup.ts";
import {
  action,
  deferKeepingReason,
  deferNow,
  type DispatchEnv,
  type DispatchHooks,
  type DispatchResult,
  handled,
  type readArgs,
  verificationOff,
} from "./result.ts";
import { finalSlot, requireClaimLocks, requireKeptBase, shadowOf } from "./verdict-final.ts";
import { budgetOptions, reviewCapHold } from "./verdict-holds.ts";
import {
  catalogOf,
  checkedSettings,
  type CheckedSettings,
  observationAdvisory,
  offSettings,
  requirePlainChecks,
} from "./verdict-settings.ts";
import { stampAndHarness } from "./verdict-stamp.ts";
import {
  checkHeldGateWrite,
  prepareDispatchGate,
  record,
  type PreparedAttempt,
} from "./verdict-write.ts";

type Args = ReturnType<typeof readArgs>;
type DirectUse = Exclude<ObservedUse, "bound">;

function directRun(
  use: DirectUse,
  args: Args,
  observed: ReturnType<typeof normalizeObserved> | undefined,
): { run: string; advisoryRun: string } {
  if (use === "direct-final") {
    const run = recordedTurn(args);
    if (run === "" || run.includes("%")) deferNow("explicit final review turn needs Python");
    return { run, advisoryRun: observed?.run ?? "" };
  }
  if (use === "first") {
    const run = observed?.run ?? deferNow("final review turn");
    return { run, advisoryRun: run };
  }
  return { run: recordedTurn(args), advisoryRun: "" };
}

function evidence(
  { args, expected, assets, assetsPath }: ReturnType<typeof directInput>,
  env: DispatchEnv,
) {
  const off = verificationOff(assets);
  const final = args.flags.has("--final-review");
  if (off && final) deferNow("dispatch verification is off for a final review");
  const use: DirectUse = !final
    ? "direct"
    : args.flags.has("--worker-run")
      ? "direct-final"
      : "first";
  // With verification off and no receipt, Python reads neither `--expected` nor the observation.
  const observed =
    off || "problem" in expected
      ? undefined
      : normalizeObserved(args, env, assets, assetsPath, use);
  return { off, use, observed };
}

function prepare(input: Args, env: DispatchEnv, hooks?: DispatchHooks): PreparedAttempt {
  const loaded = directInput(input, env, hooks);
  const { args, expected, role, vars, assets, assetsPath, ref, repo, subject, view } = loaded;
  const { journal, tip, ancestry } = loaded;
  const { off, use, observed } = evidence(loaded, env);
  const { now, harness, aliasHarness } = stampAndHarness(args, vars, env.cwd, assetsPath);
  const { run, advisoryRun } = directRun(use, args, observed);
  const final = finalSlot(args, run, { assets, assetsPath }, env, tip);
  const { slot } = final;
  if (slot !== undefined) requireKeptBase(slot.base, slot.head, env);
  const budget = budgetOptions(assets, env);
  const { shadowed, claim, rounds } = shadowOf(
    view.entries.map(({ row, text }) => ({ row, text })),
    false,
    subject,
    budget,
    final,
    now,
  );
  if (shadowed || (slot !== undefined && claim === undefined)) deferNow("review history");
  if (slot === undefined && role !== "orchestrator") {
    const hold = reviewCapHold(args, rounds, { repo, ref }, budget, env);
    if (hold !== undefined && !ancestry.unchanged())
      deferNow("Git ancestry changed during dispatch-check");
    if (hold !== undefined) return hold;
  }
  const compared = (): CheckedSettings | DispatchResult => {
    requirePlainChecks(assets);
    if ("problem" in expected) return handled(1, [action(expected.problem)]);
    if (observed?.problem !== undefined) return handled(1, [action(observed.problem)]);
    const catalog = catalogOf(observed, args, env.cwd, assetsPath, journal);
    return checkedSettings(
      args,
      expected,
      { assets, assetsPath, catalog, aliasHarness },
      undefined,
      observed,
    );
  };
  // Verification off bypasses the settings comparison.
  const comparison = off
    ? { settings: offSettings("none:none@none", undefined), fingerprint: undefined }
    : compared();
  if ("status" in comparison) return comparison;
  const { settings } = comparison;
  journal.addCheck(ancestry.unchanged);
  watchGatesIndex(journal, view.real, { gate: "dispatch-check", repo, ref });
  const { exists, resolution } = prepareDispatchGate(
    comparison,
    view.real,
    { repo, ref },
    args.flags.has("--final-review"),
  );
  checkHeldGateWrite(settings, view.real);
  if (use === "direct-final") requireClaimLocks(view.real, exists && settings.missing.length === 0);
  const advisory =
    harness === "t3" && settings.missing.length > 0
      ? observationAdvisory({ ...settings, executed: null }, advisoryRun)
      : undefined;
  return {
    accepted: { assets, assetsPath, journal, view },
    invalidates: () => true,
    plan: {
      role,
      receipt: null,
      subject: { repo, ref, identity: subject.identity },
      settings,
      resolution,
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
    const first = rereadOnce(load);
    return "status" in first ? first : record(first, load, env, hooks);
  } catch (error) {
    return deferKeepingReason(error, "observed dispatch needs Python");
  }
}
