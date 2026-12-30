// A negative identity result only relaxes preflight. The full ledger still feeds every reader.
import { isAscii, isPrintable } from "../../commands-dispatch/pycompat.ts";
import { preference } from "../../core/assets.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import * as rev from "../review/entry.ts";
import { ledgerRefKey } from "../review/ledger-fields.ts";
import { defer } from "../review/node-round-helpers.ts";
import type { Row } from "../review/projection.ts";
import * as ld from "./entry.ts";
import { discover } from "./ledger-witnesses.ts";
export { defer };

const TARGET = pythonRegex(
  String.raw`^github\.com/([A-Za-z0-9-]+/[A-Za-z0-9_.-]+)#([1-9][0-9]*)\Z`,
);
const ROUTE = pythonRegex(
  String.raw`(?:/(?:pull-requests|pulls?|merge_requests|issues)/|-(?:pull-requests|pulls?|merge_requests|issues)-)`,
  "i",
);
const PICKS = new Set<unknown>(
  "select select-floor select-receipt dispatch-check dispatch implementation complete self-review failure escalate".split(
    " ",
  ),
);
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
  return plainText(ref) && ref.length < 64 && (cleanRef(ref)?.length ?? 64) < 64;
}
const plainText = (ref: unknown): ref is string =>
  typeof ref === "string" &&
  ref.length > 0 &&
  isAscii(ref) &&
  isPrintable(ref) &&
  ref.trim() === ref &&
  !ref.includes("%");
// A URL label is read from its segments, so the short-label limit does not apply to it.
const readable = (ref: string): boolean => (ref.includes("://") ? plainText(ref) : shortRef(ref));

type Target = Readonly<{ path: string; number: string }>;
function subject(p: ld.LandingPolicy) {
  if (p.repo === null || p.legacyItem || !shortRef(p.ref) || ROUTE.test(p.ref)) return undefined;
  const match = TARGET.exec(p.ref);
  const path = match?.[1]?.toLowerCase(),
    number = match?.[2];
  if (path === undefined || number === undefined || !GH_REPO_PATH.test(path)) return undefined;
  return { path, number };
}
function unlinked(r: Row) {
  const issues = r.linked_issues;
  return (
    !PARENTS.some((k) => rev.truthy(r[k])) &&
    (issues === undefined || (Array.isArray(issues) && issues.length === 0))
  );
}
function record(v: unknown): v is Ns {
  return (
    typeof v === "object" &&
    v !== null &&
    !Array.isArray(v) &&
    (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)
  );
}
function proved(proof: unknown, endpoint: string, canon: string) {
  if (!record(proof)) return false;
  const size = Object.keys(proof).length;
  const { fetch, route, adapter, target } = proof;
  if (size === 1) return fetch === endpoint;
  return (
    size === 2 &&
    ((adapter === "github" && target === canon) ||
      (fetch === endpoint && typeof route === "string" && PR_ROUTES.includes(route)))
  );
}
export function ownVerifiedNonReviewRow(r: Row, p: ld.LandingPolicy): boolean {
  if (!PICKS.has(r.event) || ld.aliasRepo(r.repo, p.aliases) !== p.repo || !unlinked(r))
    return false;
  const target = subject(p);
  if (!target || !shortRef(r.ref) || ROUTE.test(r.ref)) return false;
  const canon = "github.com/" + target.path + "#" + target.number;
  const label = r.ref.toLowerCase();
  return (label === canon || label === cleanRef(canon)) && verified(r.ref_identity, target);
}
function verified(id: unknown, { path, number }: Target): boolean {
  const endpoint = "github.com/" + path;
  return (
    record(id) &&
    Object.keys(id).length === 6 &&
    id["version"] === 1 &&
    id["kind"] === "pr" &&
    id["authority"] === "github.com" &&
    id["repo_path"] === path &&
    id["item_id"] === number &&
    proved(id["proof"], endpoint, endpoint + "#" + number)
  );
}
const UNVERIFIED = "unverified ref identity";
const TELEMETRY = "skill:agent-orchestration";
const COMMITS = ["base", "head", "old_base", "old_head", "delta_from", "candidate_parent"];

/**
 * Python compares the label and the stored identity of every row with the subject, whatever its event,
 * and holds or advises when they disagree. A row that can name the subject stays native only when it
 * proves it. The returned check adds that rule for a row without an identity after its own reasons.
 */
