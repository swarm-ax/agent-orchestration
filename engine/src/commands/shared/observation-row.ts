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
  "amendment_of amends author_conflict blocking cap_decision disappearing_obligation " +
  "disputed_authorship findings linked_issues obligation obligations parent_conflict " +
  "parent_digest parent_row_id pin pinned ref_shadow result"
).split(" ");

/** Reads a parsed ledger row, or the ordered map a Python-compatible parse gives. */
function fields(value: unknown): (key: string) => unknown {
  if (value instanceof Map) return (key): unknown => value.get(key);
  if (typeof value !== "object" || value === null) return () => undefined;
  const entries = new Map<string, unknown>(Object.entries(value));
  return (key) => entries.get(key);
}

export function observationOnly(row: unknown): boolean {
  const field = fields(row);
  return (
    EVENTS.has(field("event")) &&
    fields(field("ref_identity"))("kind") === "unverified" &&
    CONTROLS.every((key) => field(key) === undefined)
  );
}
