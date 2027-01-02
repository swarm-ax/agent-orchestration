// The `ok` verdict of a worker dispatch checked against its receipt: heavy ledger and git reads
// run outside `reviews.lock.sqlite` under the shared read journal, verified inside the lock.
import { preference } from "../core/entry.ts";
import { type TailInvalidates, watchDispatchGit, watchGatesIndex } from "./dispatch-ledger.ts";
import type { Accepted } from "./receipt-lookup.ts";
import {
  action,
  deferNow,
  deferKeepingReason,
  type DispatchEnv,
  type DispatchHooks,
  type DispatchResult,
  flagValue,
  handled,
  localPlanEvent,
  transfersSet,
  type readArgs,
  verificationOff,
} from "./result.ts";
import {
  type FinalHistory,
  finalSlot,
  mismatchedImplementerRange,
  otherRef,
  requireClaimLocks,
  ownPolicy,
  shadowOf,
} from "./verdict-final.ts";
import { budgetOptions, reviewCapHold } from "./verdict-holds.ts";
import {
  catalogOf,
  checkedSettings,
  type CheckedSettings,
  type DispatchSettings,
  type FileObservation,
  offSettings,
  observationAdvisory,
} from "./verdict-settings.ts";
import { stampAndHarness } from "./verdict-stamp.ts";
import {
  type BoundGuard,
  buildDispatchInvalidates,
  checkRetroEntries,
  contextMismatch,
  observedIdentity,
  requireAttempt,
  requireSettledOldRows,
} from "./verdict-state.ts";
import {
  adviceOf,
  checkHeldGateWrite,
  prepareDispatchGate,
  record,
  type PreparedAttempt,
  type ReadyAttempt,
} from "./verdict-write.ts";

export { directObserved } from "./direct-observed.ts";

type Args = ReturnType<typeof readArgs>;

export type LoadedAttempt = {
  args: Args;
  accepted: Accepted;
  file?: FileObservation | undefined;
};

function requireUnshadowed(args: Args, bound: unknown, shadowed: boolean): void {
  if (!shadowed) return;
  if (bound !== undefined) deferNow("receipt shadow needs Python");
  if ((flagValue(args, "--repo-name")?.trim() ?? "") !== "") deferNow("repo name");
}

/** Whether the checkout's review options apply to the receipt's repository. */
function reviewProject(args: Args, repo: unknown, assets: Accepted["assets"], env: DispatchEnv) {
  // A final review also reads the checkout's correction policy, so `--repo-dir` does not make
  // another repository's receipt the checkout's own.
  if (args.flags.has("--final-review") && !ownPolicy(repo, assets, env, false))
    deferNow("the receipt is for another repository");
  return ownPolicy(repo, assets, env, args.flags.has("--repo-dir"));
}

function checkDispatchHistory(
  args: Args,
  accepted: Accepted,
  checked: ReturnType<typeof requireAttempt>,
  env: DispatchEnv,
  now: string,
  slot: ReturnType<typeof finalSlot>,
  project: boolean,
): FinalHistory | DispatchResult {
  const { assets, row, view, journal } = accepted;
  const retro = (): void => {
    if (checked.role === "implementer")
      checkRetroEntries(view.entries, view.real, checked.subject.repo, checked.subject.ref, assets);
  };
  if (checked.workerScope === undefined) {
    retro();
    return { shadowed: false, rounds: [] };
  }
  const options = budgetOptions(assets, env, project);
  const history = shadowOf(
    view.entries.map(({ row: r, text }) => ({ row: r, text })),
    row.run_id,
    checked.workerScope,
    options,
    slot,
    now,
    checked.bound,
  );
  journal.addCheck(checked.ancestry.unchanged);
  requireSettledOldRows(checked.workerScope, view.entries, assets);
  requireUnshadowed(args, checked.bound, history.shadowed);
  // Python reads no review cap for an orchestrator, so it has no advisory to print either.
  if (checked.role === "orchestrator") {
    if (history.shadowed) deferNow("receipt shadow needs Python");
  } else if (slot.slot === undefined) {
    const { repo, ref } = checked.subject;
    const advice = adviceOf({
      shadow: history.shadowed ? "cap" : undefined,
      subject: checked.subject,
    });
    const hold = reviewCapHold(args, history.rounds, { repo, ref }, options, env, advice);
    if (hold !== undefined) {
      if (!checked.ancestry.unchanged()) deferNow("Git ancestry changed during dispatch-check");
      return hold;
    }
  }
  retro();
  return history;
}

