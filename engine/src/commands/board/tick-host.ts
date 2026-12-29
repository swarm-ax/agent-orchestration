// What `tick_cmd` reads before the batch tick decides anything: the caller, the assets and the
// repository policy (`_tick_options`, `_board_options`, `_quality_claim_ledger`). Options this port
// does not model defer; `tick-tiers.ts` holds what the tier actions and a worktree note would read.
import { dirname, resolve } from "node:path";

import { preference } from "../../core/assets.ts";
import { openAssets } from "../../host/assets.ts";
import { utf8Io } from "../../host/text.ts";
import { deferNow } from "../selection/types.ts";
import { THREAD_ID_MAX, type Parsed } from "./args.ts";
import { checkoutPolicy } from "./child-health.ts";
import { boundChildHealth } from "./health.ts";
import { absent, type BoardEnv } from "./sandbox.ts";
import { checkCaller, SKILL_DIR_ENV, type TickHost } from "./state.ts";

// The engine's launcher and router read these, git reads `GIT_EDITOR` only to edit, and the native
// binary carries its build stamps (`AO_BUILD_*`) as variables; Python's tick reads none of them.
const LAUNCHER = new Set([
  "GIT_EDITOR",
  "AO_ENGINE",
  "AO_ENGINE_DIR",
  "AO_ENGINE_RECORD",
  "AO_ENGINE_SHADOW",
  "AO_NATIVE",
  "AO_PYTHON_CLI",
  SKILL_DIR_ENV,
  "AO_BIN_CACHE_DIR",
  "AO_BIN_PATH",
  "AO_OFFLINE",
  "AO_NO_DAEMON",
  "AO_LEDGER_CACHE",
  "AO_BUILD_ENGINE_VERSION",
  "AO_BUILD_SOURCE_TREE",
]);
// Policy fields that override what the batch tick reads.
const OVERRIDES = ["Tick", "Board", "Usage", "Ledger", "Worktrees"];
// Preferences whose values this port does not read as Python does (an int and a float look alike).
const UNMODELLED = ["tick.stall_minutes", "tick.stall_minutes_by_work_type", "worktrees"];

/** `tick_cmd` up to `_batch_tick`: the caller's variables, then the assets and the policy. */
export function tickHost(env: BoardEnv, parsed: Parsed): TickHost {
  const vars = env.env ?? process.env;
  utf8Io(vars);
  checkCaller(
    Object.fromEntries(Object.entries(vars).filter(([name]) => !LAUNCHER.has(name))),
    parsed,
  );
  const path = resolve(env.cwd, env.assetsPath);
  const input = { cwd: env.cwd, assetsPath: env.assetsPath, env: vars };
  const assets = absent(path) ? undefined : openAssets(input);
  const pref = (key: string) => (assets === undefined ? undefined : preference(assets.raw, key));
  const limit = assets?.board.threadIdMax;
  if (limit !== undefined && limit !== THREAD_ID_MAX)
    deferNow("board.thread_id_max_chars is not the default");
  if (UNMODELLED.some((key) => pref(key) !== undefined))
    deferNow("tick or worktree preferences need Python");
  const zone = pref("board.nudge_timezone");
  if (zone !== undefined && zone !== "UTC") deferNow("board.nudge_timezone needs Python");
  const policy = checkoutPolicy(env.cwd, env.env);
  if (OVERRIDES.some((field) => policy.fields.has(field)))
    deferNow("repository policy overrides tick options");
  const check = boundChildHealth(env, assets, policy, parsed.flags.has("--full"));
  return {
    assets,
    children: (records, mine, now) => check(records, mine, assets?.board.folded, now),
    dir: dirname(path),
    quality: pref("ledger.usage_enabled") === true,
    flagFast: pref("usage.flag_unapproved_fast") !== false,
  };
}
