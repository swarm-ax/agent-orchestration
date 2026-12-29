// `_board_conversations` of `orch_board.py` and `_board_conversation_lines` of
// `orch_board_display.py`.
import { join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { CAP, more, shown } from "../../supervision/text.ts";
import { seconds, stateKind, type Plan, type Row, type StatePrefixes } from "./board-plans.ts";
import { isMap, own } from "./listing.ts";
import { readJson } from "./read.ts";
import { absent } from "./sandbox.ts";
import { STATE } from "./state.ts";

const CONVERSATION_STATE_NOTE =
  "conversation state unreadable; restore it and rerun tick --snapshot";

const OFFSET = pythonRegex(String.raw`(?:Z|[+-][0-9]{2}:[0-9]{2})\Z`);
const ITEM_ID = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\Z`);
const CONVERSATION_ALERTS = new Set([
  "stalled",
  "failed",
  "interrupted",
  "cancelled",
  "quota",
  "finished-unreported",
  "no-thread",
  "not open",
]);

export type BoardAlert = Record<string, unknown> & {
  plan: string;
  item: string;
  thread: string | null;
  classification: string;
  owning_thread: string | null;
  observed_at: string;
};

export type AlertRead = {
  alerts: BoardAlert[];
  note: string | undefined;
};

function activeConversationItems(
  rows: readonly Row[],
  folded: StatePrefixes | undefined,
): Map<string, Row> {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.id, (counts.get(row.id) ?? 0) + 1);
  const active = new Map<string, Row>();
  for (const row of rows) {
    if (
      row.needs === false &&
      ITEM_ID.test(row.id) &&
      counts.get(row.id) === 1 &&
      stateKind(row.state, folded) === "in-progress"
    ) {
      active.set(row.id, row);
    }
  }
  return active;
}

/** `_board_conversations` over `.conversations.tick.json` without deferring. */
export function readAlerts(
  pdir: string,
  plans: readonly Plan[],
  folded: StatePrefixes | undefined,
): AlertRead {
  const path = join(pdir, STATE);
  if (absent(path)) return { alerts: [], note: undefined };
  try {
    const state = readJson(path);
    const rawAlerts = isMap(state) ? own(state, "alerts") : undefined;
    const observedAt = isMap(state) ? own(state, "observed_at") : undefined;
    if (
      !Array.isArray(rawAlerts) ||
      typeof observedAt !== "string" ||
      !OFFSET.test(observedAt) ||
      seconds(observedAt) === undefined
    ) {
      return { alerts: [], note: CONVERSATION_STATE_NOTE };
    }
    const planBySlug = new Map<string, Plan>();
    const activeByPlan = new Map<string, Map<string, Row>>();
    for (const plan of plans) {
      planBySlug.set(plan.slug, plan);
      activeByPlan.set(plan.slug, activeConversationItems(plan.rows ?? [], folded));
    }
    const records: BoardAlert[] = [];
    for (const alert of rawAlerts) {
      if (!isMap(alert)) return { alerts: [], note: CONVERSATION_STATE_NOTE };
      const plan = own(alert, "plan");
      const item = own(alert, "item");
      const tid = own(alert, "thread");
      const kind = own(alert, "classification");
      if (
        typeof plan !== "string" ||
        typeof item !== "string" ||
        (tid !== null && typeof tid !== "string") ||
        typeof kind !== "string" ||
        !CONVERSATION_ALERTS.has(kind)
      ) {
        return { alerts: [], note: CONVERSATION_STATE_NOTE };
      }
      const ownerPlan = planBySlug.get(plan);
      const row = activeByPlan.get(plan)?.get(item);
      if (ownerPlan === undefined || row === undefined || ownerPlan.held.has(row.id)) continue;
      const threads: readonly (string | null)[] = row.threads.length > 0 ? row.threads : [null];
      if (!threads.includes(tid)) continue;
      const assigned = tid === null ? undefined : row.harnesses[tid];
      const harness = own(alert, "harness");
      if (kind === "not open" && assigned !== harness) continue;
      if (
        assigned !== undefined &&
        assigned !== "" &&
        typeof harness === "string" &&
        harness !== "" &&
        assigned !== harness
      ) {
        continue;
      }
      const normalizedAt = observedAt.endsWith("Z")
        ? `${observedAt.slice(0, -1)}+00:00`
        : observedAt;
      records.push({
        ...(alert as Record<string, unknown>),
        plan,
        item,
        thread: tid,
        classification: kind,
        owning_thread: ownerPlan.owner,
        observed_at: normalizedAt,
      });
    }
    return { alerts: records, note: undefined };
  } catch {
    return { alerts: [], note: CONVERSATION_STATE_NOTE };
  }
}

/** `_board_conversation_lines` for summary mode (and header line + Worker ID for `--full`). */
export function formatAlertLines(
  alerts: readonly BoardAlert[],
  now: number,
  full: boolean,
): string[] {
  const lines: string[] = [];
  const visible = full ? alerts : alerts.slice(0, CAP);
  for (const alert of visible) {
    const rawActivity = alert["last_activity_at"];
    const activity = typeof rawActivity === "string" ? seconds(rawActivity) : undefined;
    const stamp = activity ?? seconds(alert.observed_at) ?? now;
    const age = Math.max(0, Math.floor((now - stamp) / 60));
    const label = activity !== undefined ? "activity" : "observed";
    const plan = full ? alert.plan : shown(alert.plan, 40);
    const rawRecipient = alert.owning_thread ?? "unassigned";
    const recipient = full ? rawRecipient : shown(rawRecipient, 40);
    lines.push(
      `conversation: ${plan}/${alert.item} | ${alert.classification} | ${label} ${age}m ago | recipient ${recipient}`,
    );
    if (full && alert.thread !== null && alert.thread !== "") {
      lines.push(`  Worker ID: ${alert.thread}`);
    }
  }
  if (!full && alerts.length > CAP) {
    lines.push(more(alerts.length - CAP));
  }
  return lines;
}
