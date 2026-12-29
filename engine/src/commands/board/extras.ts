// The sections `board_cmd` adds to the text report on a host with assets and that are not ported.
// Each one Python could print defers; what passes here leaves only the plan report.
import { dirname, join, resolve } from "node:path";

import { preference } from "../../core/assets.ts";
import type { AssetsView } from "../../host/types.ts";
import { deferNow } from "../selection/types.ts";
import type { Parsed } from "./args.ts";
import { BATCH, seconds } from "./board-plans.ts";
import { quietLedger } from "./extras-ledger.ts";
import { checkPriorityPolicy, validReminderHours, worktreeSummary } from "./extras-worktree.ts";
import { absent, type BoardEnv } from "./sandbox.ts";
import { clock } from "./state.ts";

export { noAlerts } from "./board-alerts.ts";
export { boardFlow } from "./board-flow.ts";
export { makeBoardReconcile } from "./board-reconcile.ts";

/** Board settings the report uses as fixed values, or that add a section: the values it models. */
const BOARD_SETTINGS: readonly (readonly [string, readonly unknown[]])[] = [
  ["stale_hours", [24]],
  ["close_after_days", [2]],
  ["default_repo", []],
  ["reconcile", [false]],
  ["forge_batch_size", [BATCH]],
];

export function requirePortedSections(
  env: BoardEnv,
  args: Parsed,
  assets: AssetsView,
): { advisory: string | undefined; reminderHours: number; priorityEnabled: boolean } {
  // Nudge claims write.
  if (args.flags.has("--nudge")) deferNow("nudge claims need Python");
  const reconcile = args.flags.has("--reconcile");
  for (const [key, allowed] of BOARD_SETTINGS) {
    if (reconcile && key === "forge_batch_size") continue;
    const value = preference(assets.raw, `board.${key}`);
    if (value !== undefined && value !== null && !allowed.includes(value))
      deferNow(`board.${key} needs Python`);
  }
  const assetsFile = resolve(env.cwd, env.assetsPath);
  const dir = dirname(assetsFile);
  // Issue flow, filed priorities and open signals come from the forge cache.
  if (!reconcile && !absent(join(dir, ".forge-states.json"))) deferNow("forge cache needs Python");
  if (args.flags.has("--mine") || reconcile) checkPriorityPolicy(env);
  const advisory = worktreeSummary(env, assets);
  const now = seconds(clock(args, env.env ?? process.env).stamp) ?? deferNow("time needs Python");
  quietLedger(assets.raw, join(dir, "ledger.jsonl"), now, reconcile);
  return {
    advisory,
    reminderHours: validReminderHours(
      assetsFile,
      preference(assets.raw, "board.owner_question_reminder_hours"),
    ),
    priorityEnabled: preference(assets.raw, "priority.enabled") !== false,
  };
}
