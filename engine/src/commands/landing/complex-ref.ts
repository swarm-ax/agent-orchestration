// A negative identity result only relaxes preflight. The full ledger still feeds every reader.
import { isAscii, isPrintable } from "../../commands-dispatch/pycompat.ts";
import { classifyOtherItem } from "../../host/other-identity.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { ledgerRefKey } from "../review/ledger-fields.ts";
import type { Row } from "../review/projection.ts";
import * as ld from "./entry.ts";
export { defer } from "../review/node-round-helpers.ts";

const TARGET = pythonRegex(
  String.raw`^github\.com/([A-Za-z0-9-]+/[A-Za-z0-9_.-]+)#([1-9][0-9]*)\Z`,
);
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

const NUMERIC = pythonRegex(String.raw`^[1-9][0-9]*\Z`);
const GH_REPO_PATH = pythonRegex(String.raw`^[a-z0-9-]+/[a-z0-9_.-]+\Z`);
const PARENTS = ["amendment_of", "amends", "parent_digest", "parent_row_id", "parent_conflict"];
const PR_ROUTES = ["pull", "pulls", "pull-requests", "merge_requests"];

export const githubLabel = (ref: unknown): boolean =>
  typeof ref === "string" && ref.toLowerCase().includes("github.com");

// Either witness can name the subject even if the other one is absent or inconsistent.
export function namesSubject(r: Row, ref: string): boolean {
  const match = TARGET.exec(ref);
  const path = match?.[1]?.toLowerCase();
  const number = match?.[2];
  if (path === undefined || number === undefined) return false;
  const id = r.ref_identity;
  if (
    typeof id === "object" &&
    id !== null &&
    "repo_path" in id &&
    "item_id" in id &&
    typeof id.repo_path === "string" &&
    id.repo_path.toLowerCase() === path &&
    id.item_id === number
  )
    return true;
  if (typeof r.ref !== "string") return false;
  const label = r.ref.toLowerCase();
  const canonical = ref.toLowerCase();
  if (label === canonical || label === cleanRef(canonical)) return true;
  const flat = cleanRef(path);
  return PR_ROUTES.some((route) => webLabel(label, flat, route, number));
}

function webLabel(label: string, flat: string | null, route: string, item: string): boolean {
  const suffix = ":-github.com-" + flat + "-" + route + "-" + item;
  return label === "https" + suffix || label === "http" + suffix;
}

function shortRef(ref: unknown): ref is string {
  return (
    typeof ref === "string" &&
    ref.length > 0 &&
    ref.length < 64 &&
    (cleanRef(ref)?.length ?? 64) < 64 &&
    isAscii(ref) &&
    isPrintable(ref) &&
    ref.trim() === ref &&
    !ref.includes("%")
  );
}

function distinctIssues(linked: unknown, item: string): boolean {
  if (linked === undefined) return true;
  if (!Array.isArray(linked)) return false;
  for (const issue of linked) {
    const number = typeof issue === "string" ? TARGET.exec(issue)?.[2] : undefined;
    if (number === undefined || number === item) return false;
  }
  return true;
}

function provedLabel(ref: string, proof: unknown, path: string, item: string): boolean {
  if (typeof proof !== "object" || proof === null || Array.isArray(proof)) return false;
  const { fetch, route, adapter, target } = proof as Ns;
  const size = Object.keys(proof).length;
  const endpoint = "github.com/" + path;
  const canon = endpoint + "#" + item;
  const routed =
    size === 2 && fetch === endpoint && typeof route === "string" && PR_ROUTES.includes(route);
  const label = ref.toLowerCase();
  if (label === canon || label === cleanRef(canon)) {
    const fetched = size === 1 && fetch === endpoint;
    const adapted = size === 2 && adapter === "github" && target === canon;
    return !ROUTE.test(ref) && (fetched || adapted || routed);
  }
  const flatPath = cleanRef(path);
  if (!routed || ROUTE.test("-" + flatPath + "-")) return false;
  return webLabel(label, flatPath, route, item);
}

