import {
  budgetOptions,
  missingFinalTurnAction,
  nonReviewerFinalHold,
  reviewCapHold,
} from "./direct-final-holds.ts";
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
  flagValue,
  handled,
  type readArgs,
  verificationOff,
} from "./result.ts";
import { finalSlot, requireClaimLocks, requireKeptBase, shadowOf } from "./verdict-final.ts";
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
    if (run === "") deferNow("invalid explicit final review turn");
    return { run, advisoryRun: observed?.run ?? "" };
  }
  if (use === "first") {
    const run = observed?.run ?? "";
    return { run, advisoryRun: run };
  }
  return { run: recordedTurn(args), advisoryRun: "" };
}

function evidence(
  { args, readExpected, assets, assetsPath }: ReturnType<typeof directInput>,
  env: DispatchEnv,
) {
  const off = verificationOff(assets);
  const final = args.flags.has("--final-review");
  const suppliedRun = flagValue(args, "--worker-run");
  if (final && suppliedRun === "") args.flags.delete("--worker-run");
  const use: DirectUse = !final
    ? "direct"
    : suppliedRun !== undefined && suppliedRun !== ""
      ? "direct-final"
      : "first";
  // With verification off and no receipt: non-final reads neither `--expected` nor `--observed`;
  // final skips `--expected` but still reads `--observed` (with an empty catalog) for turn binding.
  const skipObserved = off ? !final : "problem" in readExpected();
  const observed = skipObserved
    ? undefined
    : normalizeObserved(args, env, assets, assetsPath, use, off);
  return { off, use, observed };
}

function compareDirect(
  { args, readExpected, assets, assetsPath, journal }: ReturnType<typeof directInput>,
  { off, observed }: ReturnType<typeof evidence>,
  aliasHarness: string | undefined,
  env: DispatchEnv,
): CheckedSettings | DispatchResult {
  // Verification off bypasses the settings comparison, but final reviews still report
  // observation errors (e.g. missing file or conflicting turn).
  if (off) {
    return observed?.problem !== undefined
      ? handled(1, [action(observed.problem)])
      : { settings: offSettings("none:none@none", undefined), fingerprint: undefined };
  }
  requirePlainChecks(assets);
  const expected = readExpected();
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
}

function missingTurnStopFor(
  args: Args,
  ref: string,
  slot: ReturnType<typeof finalSlot>["slot"],
  run: string,
  settings: CheckedSettings["settings"],
) {
  if (slot === undefined || run !== "" || settings.hold !== undefined) return undefined;
  return { exitCode: 3, text: missingFinalTurnAction(args, ref), locked: true };
}

function finalizeDirect(
  loaded: ReturnType<typeof directInput>,
  comparison: CheckedSettings,
  state: {
    use: DirectUse;
    now: string;
    harness: string;
    run: string;
    advisoryRun: string;
    slot: ReturnType<typeof finalSlot>["slot"];
    claim: ReturnType<typeof shadowOf>["claim"];
  },
): PreparedAttempt {
  const { args, role, assets, assetsPath, ref, repo, subject, view, journal, ancestry } = loaded;
  const { use, now, harness, run, advisoryRun, slot, claim } = state;
  const { settings } = comparison;
  const stop = missingTurnStopFor(args, ref, slot, run, settings);
  journal.addCheck(ancestry.unchanged);
  watchGatesIndex(journal, view.real, { gate: "dispatch-check", repo, ref });
  const { exists, resolution } = prepareDispatchGate(
    comparison,
    view.real,
    { repo, ref },
    args.flags.has("--final-review"),
  );
  checkHeldGateWrite(settings, view.real);
  if (use === "direct-final" || stop !== undefined)
    requireClaimLocks(view.real, stop === undefined && exists && settings.missing.length === 0);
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
      claim: stop === undefined ? claim : undefined,
      ...(stop === undefined ? {} : { stop }),
      shadow: undefined,
      ...(advisory === undefined ? {} : { advisory }),
    },
  };
}

function prepare(input: Args, env: DispatchEnv, hooks?: DispatchHooks): PreparedAttempt {
  const loaded = directInput(input, env, hooks);
  const { args, role, vars, assets, assetsPath, ref, repo, subject, view, tip, ancestry } = loaded;
  if (args.flags.has("--final-review") && role !== "reviewer")
    return nonReviewerFinalHold(loaded, env);
  const ev = evidence(loaded, env);
  const { now, harness, aliasHarness } = stampAndHarness(args, vars, env.cwd, assetsPath);
  const { run, advisoryRun } = directRun(ev.use, args, ev.observed);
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
  const comparison = compareDirect(loaded, ev, aliasHarness, env);
  if ("status" in comparison) return comparison;
  return finalizeDirect(loaded, comparison, {
    use: ev.use,
    now,
    harness,
    run,
    advisoryRun,
    slot,
    claim,
  });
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
