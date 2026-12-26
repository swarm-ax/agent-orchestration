// A negative identity result only relaxes preflight. The full ledger still feeds every reader.
import { classifyOtherItem } from "../../host/other-identity.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { ledgerRefKey } from "../review/ledger-fields.ts";
import type { Row } from "../review/projection.ts";
import * as ld from "./entry.ts";
export { defer } from "../review/node-round-helpers.ts";

const TARGET = pythonRegex(String.raw`^github\.com/([a-z0-9-]+/[a-z0-9_.-]+)#([1-9][0-9]*)\Z`);
const DIGITS = pythonRegex(String.raw`^[0-9]+\Z`);
const ROUTE = pythonRegex(
  String.raw`(?:/(?:pull-requests|pulls?|merge_requests|issues)/|-(?:pull-requests|pulls?|merge_requests|issues)-)`,
  "i",
);
const PICKS = new Set<unknown>(
  "select select-floor select-receipt dispatch-check dispatch implementation complete self-review failure escalate".split(
    " ",
  ),
);
const CONTROLS = ["pin", "pinned", "disputed_authorship", "author_conflict", "cap_decision"];

function prIdentity(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && "kind" in value && value.kind === "pr";
}

function consistentLabel(r: Row, id: unknown, path: string, number: string): boolean {
  if (typeof id !== "string") return false;
  // The shared classifier checks both cut and uncut nonnumeric spellings itself.
  if (!DIGITS.test(id)) return true;
  if (id === number || r.ref_shadow !== undefined || typeof r.ref !== "string") return false;
  const canonical = "github.com/" + path + "#" + id;
  return (r.ref === canonical || r.ref === cleanRef(canonical)) && !ROUTE.test(r.ref);
}

// classifyOtherItem also recognizes local, unverified and foreign histories. Landing only
// consumes its same-project PR proofs. For numeric IDs require the exact raw or ledger
// spelling as well: a different stored number alone cannot disprove a route witness.
export function unrelatedPick(r: Row, p: ld.LandingPolicy, linked: unknown): boolean {
  if (p.repo === null || r.repo !== p.repo || p.legacyItem || !PICKS.has(r.event)) return false;
  if (linked !== undefined && (!Array.isArray(linked) || linked.length !== 0)) return false;
  if (r.linked_issues !== undefined || CONTROLS.some((field) => Boolean(r[field]))) return false;
  const match = TARGET.exec(p.ref);
  const path = match?.[1];
  const number = match?.[2];
  const held = r.ref_identity;
  if (path === undefined || number === undefined || !prIdentity(held) || held.repo_path !== path)
    return false;
  if (!consistentLabel(r, held.item_id, path, number)) return false;
  return (
    classifyOtherItem(r, {
      repo: p.repo,
      ref: p.ref,
      path,
      number,
      remotes: undefined,
      fold: (name) => name,
      isForeign: () => false,
      isDeclared: () => true,
    }) === false
  );
}

type Ns = Record<string, unknown>;
type Str = string | null;
const FK = "-pull- -pulls- -pull-requests- -merge-requests- -issues-".split(" ");
const badCh = (c: number) => c <= 32 || c === 35 || c === 46 || c === 47 || c === 58 || c === 95;
export function prNum(v: unknown): Str {
  if (typeof v !== "string" || v.length >= 64) return null;
  const [l, s1] = [v.toLowerCase(), v.startsWith("#") ? 1 : 0];
  const t = v.slice(l.length > 3 && l.startsWith("pr") && "-_# ".includes(l.charAt(2)) ? 3 : s1);
  for (let i = 0; i < t.length; i += 1)
    if (t.charCodeAt(i) < 48 || t.charCodeAt(i) > 57) return null;
  let z = 0;
  while (z < t.length - 1 && t.charCodeAt(z) === 48) z += 1;
  return t.length === 0 ? null : t.slice(z);
}
export function isPlainRef(v: unknown): boolean {
  if (typeof v !== "string" || v === "" || v === "item" || ledgerRefKey(v) !== v) return false;
  for (let i = 0; i < v.length; i += 1) if (badCh(v.charCodeAt(i))) return false;
  const lo = `-${v.toLowerCase()}`;
  if (v.length >= 64 || lo.startsWith("-pr--")) return false;
  for (const k of FK) if (lo.includes(k)) return false;
  return true;
}
const exactTarget = (a: Ns, r: string) => a["target"] === r && ld.parseForgeItem(r) !== undefined;
export const badRef = (a: Ns, r: string): boolean =>
  (!exactTarget(a, r) && prNum(r) === null && !isPlainRef(r)) || (ld.optStr(a, "ref") ?? r) !== r;
