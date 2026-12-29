// Which ledger rows no landing check can act on, so that the gate need not decode them. A row is
// skipped only when its ref is a plain spelling of another item number and no other field can
// reach the subject; anything in doubt stays. Skipped rows stay in the ledger snapshot.
import { isAscii, isPrintable } from "../../commands-dispatch/pycompat.ts";
import { pythonRegex } from "../../parity/regex.ts";
import type { Row } from "../review/projection.ts";
import { disjointLedgerRow, reviewOnlyForgeRef } from "./complex-ref.ts";
import * as ld from "./entry.ts";
import * as f from "./forge/entry.ts";

// `cleanRef` cuts a key at 64 characters, so only a shorter ref is sure to differ by its number.
const OTHER_ITEM = pythonRegex(
  String.raw`^(?:#|PR-|[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+){0,2}#|https:-github\.com-[A-Za-z0-9_.-]+-(?:pull|issues)-)([1-9][0-9]*)\Z`,
);
const CANONICAL = pythonRegex(String.raw`^[1-9][0-9]*\Z`);
const PARENTS = ["amendment_of", "amends", "parent_digest", "parent_row_id", "parent_conflict"];
const IDENTITY = ["claim", "local_id", "item_id"];

/** A plain spelling of an item that neither is `number` nor holds it outside its own number. */
function otherItem(ref: string, number: string): boolean {
  const match = OTHER_ITEM.exec(ref);
  if (match === null) return false;
  const other = String(match[1]);
  return other !== number && !ref.slice(0, ref.length - other.length).includes(number);
}

/** True for the value of an identity field that can neither name `number` nor be unreadable. */
function silent(value: f.PyJson | undefined, number: string): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== "string" || value.includes(number) || value.includes("%")) return false;
  return isAscii(value) && isPrintable(value);
}

function unlinked(row: f.PyObject): boolean {
  if (PARENTS.some((key) => row.has(key))) return false;
  const links = row.get("linked_issues");
  return links === undefined || (f.isList(links) && links.length === 0);
}

// `subjectFields` runs after `namesNothing`, so a field that is not a string is absent or null.
const text = (value: f.PyJson | undefined): string => (typeof value === "string" ? value : "");

function subjectFields(row: f.PyObject, ref: string): Row {
  const lite: Record<string, unknown> = { event: row.get("event"), ref };
  const id = row.get("ref_identity");
  if (f.isDict(id))
    lite["ref_identity"] = {
      claim: text(id.get("claim")),
      local_id: text(id.get("local_id")),
      item_id: text(id.get("item_id")),
    };
  return lite;
}

function namesNothing(id: f.PyJson | undefined, number: string): boolean {
  if (id === undefined || id === null) return true;
  return f.isDict(id) && IDENTITY.every((key) => silent(id.get(key), number));
}

/** The pre-filter of one landing: `entryCheck` and the gate's other row checks ignore these rows. */
export function foreignRows(
  a: Record<string, unknown>,
  p: ld.LandingPolicy,
  issues: readonly string[],
): (row: f.PyObject) => boolean {
  const raw = reviewOnlyForgeRef(a, p.ref);
  const subject = raw === undefined ? p : Object.assign({}, p, { ref: raw });
  const base = ld.optStr(a, "base")?.toLowerCase() ?? "";
  const number = ld.parseForgeItem(subject.ref)?.itemId;
  if (
    number === undefined ||
    !CANONICAL.test(number) ||
    Math.max(subject.ref.length, p.ref.length) >= 64 || // a cut key can end in another number
    p.repo === null ||
    p.legacyItem ||
    ld.optStr(a, "plan_ref") !== undefined ||
    base.length !== 40
  )
    return () => false;
  const links = issues.length ? issues : a["_linked_issues"];
  const seen = new Map<string, boolean>();
  const disjoint = (row: f.PyObject, ref: string): boolean => {
    const id = row.get("ref_identity");
    // Every part is printable text, so a newline separates them.
    const key = f.isDict(id)
      ? [ref, ...IDENTITY.map((name) => text(id.get(name)))].join("\n")
      : ref;
    const answer =
      seen.get(key) ?? disjointLedgerRow(subjectFields(row, ref), subject, links, base);
    seen.set(key, answer);
    return answer;
  };
  return (row) => {
    const [event, ref, repo] = [row.get("event"), row.get("ref"), row.get("repo")];
    if (typeof event !== "string" || event === "identity-correction") return false;
    if (typeof ref !== "string" || typeof repo !== "string" || ref.length >= 64) return false;
    if (!otherItem(ref, number) || !unlinked(row) || !namesNothing(row.get("ref_identity"), number))
      return false;
    // A commit on the target base makes an unrelated local label a candidate plan.
    const own = row.get("base");
    if (
      (event === "implementation" || event === "review-round") &&
      typeof own === "string" &&
      own.toLowerCase() === base
    )
      return false;
    const name = ld.aliasRepo(repo, p.aliases);
    if (name === null || !p.names.has(name)) return true;
    // Same repository: a spelling that is not plain holds the gate unless it is provably disjoint.
    return ld.prNum(ref) !== null || ld.isPlainRef(ref) || disjoint(row, ref);
  };
}
