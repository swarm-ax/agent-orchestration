import { truthy, type Row } from "./ledger.ts";

const COMMON: readonly string[] = ["event", "repo", "ts"];
const ITEM: readonly string[] = ["ref", "issue", "severity", "risk", "effort", "thread"];
const OCCURRENCE: readonly string[] = [...ITEM, "category", "component", "unlinked"];
const DISPATCH: readonly string[] = [
  ...ITEM,
  "needs_owner",
  "hold_dedupe_minutes",
  "reservation_state",
  "signature",
  "expires_at",
];
const CLUSTER_KEYS: readonly string[] = [
  "event",
  "signature",
  "repo",
  "ref",
  "run_id",
  "ts",
  "idempotency_key",
  "skill_version",
];

const FIELDS: Readonly<Record<string, readonly string[]>> = {
  select: [...ITEM, "role"],
  complete: [...OCCURRENCE, "role", "select_missing", "outcome", "failure_class"],
  friction: OCCURRENCE,
  failure: OCCURRENCE,
  filing: [...ITEM, "rows", "released", "cap_exempt"],
  retro: ["phase", "claim", "deferred"],
  "retro-upstream": ITEM,
  "review-round": [...ITEM, "run_id", "delta_from"],
  escalate: ITEM,
  gate: [...ITEM, "gate", "reason", "component"],
  dispatch: DISPATCH,
  "dispatch-hold": DISPATCH,
  "dispatch-exempt": DISPATCH,
};

const REPO_OPTIONAL_EVENTS = new Set([
  "gate",
  "usage",
  "quota-sample",
  "runtime-evidence",
  "capacity",
  "identity-correction",
  "stalled-tick",
  "board-nudge",
]);

function pick(row: Row, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (Object.hasOwn(row, key)) out[key] = row[key];
  }
  return out;
}

/**
 * Port of one step of `orch_retro_report._report_entries`: the slimmed entry the retro report
 * snapshot keeps for a `[pos, row]` ledger entry, or `null` when it drops the row. Cluster rows are
 * collected into `sink`. Per entry, so the caller owns the loop: scriptc lowers for...of over an
 * `Iterable` of pairs as a Map iterator (scriptc#5798).
 */
export function reportEntry(
  pos: number,
  row: Row,
  options: { full: boolean; sink?: Record<string, unknown>[] },
): readonly [number, Record<string, unknown>] | null {
  const event = row.event;
  const signedFriction = event === "friction" && truthy(row.signature);
  if (options.sink !== undefined && (event === "select" || signedFriction)) {
    options.sink.push(pick(row, CLUSTER_KEYS));
  }
  if (
    (event !== "gate" && typeof event === "string" && REPO_OPTIONAL_EVENTS.has(event)) ||
    signedFriction
  ) {
    return null;
  }
  const base = typeof event === "string" ? (FIELDS[event] ?? []) : [];
  const fields = options.full && event === "friction" ? [...base, "note", "error_excerpt"] : base;
  return [pos, pick(row, [...COMMON, ...fields])];
}
