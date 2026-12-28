// The `ok` verdict of a worker dispatch checked against its receipt: heavy ledger and git reads
// run outside `reviews.lock.sqlite` under the shared read journal, verified inside the lock.
import { preference } from "../core/entry.ts";
import { type TailInvalidates, watchDispatchGit, watchGatesIndex } from "./dispatch-ledger.ts";
import type { Accepted } from "./receipt-lookup.ts";
import {
  action,
  deferNow,
  type DispatchEnv,
  type DispatchHooks,
  type DispatchResult,
  flagValue,
  handled,
  type readArgs,
} from "./result.ts";
import { finalSlot, mismatchedImplementerRange, otherRef, shadowOf } from "./verdict-final.ts";
import { budgetOptions, hasGateIndex, requireNoHold } from "./verdict-holds.ts";
import { type FileObservation, observationAdvisory, verified } from "./verdict-settings.ts";
import { stampAndHarness } from "./verdict-stamp.ts";
import {
  buildDispatchInvalidates,
  checkRetroEntries,
  contextMismatch,
  legacyLocal,
  requireAttempt,
} from "./verdict-state.ts";
import { adviceOf, record, type PreparedAttempt, type ReadyAttempt } from "./verdict-write.ts";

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

function requireLegacyGateParity(
  scope: ReturnType<typeof requireAttempt>["workerScope"],
  missing: readonly string[],
  view: Accepted["view"],
): void {
  if (
    scope !== undefined &&
    missing.length === 0 &&
    hasGateIndex(view.real) &&
    view.entries.some(({ row }) => legacyLocal(row, scope))
  )
    deferNow("legacy local rows with a gate index need Python");
}

function checkDispatchHistory(
  args: Args,
  accepted: Accepted,
  checked: ReturnType<typeof requireAttempt>,
  env: DispatchEnv,
  now: string,
  slot: ReturnType<typeof finalSlot>,
  insideLock: boolean,
): ReturnType<typeof shadowOf> {
  if (checked.workerScope === undefined) return { shadowed: false, rounds: [] };
  const { assets, row, view, journal } = accepted;
  const history = shadowOf(
    view.entries.map(({ row: r, text }) => ({ row: r, text })),
    row.run_id,
    checked.workerScope,
    budgetOptions(assets, env),
    slot,
    now,
    checked.bound,
  );
  // Object lookups have no journal in dispatch. Rebuild under the lock instead of
  // allowing an optimistic decision to cross it with unverified object reads.
  if (checked.ancestry.readObjects() && !insideLock) journal.addCheck(() => false);
  journal.addCheck(checked.ancestry.unchanged);
  requireUnshadowed(args, checked.bound, history.shadowed);
  if (checked.role === "implementer")
    checkRetroEntries(view.entries, view.real, checked.subject.repo, checked.subject.ref, assets);
  return history;
}

function decide(
  args: Args,
  accepted: Accepted,
  env: DispatchEnv,
  file?: FileObservation,
  insideLock = false,
): PreparedAttempt {
  const vars = env.env ?? deferNow("no environment");
  if (accepted.row.role !== "orchestrator")
    watchDispatchGit(accepted.journal, env.cwd, env.repoRoot, vars);
  const checked = requireAttempt(args, accepted, env);
  const { assets, assetsPath, row, view, journal } = accepted;
  if (preference(assets, "review.repo_transfers") !== undefined) deferNow("repository transfers");
  const observed = {
    provider: flagValue(args, "--provider"),
    model: flagValue(args, "--model"),
    effort: flagValue(args, "--effort"),
    tier: flagValue(args, "--service-tier"),
    executed: flagValue(args, "--executed-model"),
  };
  const { now, harness, aliasHarness } = stampAndHarness(args, vars, env.cwd, assetsPath);
  const settings = verified(row, observed, assets, assetsPath, file?.catalog, aliasHarness);
  const slot = finalSlot(args, checked.run, assets, env, checked.ancestryTip);
  if (checked.subject.ref.length > 160) deferNow("an advisory would shorten the ref");
  watchGatesIndex(journal, view.real);
  requireNoHold(view.real, { repo: checked.subject.repo, ref: checked.subject.ref });
  if (view.malformed !== 0) deferNow("ledger line needs Python");
  const { shadowed, rounds, claim } = checkDispatchHistory(
    args,
    accepted,
    checked,
    env,
    now,
    slot,
    insideLock,
  );
  const shadow = checked.role === "orchestrator" ? "dispatch" : shadowed ? "cap" : undefined;
  const mismatch = contextMismatch(args, row);
  // Python reports identity differences before comparing the context flags.
  if (mismatch !== undefined)
    return handled(1, [...adviceOf({ shadow, subject: checked.subject }), action(mismatch)]);
  // Python locks an existing gate index while recording this path.
  requireLegacyGateParity(checked.workerScope, settings.missing, view);
  const worker = file?.worker;
  const advisory =
    harness === "t3" && settings.missing.length > 0
      ? observationAdvisory(settings, checked.run, worker)
      : undefined;
  const plan: ReadyAttempt["plan"] = {
    role: checked.role,
    now,
    subject: checked.subject,
    receipt: checked.receipt,
    settings,
    run: checked.run,
    ...(worker === undefined ? {} : { worker }),
    harness,
    shadow,
    slot,
    ...(claim === undefined ? {} : { claim }),
    ...(checked.bound === undefined ? {} : { bound: checked.bound }),
    ...(advisory === undefined ? {} : { advisory }),
  };
  const invalidates: TailInvalidates =
    // Shorthand admission scans the whole ledger, including unrelated repositories.
    checked.role === "orchestrator"
      ? () => true
      : buildDispatchInvalidates(
          assets,
          row,
          checked.subject.repo,
          checked.subject.ref,
          [row.run_id, checked.run, checked.bound?.workerRun],
          rounds,
        );
  return { plan, accepted, invalidates };
}

export function runVerdict(
  first: LoadedAttempt,
  env: DispatchEnv,
  reload: (insideLock: boolean) => LoadedAttempt | DispatchResult,
  hooks?: DispatchHooks,
): DispatchResult {
  try {
    const refMismatch = otherRef(first.args, first.accepted, env);
    if (refMismatch !== undefined) return refMismatch;
    const rangeMismatch = mismatchedImplementerRange(first.args, first.accepted, env);
    if (rangeMismatch !== undefined) return rangeMismatch;
    const initial = decide(first.args, first.accepted, env, first.file);
    if ("status" in initial) return initial;
    return record(
      initial,
      (insideLock): PreparedAttempt => {
        const next = reload(insideLock);
        return "status" in next
          ? next
          : decide(next.args, next.accepted, env, next.file, insideLock);
      },
      env,
      hooks,
    );
  } catch (error) {
    return deferNow(error instanceof Error ? error.message : "the verdict needs Python");
  }
}