function invalidation(
  accepted: Accepted,
  checked: ReturnType<typeof requireAttempt>,
  rounds: ReturnType<typeof shadowOf>["rounds"],
  adopted: string | undefined,
): TailInvalidates {
  const { assets, row } = accepted;
  // No narrower reading is modelled for these.
  if (
    row.exact_shorthand === true ||
    checked.role === "orchestrator" ||
    adopted !== undefined ||
    checked.workerScope?.conservative === true
  )
    return () => true;
  const relevant = buildDispatchInvalidates(
    assets,
    row,
    checked.subject.repo,
    checked.subject.ref,
    [row.run_id, checked.run, checked.bound?.workerRun],
    rounds,
  );
  // A local plan of any repository can hold this call (`requireNoLocalPlan`).
  return (appended) => localPlanEvent(appended) !== undefined || relevant(appended);
}

/** Python holds a recorded final review, then reports identity differences, then the context flags and what it cannot read of the observation. */
function historyRefusal(
  args: Args,
  row: Accepted["row"],
  stop: FinalHistory["stop"],
  advice: string[],
  problem: string | undefined,
  off: boolean | undefined,
): DispatchResult | undefined {
  if (stop?.locked === false) return handled(stop.exitCode, [...advice, action(stop.text)]);
  // With verification off Python never reads `--role`, `--complexity` or `--risk`.
  const mismatch = (off === true ? undefined : contextMismatch(args, row)) ?? problem;
  return mismatch === undefined ? undefined : handled(1, [...advice, action(mismatch)]);
}

/** Python compares the worker as observed, even one it leaves out of the binding as no ID. */
function boundWorkerMismatch(
  bound: ReturnType<typeof requireAttempt>["bound"],
  file: FileObservation | undefined,
  advice: string[],
): DispatchResult | undefined {
  const boundWorker = bound?.worker ?? "";
  const fileWorker = file?.rawWorker ?? file?.worker ?? "";
  return boundWorker !== "" && fileWorker !== "" && fileWorker !== boundWorker
    ? handled(1, [...advice, action("use an observation for the recorded worker and run")])
    : undefined;
}

function advisoryFor(
  harness: string,
  settings: DispatchSettings,
  run: string,
  boundWorker: string | undefined,
  fileWorker: string | undefined,
  shadow: ReadyAttempt["plan"]["shadow"],
): string | undefined {
  if (settings.hold !== undefined) {
    if (shadow !== undefined) deferNow("mismatch identity shadow needs Python");
    return undefined;
  }
  if (harness !== "t3" || settings.missing.length === 0) return undefined;
  const worker =
    fileWorker !== undefined && fileWorker !== "" ? fileWorker : (boundWorker ?? fileWorker);
  return observationAdvisory(settings, run, worker);
}

/** What the verdict records: the compared settings, or the receipt's rung when nothing is. */
function settingsOf(
  args: Args,
  { row, assets, assetsPath, journal }: Accepted,
  env: DispatchEnv,
  aliasHarness: string | undefined,
  binding: { run: string; prior: BoundGuard | undefined },
  file?: FileObservation,
): CheckedSettings {
  if (!verificationOff(assets)) {
    const catalog = catalogOf(file, args, env.cwd, assetsPath, journal);
    return checkedSettings(
      args,
      row,
      { assets, assetsPath, catalog, aliasHarness },
      {
        run: file?.run ?? binding.run,
        worker: file?.rawWorker ?? binding.prior?.worker,
        legacyReplay: binding.prior?.legacy === true,
      },
      file,
    );
  }
  if (args.flags.has("--final-review")) deferNow("dispatch verification is off for a final review");
  return {
    settings: offSettings(row.rung, flagValue(args, "--executed-model")),
    fingerprint: undefined,
  };
}

/** These replays can still defer from under a lock, so they take none that does not exist. */
function requirePartialReplayLocks(
  file: FileObservation | undefined,
  checked: ReturnType<typeof requireAttempt>,
  real: string,
  { hold, missing }: DispatchSettings,
  indexed: boolean,
): void {
  if (file?.relaxed !== true || checked.bound === undefined) return;
  requireClaimLocks(
    real,
    hold !== undefined || (indexed && missing.length === 0),
    checked.role === "implementer" && hold === undefined,
  );
}