// A different PR number is conclusive only when neither side is a cut prefix,
// the proof agrees with the entire label and no issue or parent can link them.
export function unrelatedNumericPr(r: Row, p: ld.LandingPolicy, linked: unknown): boolean {
  if (p.repo === null || p.legacyItem || r.repo !== p.repo || !shortRef(p.ref)) return false;
  if (!PICKS.has(r.event) && r.event !== "review-round" && r.event !== "review-cap") return false;
  if (PARENTS.some((key) => Boolean(r[key])) || !shortRef(r.ref)) return false;
  const issues = r.linked_issues;
  if (issues !== undefined && (!Array.isArray(issues) || issues.length !== 0)) return false;
  const match = TARGET.exec(p.ref);
  const path = match?.[1]?.toLowerCase();
  const number = match?.[2];
  if (path === undefined || number === undefined || !GH_REPO_PATH.test(path)) return false;
  return distinctIdentity(r.ref_identity, r.ref, path, number, linked);
}

function distinctIdentity(
  id: unknown,
  ref: string,
  path: string,
  number: string,
  linked: unknown,
): boolean {
  if (
    !prIdentity(id) ||
    Object.keys(id).length !== 6 ||
    typeof id.version !== "number" ||
    id.version !== 1 ||
    id.authority !== "github.com" ||
    id.repo_path !== path
  )
    return false;
  const item = id.item_id;
  return (
    typeof item === "string" &&
    NUMERIC.test(item) &&
    item !== number &&
    distinctIssues(linked, item) &&
    provedLabel(ref, id.proof, path, item)
  );
}

// Fold only the GitHub path of a cut label. Keep the suffix and stored proof exact.
function cutLabel(ref: unknown, path: string): unknown {
  if (typeof ref !== "string" || ref.length !== 64 || !isAscii(ref)) return ref;
  for (const prefix of ["github.com/" + path, cleanRef("github.com/" + path), cleanRef(path)]) {
    if (prefix !== null && ref.toLowerCase().startsWith(prefix + "#"))
      return prefix + ref.slice(prefix.length);
  }
  return ref;
}

export function unrelatedPick(r: Row, p: ld.LandingPolicy, linked: unknown): boolean {
  if (p.repo === null || r.repo !== p.repo || p.legacyItem || !PICKS.has(r.event)) return false;
  if (linked !== undefined && (!Array.isArray(linked) || linked.length !== 0)) return false;
  if (r.linked_issues !== undefined || CONTROLS.some((field) => Boolean(r[field]))) return false;
  const match = TARGET.exec(p.ref);
  const path = match?.[1]?.toLowerCase();
  const number = match?.[2];
  const held = r.ref_identity;
  if (path === undefined || number === undefined || !prIdentity(held) || held.repo_path !== path)
    return false;
  if (typeof held.item_id !== "string" || DIGITS.test(held.item_id)) return false;
  return (
    classifyOtherItem(
      { ...r, ref: cutLabel(r.ref, path) },
      {
        repo: p.repo,
        ref: p.ref,
        path,
        number,
        remotes: undefined,
        fold: (name) => name,
        isForeign: () => false,
        isDeclared: () => true,
      },
    ) === false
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
function matchesRef(value: unknown, ref: string): boolean {
  return (
    value === ref ||
    (typeof value === "string" &&
      TARGET.test(value) &&
      TARGET.test(ref) &&
      value.toLowerCase() === ref.toLowerCase())
  );
}
const exactTarget = (a: Ns, r: string) => a["target"] === r && ld.parseForgeItem(r) !== undefined;
export const badRef = (a: Ns, r: string): boolean =>
  (!exactTarget(a, r) && prNum(r) === null && !isPlainRef(r)) ||
  !matchesRef(ld.optStr(a, "ref") ?? r, r);