export function checkIdentity(r: Row, p: ld.LandingPolicy, check: () => void): () => void {
  // Python leaves skill telemetry out of the comparison.
  const skipped = r.ref_identity === undefined && r.component === TELEMETRY;
  // Thrown now, because a caller may postpone the returned check and then drop it.
  if (!skipped && opaquePage(r.ref, p)) defer(UNVERIFIED);
  if (skipped || !unprovedIdentity(r, p)) return check;
  if (r.ref_identity !== undefined) defer(UNVERIFIED);
  return () => {
    check();
    defer(UNVERIFIED);
  };
}
// An opaque authority can hide the subject's host, so the subject's number alone matters.
function opaquePage(ref: unknown, p: ld.LandingPolicy): boolean {
  if (typeof ref !== "string" || !ld.opaqueAuthority(ref)) return false;
  const item = ld.parseForgeItem(p.ref);
  return item !== undefined && ref.includes(item.itemId);
}
function unprovedIdentity(r: Row, p: ld.LandingPolicy): boolean {
  const stored = r.ref_identity !== undefined;
  const item = ld.parseForgeItem(p.ref);
  if (item === undefined) return stored && unprovedLocal(r, p);
  const canon = p.ref.toLowerCase();
  const label = typeof r.ref === "string" ? r.ref.toLowerCase() : "";
  const cleaned = label === cleanRef(canon);
  const repo = ld.aliasRepo(r.repo, p.aliases);
  const named = repo !== null && p.names.has(repo);
  // Python reports every identity stored under the associated label as a difference.
  if (p.legacyItem && r.ref === p.legacyItem.ref) return stored;
  // The subject's own page names it, whichever repository recorded the row.
  if (ld.webClaim(label, item) === "own") return true;
  if (label === canon || cleaned) {
    if (!named || (p.fixedRepo && repo !== p.repo)) return true;
    if (!stored) return !item.repo.startsWith("github.com/") || (cleaned && ranged(r));
    const path = item.repo.slice(item.repo.indexOf("/") + 1).toLowerCase();
    return !(TARGET.test(p.ref) && verified(r.ref_identity, { path, number: item.itemId }));
  }
  // Another project's row without an identity meets the subject only through a shared commit.
  const near = stored || repo === null || named || ranged(r);
  return names(r, canon, item.itemId, near);
}
const ranged = (r: Row): boolean => COMMITS.some((k) => rev.truthy(r[k]));
/**
 * True when the label or the identity can name the subject. The item number alone counts only for a
 * `near` row, and so does text this reader cannot split.
 */
function names(r: Row, canon: string, number: string | null, near = true): boolean {
  const id = record(r.ref_identity) ? r.ref_identity : {};
  const label = typeof r.ref === "string" ? r.ref : "";
  if ((label !== "" && !validLabel(label)) || !validIdentity(id)) return near;
  const texts = [label, id["claim"], id["local_id"], id["item_id"]];
  // Every spelling of a forge item holds its number, so most history needs no split.
  if (number !== null && !texts.some((s) => typeof s === "string" && s.includes(number)))
    return false;
  const { items, spells } = discover(label, id);
  return spells.has(canon) || (near && number !== null && items.has(number));
}
/** A local item is proved by its own local identity. A bare number never is: it can name a forge item. */
function unprovedLocal(r: Row, p: ld.LandingPolicy): boolean {
  const id = r.ref_identity;
  if (r.ref !== p.ref) return names(r, p.ref.toLowerCase(), ld.prNum(p.ref));
  if (!record(id) || ld.prNum(p.ref) !== null) return true;
  const exact = Object.keys(id).length === 4 && id["version"] === 1 && id["kind"] === "local";
  return !exact || id["local_id"] !== p.ref || ld.aliasRepo(id["namespace"], p.aliases) !== p.repo;
}
function forbidden(ref: string, number: string, linked: unknown) {
  const nums = new Set([number]),
    spells = new Set([ref.toLowerCase(), cleanRef(ref.toLowerCase())]);
  if (linked === undefined) return { nums, spells };
  if (!Array.isArray(linked)) return undefined;
  for (const issue of linked) {
    if (!shortRef(issue)) return undefined;
    const match = TARGET.exec(issue);
    const path = match?.[1]?.toLowerCase(),
      n = match?.[2];
    if (path === undefined || n === undefined) return undefined;
    nums.add(n);
    spells.add(issue.toLowerCase());
    spells.add(cleanRef(issue.toLowerCase()));
    const suffix = ":-github.com-" + cleanRef(path) + "-issues-" + n;
    spells.add("https" + suffix);
    spells.add("http" + suffix);
  }
  return { nums, spells };
}
const hygienic = (v: unknown): v is string =>
  typeof v === "string" && isAscii(v) && isPrintable(v) && !v.includes("%");
