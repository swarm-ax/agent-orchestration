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
import type { BoardEnv } from "./sandbox.ts";
import { clock } from "./state.ts";

export { boardBacklog, savingBacklog } from "./board-backlog.ts";
export { publishBoard, publishError } from "./board-publish.ts";
export { withProposal } from "./board-proposal.ts";
export { formatAlertLines, readAlerts } from "./board-alerts.ts";
export { boardFlow } from "./board-flow.ts";
export { makeBoardReconcile } from "./board-reconcile.ts";
export {
  boardNudges,
  formatNudgeLines,
  NUDGE_STATE,
  nudgeCandidates,
  nudgeDay,
  nudgeDecisionPart,
  preflightBoardNudgeState,
} from "./nudge.ts";
export { clock } from "./state.ts";

/** Board settings the report uses as fixed values, or that add a section: the values it models. */
const BOARD_SETTINGS: readonly (readonly [string, readonly unknown[]])[] = [
  ["stale_hours", [24]],
  ["close_after_days", [2]],
  ["default_repo", []],
  ["reconcile", [false, true]],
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
  reconcilePreference: boolean;
  reconcileRanking: boolean;
} {
  const reconcilePreference = preference(assets.raw, "board.reconcile") === true;
  const reconcile = reconcilePreference || args.flags.has("--reconcile");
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
  if (args.flags.has("--mine") || (reconcile && !reconcilePreference)) checkPriorityPolicy(env);
  const advisory = worktreeSummary(env, assets);
  const now = seconds(clock(args, env.env ?? process.env).stamp) ?? deferNow("time needs Python");
  const ledger = quietLedger(assets.raw, join(dir, "ledger.jsonl"), now, reconcile);
  return {
    evidence: !reconcile && ledger.evidence,
    reconcileRanking: reconcile && ledger.ranking,
    reconcilePreference,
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
