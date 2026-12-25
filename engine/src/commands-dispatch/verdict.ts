// The `ok` verdict of a worker dispatch checked against its receipt: all heavy ledger reading runs
// outside the lock on a single governance view, with fail-closed tail checks under the lock.
import { preference } from "../core/entry.ts";
import type { Accepted } from "./receipt-lookup.ts";
import {
  deferNow,
  type DispatchEnv,
  type DispatchHooks,
  type DispatchResult,
  flagValue,
  type readArgs,
} from "./result.ts";
import { finalSlot, shadowOf } from "./verdict-final.ts";
import { budgetOptions, requireNoHold } from "./verdict-holds.ts";
import { observationAdvisory, verified } from "./verdict-settings.ts";
import { stampAndHarness } from "./verdict-stamp.ts";
import { buildDispatchInvalidates, checkRetroEntries, requireWorker } from "./verdict-state.ts";
import { record, type PreparedAttempt, type ReadyAttempt } from "./verdict-write.ts";

type Args = ReturnType<typeof readArgs>;

const GIT_ENV = ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_CONFIG"];

function decide(args: Args, accepted: Accepted, env: DispatchEnv): ReadyAttempt {
  const vars = env.env ?? deferNow("no environment");
  if (GIT_ENV.some((k) => vars[k] !== undefined)) deferNow("git environment needs Python");
  if (args.flags.has("--observed") || args.flags.has("--resumed")) deferNow("observed or resumed");
  const checked = requireWorker(args, accepted, env);
  const { assets, assetsPath, row, ledger, view } = accepted;
  if (preference(assets, "review.repo_transfers") !== undefined) deferNow("repository transfers");
  const observed = {
    provider: flagValue(args, "--provider"),
    model: flagValue(args, "--model"),
    effort: flagValue(args, "--effort"),
    tier: flagValue(args, "--service-tier"),
    executed: flagValue(args, "--executed-model"),
  };
  const settings = verified(row, observed, assets, assetsPath);
  const budget = budgetOptions(assets, env);
  const slot = finalSlot(args, checked.run, assets, env);
  if (checked.subject.ref.length > 160) deferNow("an advisory would shorten the ref");
  requireNoHold(ledger, checked.subject);
  const { now, harness } = stampAndHarness(args, vars, env.cwd, assetsPath);
  if (view.malformed !== 0) deferNow("ledger line needs Python");
  const { shadowed, rounds, foreign, claim } = shadowOf(
    view.entries.map(({ row: r, text }) => ({ row: r, text })),
    row.run_id,
    checked.subject,
    budget,
    slot,
    now,
    checked.bound,
  );
  if (
    accepted.side.defer === "all" ||
    (accepted.side.defer === "refs" && (slot !== undefined || foreign))
  )
    deferNow("git state needs Python");
  if (checked.bound !== undefined && shadowed) deferNow("receipt shadow needs Python");
  if (checked.role === "implementer")
    checkRetroEntries(view.entries, ledger, checked.subject.repo, checked.subject.ref, assets);
  const advisory =
    harness === "t3" && settings.missing.length > 0
      ? observationAdvisory(settings, checked.run)
      : undefined;
  const plan = {
    role: checked.role,
    now,
    subject: checked.subject,
    receipt: checked.receipt,
    settings,
    run: checked.run,
    harness,
    budget,
    shadowed,
    slot,
    claim,
    bound: checked.bound,
    advisory,
  };
  const invalidates = buildDispatchInvalidates(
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
  args: Args,
  accepted: Accepted,
  env: DispatchEnv,
  reload: (insideLock: boolean) => Accepted | DispatchResult,
  hooks?: DispatchHooks,
): DispatchResult {
  try {
    const initial = decide(args, accepted, env);
    return record(
      initial,
      (insideLock): PreparedAttempt => {
        const next = reload(insideLock);
        return "status" in next ? next : decide(args, next, env);
      },
      env,
      hooks,
    );
  } catch (error) {
    return deferNow(error instanceof Error ? error.message : "the verdict needs Python");
  }
}