export function possiblePlan(r: Row, p: ld.LandingPolicy, base: string): boolean {
  if (r.event !== "implementation" && r.event !== "review-round") return false;
  if (typeof r.base !== "string" || r.base.toLowerCase() !== base || !rev.truthy(r.head))
    return false;
  if (r.ref === p.ref || r.ref === p.legacyItem?.ref || typeof r.ref !== "string") return false;
  const id = r.ref_identity;
  return id === undefined
    ? discover(r.ref, {}).shape === "local"
    : record(id) && id["kind"] === "local";
}
function validLabel(ref: unknown): ref is string {
  return hygienic(ref) && ref.length > 0 && ref.trim() === ref;
}
function validIdentity(id: unknown): id is Ns {
  if (!record(id)) return false;
  for (const value of [id["claim"], id["local_id"], id["item_id"]])
    if (value !== undefined && value !== null && !hygienic(value)) return false;
  return true;
}
export function disjointLedgerRow(
  r: Row,
  p: ld.LandingPolicy,
  linked: unknown,
  base: string,
): boolean {
  if (r.event === "identity-correction" || !unlinked(r)) return false;
  if (base.length !== 40 || !rev.isCommitSha(base)) return false;
  const target = subject(p);
  const ref = r.ref,
    id = r.ref_identity ?? {};
  if (!target || !validLabel(ref) || !validIdentity(id)) return false;
  const block = forbidden(p.ref, target.number, linked);
  const n = ld.prNum(ref);
  if (
    !block ||
    rev.capRefKey(ref) === "PR-" + target.number ||
    ledgerRefKey(ref)?.toLowerCase() === cleanRef(p.ref.toLowerCase()) ||
    (n !== null && block.nums.has(n))
  )
    return false;
  const { items, spells } = discover(ref, id);
  for (const key of items) if (block.nums.has(key)) return false;
  for (const key of spells) if (block.spells.has(key)) return false;
  return true;
}

type Ns = Record<string, unknown>;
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
export function reviewOnlyForgeRef(a: Ns, ref: string): string | undefined {
  const raw = ld.optStr(a, "ref");
  const target = a["target"];
  if ((target !== undefined && target !== null) || ld.usesLandingForge(a) || raw === undefined)
    return undefined;
  // Other forges can require identity resolution even for exact-range evidence.
  return raw.startsWith("github.com/") && ld.parseForgeItem(raw) && cleanRef(raw) === ref
    ? raw
    : undefined;
}

const badRef = (a: Ns, r: string): boolean =>
  reviewOnlyForgeRef(a, r) === undefined &&
  ((!exactTarget(a, r) && (ld.prNum(r) !== null || !ld.isPlainRef(r))) ||
    !matchesRef(ld.optStr(a, "ref") ?? r, r));

type Env = Readonly<Record<string, string | undefined>>;
export const hasStore = (e?: Env): boolean =>
  ((e ?? process.env)["AO_DAEMON_STATE_STORE"] ?? "").trim() !== "";
export const chainAdv = (assets: ld.LandingPolicy["approvalAssets"]): boolean =>
  preference(assets, "review.chain_plan") === "advisory";

