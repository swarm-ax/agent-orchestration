// The sections `board_cmd` adds on a host with assets. One that is not ported and that Python
// could print defers.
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

export { boardBacklog } from "./board-backlog.ts";
export { withProposal } from "./board-proposal.ts";
export { noAlerts } from "./board-alerts.ts";
export { boardFlow } from "./board-flow.ts";
export { makeBoardReconcile } from "./board-reconcile.ts";
export {
  boardNudges,
  formatNudgeLines,
  NUDGE_STATE,
  nudgeCandidates,
  nudgeDay,
  nudgeDecisionPart,
} from "./nudge.ts";
export { clock } from "./state.ts";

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
): {
  advisory: string | undefined;
  reminderHours: number;
  priorityEnabled: boolean;
  evidence: boolean;
  nudgeTimezone: string;
  usageLedgerEnabled: boolean;
} {
  const reconcile = args.flags.has("--reconcile");
  for (const [key, allowed] of BOARD_SETTINGS) {
    if (reconcile && key === "forge_batch_size") continue;
    const value = preference(assets.raw, `board.${key}`);
    if (value !== undefined && value !== null && !allowed.includes(value))
      deferNow(`board.${key} needs Python`);
  }
  const zone = preference(assets.raw, "board.nudge_timezone");
  const nudgeTimezone = typeof zone === "string" ? zone : "UTC";
  const usageLedgerEnabled = preference(assets.raw, "ledger.usage_enabled") === true;
  const assetsFile = resolve(env.cwd, env.assetsPath);
  const dir = dirname(assetsFile);
  // Issue flow, filed priorities and open signals come from the forge cache.
  if (!reconcile && !absent(join(dir, ".forge-states.json"))) deferNow("forge cache needs Python");
  if (args.flags.has("--mine") || reconcile) checkPriorityPolicy(env);
  const advisory = worktreeSummary(env, assets);
  const now = seconds(clock(args, env.env ?? process.env).stamp) ?? deferNow("time needs Python");
  const ledger = quietLedger(assets.raw, join(dir, "ledger.jsonl"), now, reconcile);
  // A reconciliation never ranks: `quietLedger` has deferred on what would show there.
  const evidence = !reconcile && ledger;
  // The `--mine` view writes, and is not ported with a ranking over ledger rows.
  if (evidence && args.flags.has("--mine")) deferNow("backlog ranking needs Python");
  return {
    evidence,
    advisory,
    reminderHours: validReminderHours(
      assetsFile,
      preference(assets.raw, "board.owner_question_reminder_hours"),
    ),
    priorityEnabled: preference(assets.raw, "priority.enabled") !== false,
    nudgeTimezone,
    usageLedgerEnabled,
  };
}
