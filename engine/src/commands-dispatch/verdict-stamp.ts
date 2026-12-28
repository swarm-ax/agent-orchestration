// The row's time and the harness Python would name.
import { flagStamp, localStamp } from "../commands/ledger/clock.ts";
import { openThread } from "../host/thread.ts";
import { isRunId } from "./receipt-lookup.ts";
import { deferNow, type DispatchEnv, flagValue, type readArgs } from "./result.ts";

export function stampAndHarness(
  args: ReturnType<typeof readArgs>,
  vars: NonNullable<DispatchEnv["env"]>,
  cwd: string,
  assetsPath: string,
): { now: string; harness: string; aliasHarness: string | undefined } {
  const given = flagValue(args, "--now");
  if (given === undefined && vars.TZ !== process.env.TZ) deferNow("the time zone needs Python");
  const now = given === undefined ? localStamp(new Date()) : flagStamp(given);
  const thread = openThread({ env: vars, cwd, assetsPath });
  const named = flagValue(args, "--harness") ?? vars.AGENT_ORCHESTRATION_HARNESS;
  if (named !== undefined && !isRunId(named)) deferNow("the harness name needs Python");
  const aliasHarness = named ?? thread.harness;
  return { now, harness: aliasHarness ?? "unknown", aliasHarness };
}