export function precheckPolicy(
  a: Ns,
  pol: Pick<ld.LandingPolicy, "ref" | "signal" | "approvalAssets">,
  git: rev.Git | undefined,
  env?: Env,
  cl?: boolean,
): readonly [string, string | undefined] {
  if ((cl !== true && hasStore(env)) || badRef(a, pol.ref)) defer("store-or-ref");
  if (ld.optStr(a, "clear_followup") !== undefined) defer("--clear-followup");
  if (pol.signal !== "none" || chainAdv(pol.approvalAssets)) defer("signal-or-advisory");
  const bArg = ld.optStr(a, "base")?.toLowerCase();
  if (
    bArg === undefined ||
    !rev.isCommitSha(bArg) ||
    (git && rev.reviewCommit(git, bArg) === undefined)
  )
    throw new ld.LandingError("pass a full commit SHA available in this checkout with --base");
  const hArg = ld.optStr(a, "head")?.toLowerCase();
  return [bArg, hArg ?? (git !== undefined ? rev.reviewCommit(git, "HEAD") : undefined)];
}

// A legacy-only review can still provide recovery advice. Combining it with canonical
// delta or resolution evidence requires Python, whichever row occurs first.
export function checkMixedEvidence(p: ld.LandingPolicy): (row: Row) => void {
  let legacy = false;
  let evidence = false;
  const key = rev.capRefKey(p.ref);
  return (row) => {
    if (row.event !== "review-round") return;
    if (row.ref === p.ref)
      evidence ||= rev.truthy(row.delta_from) || Object.hasOwn(row, "resolves");
    else if (row.ref !== p.legacyItem?.ref && rev.capRefKey(row.ref) === key) legacy = true;
    if (legacy && evidence) defer("complex ref");
  };
}

// A number is local to its forge repository. A stored proof, shared label,
// linked issue, amendment or legacy owner still needs the identity projection.
const FLAT_ITEM = pythonRegex(
  String.raw`^(?:github\.com-[A-Za-z0-9_.-]+|[A-Za-z0-9_]+)#[1-9][0-9]*\Z`,
);
export function foreignNumberCandidate(r: Row, p: ld.LandingPolicy): boolean {
  if (
    typeof r.ref !== "string" ||
    r.ref_identity !== undefined ||
    r.event === "identity-correction"
  )
    return false;
  if (!mayNumber(r.ref, p.ref)) return false;
  const target = subject(p);
  if (!target || !readable(r.ref) || !unlinked(r) || namesSubject(r, p.ref)) return false;
  const repo = ld.aliasRepo(r.repo, p.aliases);
  if (repo === null || repo === "" || repo === p.repo || p.names.has(repo)) return false;
  if (r.ref.includes("://")) return foreignPage(r, r.ref, target);
  if (r.ref === "PR-" + target.number || r.ref === "#" + target.number) return true;
  if (!r.ref.endsWith("#" + target.number)) return false;
  if (FLAT_ITEM.test(r.ref)) return true;
  const other = TARGET.exec(r.ref);
  return other !== null && other[1]?.toLowerCase().endsWith(".git") !== true;
}

// A label that can carry the subject's number: a URL, `PR-N`, or one ending in the same `#N`.
const mayNumber = (ref: string, canon: string): boolean =>
  ref.includes("://") ||
  ref.startsWith("PR-") ||
  canon.endsWith("#" + ref.slice(ref.lastIndexOf("#") + 1));

// A URL row is skipped only if every commit it records can then be proved absent.
function foreignPage(r: Row, ref: string, { path, number }: Target): boolean {
  if (ld.webClaim(ref, { repo: "github.com/" + path, itemId: number }) !== "foreign") return false;
  return COMMITS.every((key) => !rev.truthy(r[key]) || fullSha(r[key]));
}
const fullSha = (v: unknown): boolean => typeof v === "string" && rev.isCommitSha(v.toLowerCase());

// The legacy label pass only classifies the spelling. The entry pass must prove
// every full object ID absent before it can skip the identity checks.
export function foreignNumber(r: Row, p: ld.LandingPolicy, git?: rev.Git): boolean {
  if (!foreignNumberCandidate(r, p)) return false;
  const ids: string[] = [];
  for (const key of COMMITS) {
    const value = r[key];
    if (typeof value === "string" && rev.isCommitSha(value.toLowerCase()))
      ids.push(value.toLowerCase());
  }
  if (ids.length === 0) return true;
  if (git === undefined) return defer("foreign commit locality unavailable");
  const input = Buffer.from(ids.join("\n") + "\n");
  const result = git(["cat-file", "--batch-check=%(objectname) %(objecttype)"], input);
  if (result.code !== 0 || result.stdout !== ids.map((id) => id + " missing\n").join(""))
    defer("foreign commit locality");
  return true;
}
