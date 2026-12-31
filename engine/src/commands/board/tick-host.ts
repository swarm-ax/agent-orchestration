// What `tick_cmd` reads before the batch tick decides anything: the caller, the assets and the
// repository policy (`_tick_options`, `_board_options`, `_quality_claim_ledger`). Options this port
// does not model defer; `tick-tiers.ts` holds what the tier actions and a worktree note would read.
import { dirname, resolve } from "node:path";

import { preference } from "../../core/assets.ts";
import { openAssets } from "../../host/assets.ts";
import { utf8Io } from "../../host/text.ts";
import { deferNow } from "../selection/types.ts";
import { THREAD_ID_MAX, type Parsed } from "./args.ts";
import { boundChildHealth } from "./health.ts";
import { absent, type BoardEnv } from "./sandbox.ts";
import { checkTickCaller, type TickHost } from "./state.ts";
import { tickPolicy, tickPreferences } from "./tick-policy.ts";

// Policy fields that override what the batch tick reads.
const OVERRIDES = ["Tick", "Ledger", "Worktrees"];
// Preferences whose values this port does not read as Python does (an int and a float look alike).
const UNMODELLED = ["tick.stall_minutes", "tick.stall_minutes_by_work_type", "worktrees"];

export { tickClock } from "./tick-clock.ts";
export { TickPolicyReadError, tickScope } from "./tick-policy.ts";

export type TickOptions = TickHost & { nudgeZone: string };

/** `tick_cmd` up to `_batch_tick`: the caller's variables, then the assets and the policy. */
export function tickHost(env: BoardEnv, parsed: Parsed): TickOptions {
  const vars = env.env ?? process.env;
  utf8Io(vars);
  checkTickCaller(vars, parsed);
  const path = resolve(env.cwd, env.assetsPath);
  const input = { cwd: env.cwd, assetsPath: env.assetsPath, env: vars };
  const assets = absent(path) ? undefined : openAssets(input);
  const policy = tickPolicy(env, parsed);
  const pref = (key: string) => (assets === undefined ? undefined : preference(assets.raw, key));
  const limit = assets?.board.threadIdMax;
  if (limit !== undefined && limit !== THREAD_ID_MAX)
    deferNow("board.thread_id_max_chars is not the default");
  if (UNMODELLED.some((key) => pref(key) !== undefined))
    deferNow("tick or worktree preferences need Python");
  if (OVERRIDES.some((field) => policy.fields.has(field)))
    deferNow("repository policy overrides tick options");
  const preferences = tickPreferences(policy, pref, vars);
  const check = boundChildHealth(env, assets, policy, parsed.flags.has("--full"));
  return {
    assets,
    children: (records, mine, now) => check(records, mine, assets?.board.folded, now),
    dir: dirname(path),
    quality: pref("ledger.usage_enabled") === true,
    flagFast: preferences.flagFast,
    nudgeZone: preferences.nudgeZone,
  };
}
