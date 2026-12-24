// The `ok` verdict of a reviewer dispatch checked against its receipt: the guards of
// `_check_receipt_dispatch`. Every doubt defers here, before the first byte.
import { flagStamp, localStamp } from "../commands/ledger/clock.ts";
import { preference } from "../core/entry.ts";
import { openThread } from "../host/thread.ts";
import { type Accepted, isRunId } from "./receipt-lookup.ts";
import {
  deferNow,
  type DispatchEnv,
  type DispatchResult,
  flagValue,
  type readArgs,
} from "./result.ts";
import { budgetOptions, requireNoHold } from "./verdict-holds.ts";
import type { Plan } from "./verdict-rows.ts";
import { verified } from "./verdict-settings.ts";
import { requireFreshPull, requireReviewer } from "./verdict-state.ts";
import { record } from "./verdict-write.ts";

type Args = ReturnType<typeof readArgs>;

function decide(args: Args, accepted: Accepted, env: DispatchEnv): Plan {
  const vars = env.env ?? deferNow("no environment");
  if (args.flags.has("--observed") || args.flags.has("--resumed")) deferNow("observed or resumed");
  const checked = requireReviewer(args, accepted, env);
  const { assets, assetsPath, row, ledger } = accepted;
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
  const shadowed = requireFreshPull(ledger, row.run_id, checked.subject, budget);
  if (checked.subject.ref.length > 160) deferNow("an advisory would shorten the ref");
  requireNoHold(ledger, checked.subject);
  const given = flagValue(args, "--now");
  if (given === undefined && vars.TZ !== process.env.TZ) deferNow("the time zone needs Python");
  const now = given === undefined ? localStamp(new Date()) : flagStamp(given);
  const thread = openThread({ env: vars, cwd: env.cwd, assetsPath });
  const named = flagValue(args, "--harness") ?? vars.AGENT_ORCHESTRATION_HARNESS;
  if (named !== undefined && !isRunId(named)) deferNow("the harness name needs Python");
  const harness = named ?? thread.harness ?? "unknown";
  return { ...checked, now, settings, harness, budget, shadowed };
}

export function runVerdict(args: Args, accepted: Accepted, env: DispatchEnv): DispatchResult {
  try {
    return record(decide(args, accepted, env), accepted, env);
  } catch (error) {
    return deferNow(error instanceof Error ? error.message : "the verdict needs Python");
  }
}
