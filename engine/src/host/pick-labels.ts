import { cleanRef } from "../projection/clean-ref.ts";
type PlainObject = Record<string, unknown>;
const isRecord = (v: unknown): v is PlainObject =>
  typeof v === "object" && v !== null && !Array.isArray(v);
export function sameIdentity(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!isRecord(left) || !isRecord(right)) return false;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((k) => Object.hasOwn(right, k) && sameIdentity(left[k], right[k]))
  );
}

const PICK_EVENTS = new Set<unknown>(["select", "select-receipt", "dispatch-check", "complete"]);

/** Suffixed PR rows have already passed through classifyOtherItem. Only the
 * explicit issue route can supply additional evidence for an implementer. */
export function distinctIssuePick(row: PlainObject, identity: PlainObject): boolean {
  const { item_id: id, repo_path: path } = identity;
  if (
    !PICK_EVENTS.has(row.event) ||
    identity.kind !== "pr" ||
    typeof id !== "string" ||
    typeof path !== "string"
  )
    return false;
  const base = "github.com/" + path;
  return (
    row.ref === cleanRef("https://" + base + "/issues/" + id) &&
    sameIdentity(row.ref_identity, {
      ...identity,
      kind: "issue",
      proof: { fetch: base, route: "issues" },
    })
  );
}
