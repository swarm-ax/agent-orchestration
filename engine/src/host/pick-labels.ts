import { pythonRegex } from "../parity/regex.ts";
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
const SUFFIX = pythonRegex(String.raw`^[a-zA-Z0-9_.-]+\Z`);

/** A suffixed task label or the issue route cannot spend this PR's budget. Keep the
 * uncertainty if any rounds exist, since they can make identity evidence controlling. */
export function distinctPick(
  row: PlainObject,
  subject: { ref: string; identity: PlainObject },
): boolean {
  const { ref, identity } = subject;
  const { item_id: id, repo_path: path } = identity;
  const label = row.ref;
  if (
    !PICK_EVENTS.has(row.event) ||
    identity.kind !== "pr" ||
    typeof id !== "string" ||
    typeof path !== "string" ||
    typeof label !== "string"
  )
    return false;
  const fact = row.ref_identity;
  if (!isRecord(fact)) return false;
  if (row.ref_shadow !== undefined) return false;
  const base = "github.com/" + path;
  if (label === cleanRef("https://" + base + "/issues/" + id))
    return sameIdentity(fact, {
      ...identity,
      kind: "issue",
      proof: { fetch: base, route: "issues" },
    });
  const item = fact.item_id;
  if (
    typeof item !== "string" ||
    !item.startsWith(id + "-") ||
    !SUFFIX.test(item.slice(id.length + 1))
  )
    return false;
  const raw = ref + item.slice(id.length);
  return (
    (label === raw || label === cleanRef(raw)) && sameIdentity(fact, { ...identity, item_id: item })
  );
}