function decide(
  args: Args,
  accepted: Accepted,
  env: DispatchEnv,
  file?: FileObservation,
): PreparedAttempt {
  const vars = env.env ?? deferNow("no environment");
  // A shorthand orchestrator's checkout is watched by its scope check.
  if (accepted.row.role !== "orchestrator" || accepted.row.exact_shorthand !== true)
    watchDispatchGit(accepted.journal, env.cwd, env.repoRoot, vars);
  const checked = requireAttempt(args, accepted, env);
  const { assets, assetsPath, row, view, journal } = accepted;
  if (transfersSet(preference(assets, "review.repo_transfers"))) deferNow("repository transfers");
  const project = reviewProject(args, row.repo, assets, env);
  const { now, harness, aliasHarness } = stampAndHarness(args, vars, env.cwd, assetsPath);
  const comparison = settingsOf(
    args,
    accepted,
    env,
    aliasHarness,
    { run: checked.run, prior: checked.bound },
    file,
  );
  const final = finalSlot(args, checked.run, accepted, env, checked.ancestryTip);
  if (checked.subject.ref.length > 160) deferNow("an advisory would shorten the ref");
  watchGatesIndex(journal, view.real, {
    gate: "dispatch-check",
    repo: checked.subject.repo,
    ref: checked.subject.ref,
  });
  const { settings } = comparison;
  const { exists, resolution } = prepareDispatchGate(
    comparison,
    view.real,
    { repo: checked.subject.repo, ref: checked.subject.ref },
    args.flags.has("--final-review"),
    checked.bound,
  );
  if (view.malformed !== 0) deferNow("ledger line needs Python");
  requirePartialReplayLocks(file, checked, view.real, settings, exists);
  const history = checkDispatchHistory(args, accepted, checked, env, now, final, project);
  if ("status" in history) return history;
  const { shadowed, rounds, claim, stop, replayed } = history;
  const shorthand = row.exact_shorthand === true;
  const shadow = shorthand ? "dispatch" : shadowed ? "cap" : undefined;
  const refusalAdvice = adviceOf({ shadow, subject: checked.subject });
  const refused = historyRefusal(args, row, stop, refusalAdvice, file?.problem, settings.off);
  if (refused !== undefined) return refused;
  const workerMismatch = boundWorkerMismatch(checked.bound, file, refusalAdvice);
  if (workerMismatch !== undefined) return workerMismatch;
  const { refusal, adopted } = observedIdentity(file, checked.run, checked.bound, accepted);
  if (refusal !== undefined) return handled(1, [...refusalAdvice, action(refusal)]);
  const worker = file?.worker;
  const advisory = advisoryFor(
    harness,
    settings,
    checked.run,
    checked.bound?.worker,
    worker,
    shadow,
  );
  if (stop === undefined) checkHeldGateWrite(settings, view.real);
  const plan: ReadyAttempt["plan"] = {
    role: checked.role,
    now,
    subject: checked.subject,
    receipt: checked.receipt,
    settings,
    resolution,
    run: checked.run,
    adopted,
    worker,
    harness,
    shadow,
    slot: final.slot,
    stop,
    ...(claim === undefined ? {} : { claim }),
    replayed,
    bound: checked.bound,
    ...(advisory === undefined ? {} : { advisory }),
  };
  const invalidates = invalidation(accepted, checked, rounds, adopted);
  return { plan, accepted, invalidates };
}

export function runVerdict(
  first: LoadedAttempt,
  env: DispatchEnv,
  reload: () => LoadedAttempt | DispatchResult,
  hooks?: DispatchHooks,
): DispatchResult {
  try {
    const refMismatch = otherRef(first.args, first.accepted, env);
    if (refMismatch !== undefined) return refMismatch;
    // Python runs identity admission before retry_dispatch when --repo-name is given.
    const rangeMismatch =
      (flagValue(first.args, "--repo-name") ?? "") === ""
        ? mismatchedImplementerRange(first.args, first.accepted, env)
        : undefined;
    if (rangeMismatch !== undefined) return rangeMismatch;
    const initial = decide(first.args, first.accepted, env, first.file);
    if ("status" in initial) return initial;
    return record(
      initial,
      (): PreparedAttempt => {
        const next = reload();
        return "status" in next ? next : decide(next.args, next.accepted, env, next.file);
      },
      env,
      hooks,
    );
  } catch (error) {
    return deferKeepingReason(
      error,
      error instanceof Error ? error.message : "the verdict needs Python",
    );
  }
}
