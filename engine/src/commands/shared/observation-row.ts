// A row that only records what was observed, under an identity no one proved. It is not a review and
// spends nothing, so no admission reads it: it cannot put the round count in doubt, and a defer on it
// would reach a Python hold whose `correct-identity` command cannot clear it (#908).
const EVENTS = new Set<unknown>(
  "board-nudge failure filing friction report retro-upstream runtime-evidence stalled-tick".split(
    " ",
  ),
);
/** Any of these makes a row decide something, so it is read like every other row. */
const CONTROLS = (
  "amendment_of amends approval author_conflict authorized_exception blocking candidate_parent " +
  "candidate_sha256 cap_decision carb_decision charge_v1 decision disappearing_obligation " +
  "disputed_authorship findings invalidates linked_issues moved_from obligation obligations " +
  "parent_conflict parent_digest parent_row_id pin pinned ref_shadow rehomed_from result " +
  "supersedes waiver base head old_base old_head delta_from"
).split(" ");

/** Reads a parsed ledger row, or the ordered map a Python-compatible parse gives. */
function fields(value: unknown): (key: string) => unknown {
  if (value instanceof Map) return (key): unknown => value.get(key);
  if (typeof value !== "object" || value === null) return () => undefined;
  const entries = new Map<string, unknown>(Object.entries(value));
  return (key) => entries.get(key);
}

const IDENTITY_KEYS = "claim item_id item_kind kind version".split(" ");
const ITEM_KINDS = new Set<unknown>(["pr", "issue", "unknown"]);

/** The version 1 `unverified` identity as it is written. Any other shape is read like every row. */
function unproven(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const keys: unknown[] = Array.from(value instanceof Map ? value.keys() : Object.keys(value));
  const id = fields(value);
  return (
    keys.length === IDENTITY_KEYS.length &&
    IDENTITY_KEYS.every((key) => keys.includes(key)) &&
    id("version") === 1 &&
    id("kind") === "unverified" &&
    ITEM_KINDS.has(id("item_kind")) &&
    typeof id("item_id") === "string" &&
    typeof id("claim") === "string"
  );
}

export function observationOnly(row: unknown): boolean {
  const field = fields(row);
  return (
    EVENTS.has(field("event")) &&
    unproven(field("ref_identity")) &&
    CONTROLS.every((key) => field(key) === undefined)
  );
}
