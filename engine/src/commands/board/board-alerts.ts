// `_board_conversations` of `orch_board.py` and `_board_conversation_lines` of
// `orch_board_display.py`.
import { join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { parseInstant, CAP, more, shown } from "../../supervision/text.ts";
import { deferNow, deferralReason } from "../selection/types.ts";
import {
  harnessesOf,
  seconds,
  stateKind,
  type Plan,
  type Row,
  type StatePrefixes,
} from "./board-plans.ts";
import { isMap, own } from "./listing.ts";
import { readJson } from "./read.ts";
import { absent } from "./sandbox.ts";
import { STATE } from "./state.ts";

const CONVERSATION_STATE_NOTE =
  "conversation state unreadable; restore it and rerun tick --snapshot";

const OFFSET = pythonRegex(String.raw`\S(?:Z|[+-][0-9]{2}(?::?[0-9]{2})?)\Z`);
const STANDARD_SEP = pythonRegex(String.raw`^[0-9]{4}(?:-[0-9]{2}-[0-9]{2}|[0-9]{4})[Tt ]`);
const VALID_YEAR = pythonRegex(String.raw`^[0-9]{4}-`);

function hasNonAscii(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 0x7f) return true;
  }
  return false;
}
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

const CORRUPT: AlertRead = { alerts: [], note: CONVERSATION_STATE_NOTE };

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

function normalizeObservedAt(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (value.startsWith("0000")) return undefined;
  if (hasNonAscii(value)) deferNow("observed_at form needs Python");
  const parsed = parseInstant(value);
  if (parsed === undefined || !parsed.offset) return undefined;
  if (!VALID_YEAR.test(parsed.iso)) return undefined;
  if (!STANDARD_SEP.test(value)) deferNow("observed_at form needs Python");
  if (!OFFSET.test(value)) deferNow("observed_at form needs Python");
  return parsed.iso;
}

function parseAlertFields(alert: unknown):
  | {
      raw: Record<string, unknown>;
      plan: string;
      item: string;
      tid: string | null;
      kind: string;
    }
  | undefined {
  if (!isMap(alert)) return undefined;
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
    return undefined;
  }
  const raw = alert as Record<string, unknown>;
  if (Object.keys(raw).some((key) => String(Number(key)) === key)) {
    deferNow("alert key order needs Python");
  }
  return { raw, plan, item, tid, kind };
}

function harnessMatches(kind: string, assigned: string | undefined, harness: unknown): boolean {
  if (kind === "not open" && (assigned ?? null) !== (harness ?? null)) return false;
  return (
    assigned === undefined ||
    assigned === "" ||
    typeof harness !== "string" ||
    harness === "" ||
    assigned === harness
  );
}

function matchAlertRecord(
  alert: unknown,
  normalizedAt: string,
  planBySlug: ReadonlyMap<string, Plan>,
  activeByPlan: ReadonlyMap<string, ReadonlyMap<string, Row>>,
): { kind: "ok"; record: BoardAlert | undefined } | { kind: "corrupt" } {
  const fields = parseAlertFields(alert);
  if (fields === undefined) return { kind: "corrupt" };
  const ownerPlan = planBySlug.get(fields.plan);
  const row = activeByPlan.get(fields.plan)?.get(fields.item);
  if (ownerPlan === undefined || row === undefined || ownerPlan.held.has(row.id)) {
    return { kind: "ok", record: undefined };
  }
  const threadMatches =
    fields.tid === null ? row.threads.length === 0 : row.threads.includes(fields.tid);
  if (!threadMatches) return { kind: "ok", record: undefined };
  const harnesses =
    fields.tid === null
      ? undefined
      : row.harnessesRaw !== undefined
        ? harnessesOf(row.harnessesRaw, row.threads)
        : row.harnesses;
  const assigned = fields.tid === null ? undefined : harnesses?.[fields.tid];
  if (!harnessMatches(fields.kind, assigned, own(fields.raw, "harness"))) {
    return { kind: "ok", record: undefined };
  }
  return {
    kind: "ok",
    record: {
      ...fields.raw,
      plan: fields.plan,
      item: fields.item,
      thread: fields.tid,
      classification: fields.kind,
      owning_thread: ownerPlan.owner,
      observed_at: normalizedAt,
    },
  };
}

/** `_board_conversations` over `.conversations.tick.json` without swallowing Deferral. */
export function readAlerts(
  pdir: string,
  plans: readonly Plan[],
  folded: StatePrefixes | undefined,
): AlertRead {
  const path = join(pdir, STATE);
  if (absent(path)) return { alerts: [], note: undefined };
  let state: unknown;
  try {
    state = readJson(path);
  } catch (error) {
    if (deferralReason(error) !== undefined) throw error;
    return CORRUPT;
  }
  const rawAlerts = isMap(state) ? own(state, "alerts") : undefined;
  const normalizedAt = isMap(state) ? normalizeObservedAt(own(state, "observed_at")) : undefined;
  if (!Array.isArray(rawAlerts) || normalizedAt === undefined) return CORRUPT;

  const planBySlug = new Map<string, Plan>();
  const activeByPlan = new Map<string, Map<string, Row>>();
  for (const plan of plans) {
    planBySlug.set(plan.slug, plan);
    activeByPlan.set(plan.slug, activeConversationItems(plan.rows ?? [], folded));
  }
  const records: BoardAlert[] = [];
  for (const alert of rawAlerts) {
    const matched = matchAlertRecord(alert, normalizedAt, planBySlug, activeByPlan);
    if (matched.kind === "corrupt") return CORRUPT;
    if (matched.record !== undefined) records.push(matched.record);
  }
  return { alerts: records, note: undefined };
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
