import type { Row } from "./ledger.ts";

const COMMON = ["event", "repo", "ts"] as const;
const ITEM = ["ref", "issue", "severity", "risk", "effort", "thread"] as const;
const OCCURRENCE = [...ITEM, "category", "component", "unlinked"] as const;
const DISPATCH = [
  ...ITEM,
  "needs_owner",
  "hold_dedupe_minutes",
  "reservation_state",
  "signature",
  "expires_at",
] as const;
const CLUSTER_KEYS = [
  "event",
  "signature",
  "repo",
  "ref",
  "run_id",
  "ts",
  "idempotency_key",
  "skill_version",
] as const;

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
 * Port of `orch_retro_report._report_entries`.
 * Filters an iterable of `[pos, row]` ledger entries for the retro report snapshot,
 * preserving original positions and optionally collecting cluster rows into `sink`.
 */
export function* reportEntries(
  entries: Iterable<readonly [number, Row]>,
  options: { full: boolean; sink?: Record<string, unknown>[] },
): Generator<readonly [number, Record<string, unknown>]> {
  for (const [pos, row] of entries) {
    const event = row.event;
    const signedFriction = event === "friction" && Boolean(row.signature);
    if (options.sink !== undefined && (event === "select" || signedFriction)) {
      options.sink.push(pick(row, CLUSTER_KEYS));
    }
    if (
      (event !== "gate" && typeof event === "string" && REPO_OPTIONAL_EVENTS.has(event)) ||
      signedFriction
    ) {
      continue;
    }
    const base = typeof event === "string" ? (FIELDS[event] ?? []) : [];
    const fields = options.full && event === "friction" ? [...base, "note", "error_excerpt"] : base;
    yield [pos, pick(row, [...COMMON, ...fields])];
  }
}
