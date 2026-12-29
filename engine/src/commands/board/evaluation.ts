import { openPlans } from "../../host/plans.ts";
import {
  activeItems,
  claimKey,
  evaluate,
  type ConversationRow,
  type PlanInput,
} from "../../supervision/entry.ts";
import { deferNow } from "../selection/types.ts";
import type { Parsed } from "./args.ts";
import type { Rows } from "./input.ts";
import { conversation } from "./listing.ts";
import { legacySnapshot, planFile, type BoardEnv } from "./sandbox.ts";
import type { TickHost, Time } from "./state.ts";
import {
  recoveryLines,
  recoveryOptions,
  requireRecoverable,
  usesRecoveryOptions,
} from "./tick-recovery.ts";
import { itemLabel, readTierChanges, tierLines, worktreeSummary } from "./tick-tiers.ts";

const STALL_MINUTES = 60;
// `_batch_tick`: a thread in these classes is no longer at work (`self-assigned` is #498).
const DONE = new Set(["finished-unreported", "self-assigned", "not open", "cancelled"]);

type PlanRecords = Parameters<TickHost["children"]>[0];

/** `_conversation_observations`' plans: the board's reader in tick use, as Python reads both. */
function toPlanInputs(planRecords: PlanRecords, labels: Map<string, string>): PlanInput[] {
  return planRecords.map((plan): PlanInput => ({
    slug: plan.slug,
    owner: plan.owner,
    holds: plan.holds,
    items: (plan.rows ?? []).map((row): PlanInput["items"][number] => {
      // Python names an empty ID in its refresh decision; the shared evaluator drops it.
      if (row.needs === false && row.threads.includes(""))
        deferNow("an empty thread ID needs Python");
      if (!plan.held.has(row.id)) labels.set(`${plan.slug}\0${row.id}`, itemLabel(row.id, row.ref));
      return {
        id: row.id,
        state: row.state,
        needs: row.needs !== false,
        threads: row.threads,
        thread_harnesses: row.harnesses,
        held: plan.held.has(row.id),
      };
    }),
  }));
}

/** `_active_worker_ids`: worker thread IDs from active in-progress items in the plans folder. */
export function activeWorkerIds(
  env: BoardEnv,
  pdir: string,
  names: readonly string[],
  host: TickHost,
): Set<string> {
  const ids = new Set<string>();
  if (!names.some(planFile)) return ids;
  const planRecords =
    openPlans(
      { cwd: env.cwd, assetsPath: env.assetsPath, env: env.env ?? process.env },
      undefined,
      pdir,
      "tick",
    ).plans ?? [];
  const prefixes = host.assets?.board.folded;
  for (const plan of toPlanInputs(planRecords, new Map()))
    for (const item of activeItems(plan, prefixes)) for (const tid of item.threads) ids.add(tid);
  return ids;
}

/**
 * `_batch_tick`: the conversations in progress in the folder's plans, their recovery blocks and
 * what the oracle decides about them. A plan the board's reader cannot take, child health that is
 * not modelled and legacy owners defer. `when.claim` evaluates against
 * the claimed days and rewrites the returned lines, so the run under the lock decides the output.
 */
export function report(
  env: BoardEnv,
  parsed: Parsed,
  pdir: string,
  names: readonly string[],
  input: Rows,
  when: Time,
  host: TickHost,
  beforeTierActions?: (hasStalled: boolean) => void,
  itemLabels: Map<string, string> = new Map(),
): string[] {
  const { threads, notes: validationNotes } = conversation(input.rows());
  const notes = [...(input.notes ?? []), ...validationNotes];
  const listing = notes.length > 0 && input.listing.coverage === "open" ? {} : input.listing;
  const planned = names.some(planFile);
  if (planned && names.some(legacySnapshot)) deferNow("legacy thread snapshots need Python");
  const rawMine = parsed.flags.get("--mine");
  const mine = typeof rawMine === "string" ? rawMine : undefined;
  const planRecords = planned
    ? (openPlans(
        { cwd: env.cwd, assetsPath: env.assetsPath, env: env.env ?? process.env },
        undefined,
        pdir,
        "tick",
      ).plans ?? [])
    : [];
  const health = host.children(planRecords, mine, when.stamp);
  const plans = toPlanInputs(planRecords, itemLabels);
  const full = parsed.flags.has("--full");
  const ids = new Set(threads.map((row) => (row as { id: string }).id));
  const lines: string[] = [];
  let advisory: string | undefined;
  let changes: ReturnType<typeof readTierChanges> | undefined;
  let recOpts: ReturnType<typeof recoveryOptions> | undefined;
  const getRecoveryOptions = () => (recOpts ??= recoveryOptions(env, parsed));
  when.claim = (claimed) => {
    const found = evaluate({
      now: when.stamp,
      day: when.day,
      plans,
      threads: threads as unknown as ConversationRow[],
      listing,
      claimed,
      mine: mine ?? null,
      full,
      stall: { minutes: STALL_MINUTES },
      advice: health.action,
      ...(host.assets === undefined ? {} : { statePrefixes: host.assets.board.folded }),
    });
    const kinds = new Map<string, number>();
    for (const { classification } of found.observations)
      kinds.set(classification, (kinds.get(classification) ?? 0) + 1);
    const counts = [...kinds]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([kind, count]) => `${count} ${kind}`);
    const needsOpts = found.selected.some(
      ({ assignments }) => assignments[0] !== undefined && usesRecoveryOptions(assignments[0]),
    );
    const opts = needsOpts ? getRecoveryOptions() : {};
    while (lines.length > 0) lines.pop();
    lines.push(
      "conversations: " + (counts.length > 0 ? counts.join(", ") : "no in-progress items"),
      ...notes.map((note) => "note: " + note),
      ...recoveryLines(pdir, found.selected, found.alerts, claimed, when.day, full, mine, opts),
      ...health.lines,
      ...(advisory === undefined ? [] : ["note: " + advisory]),
      ...(changes === undefined ? [] : tierLines(changes, found.decisions.join("; "), full)),
    );
    const stalled = found.alerts.some(
      (alert) =>
        (mine === undefined || alert.owning_thread === mine) &&
        alert.classification === "stalled" &&
        (Object.hasOwn(claimed, claimKey(alert)) ? claimed[claimKey(alert)] : undefined) !==
          when.day,
    );
    const active = new Set(
      found.observations.flatMap((row) =>
        row.thread !== null && ids.has(row.thread) && !DONE.has(row.classification)
          ? [row.thread]
          : [],
      ),
    );
    return { days: found.days, alerts: found.alerts, stalled, active, selected: found.selected };
  };
  // Validate every alert and read tier changes before the claim lock.
  const first = when.claim({});
  const scopedAlerts =
    mine === undefined
      ? first.alerts
      : first.alerts.filter((alert) => alert.owning_thread === mine);
  const opts = scopedAlerts.some(usesRecoveryOptions) ? getRecoveryOptions() : {};
  requireRecoverable(scopedAlerts, pdir, opts);
  beforeTierActions?.(scopedAlerts.some((alert) => alert.classification === "stalled"));
  changes = readTierChanges(env, host, first.active);
  advisory = worktreeSummary(env, host);
  return lines;
}
