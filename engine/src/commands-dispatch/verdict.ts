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
import { finalSlot, shadowOf } from "./verdict-final.ts";
import { budgetOptions, requireNoHold } from "./verdict-holds.ts";
import { type FileObservation, observationAdvisory, verified } from "./verdict-settings.ts";
import { stampAndHarness } from "./verdict-stamp.ts";
import {
  buildDispatchInvalidates,
  checkRetroEntries,
  contextMismatch,
  requireWorker,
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

function decide(
  args: Args,
  accepted: Accepted,
  env: DispatchEnv,
  file?: FileObservation,
): PreparedAttempt {
  const vars = env.env ?? deferNow("no environment");
  watchDispatchGit(accepted.journal, env.cwd, env.repoRoot, vars);
  const checked = requireWorker(args, accepted, env);
  const { assets, assetsPath, row, view, journal } = accepted;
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
  watchGatesIndex(journal, view.real);
  requireNoHold(view.real, checked.subject);
  const { now, harness } = stampAndHarness(args, vars, env.cwd, assetsPath);
  if (view.malformed !== 0) deferNow("ledger line needs Python");
  const { shadowed, rounds, claim } = shadowOf(
    view.entries.map(({ row: r, text }) => ({ row: r, text })),
    row.run_id,
    checked.subject,
    budget,
    slot,
    now,
    checked.bound,
  );
  if (checked.ancestry.readObjects())
    deferNow("cross-repo shadow depends on git state read before the lock");
  journal.addCheck(checked.ancestry.unchanged);
  requireUnshadowed(args, checked.bound, shadowed);
  if (checked.role === "implementer")
    checkRetroEntries(view.entries, view.real, checked.subject.repo, checked.subject.ref, assets);
  const mismatch = contextMismatch(args, row);
  // Python prints the cap advisory before it compares the context flags.
  if (mismatch !== undefined)
    return handled(1, [...adviceOf({ shadowed, subject: checked.subject }), action(mismatch)]);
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
    budget,
    shadowed,
    slot,
    ...(claim === undefined ? {} : { claim }),
    ...(checked.bound === undefined ? {} : { bound: checked.bound }),
    ...(advisory === undefined ? {} : { advisory }),
  };
  const invalidates: TailInvalidates = buildDispatchInvalidates(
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
    const initial = decide(first.args, first.accepted, env, first.file);
    if ("status" in initial) return initial;
    return record(
      initial,
      (insideLock): PreparedAttempt => {
        const next = reload(insideLock);
        return "status" in next ? next : decide(next.args, next.accepted, env, next.file);
      },
      env,
      hooks,
    );
  } catch (error) {
    return deferNow(error instanceof Error ? error.message : "the verdict needs Python");
  }
}
