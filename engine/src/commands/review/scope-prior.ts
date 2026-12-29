// Which `scope --ref` labels the engine files itself, and what the ledger already holds for one.
import { relative } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { reviewsLockPath } from "../landing/forge/state-files.ts";
import { toplevel, type Where } from "../ledger/log-repo.ts";
import { LEDGER_LOCK } from "../ledger/store.ts";
import { deferOnUnsafeLock } from "../shared/lock-db.ts";
import { reviewEntries, type Entry } from "./ledger-read.ts";
import * as h from "./node-round-helpers.ts";
import * as sr from "./scope-ref.ts";

export { inputAdvisory, resolveScopeInput, shQuote } from "./scope-ref.ts";

type PyObject = Entry[1];
export type CanonRepo = (raw: unknown) => string | null;
export type Receipt = Record<string, string> & {
  repo: string;
  ref: string;
  base: string;
  head: string;
  role: string;
  family: string;
};
type Plan = readonly [pos: number, repo: string, id: string, base: string, head: string];
type Ctx = { row: Receipt; raw: string; r: sr.ResolvedScopeRef; canon: CanonRepo };
type Scan = {
  seen: boolean;
  conflict: boolean;
  bad: boolean;
  adv?: string;
  pr: [number, string, string][];
  imp: Plan[];
  rev: Plan[];
};
export type PriorResult =
  | { state: "identity" | "multiple" | "conflict" | "repeat" | "new"; advisory?: string }
  | { state: "plan-overlap"; planRef: string };

/** Python reads `a-pull-b` as flattened, `item` as empty, and skips `@`, `?` and non-ASCII. */
const UNPROVEN = pythonRegex(String.raw`pull|issue|merge_request|^item\Z|[@?]|[^\x20-\x7e]`, "i");
const SHORT_NUM = pythonRegex(String.raw`\A(?:pr[-_ #]+|#)?([0-9]+)\Z`, "i");
const PLAN_SHA = pythonRegex(String.raw`\A[0-9a-f]{40}(?:[0-9a-f]{24})?\Z`);
const isUnproven = (raw: string, ref: string): boolean => UNPROVEN.test(ref) || UNPROVEN.test(raw);
const norm = (v: unknown): string => (h.isStr(v) ? sr.strip(v).toLowerCase() : "");
const addPr = (s: Scan, pos: number, e: PyObject): void => {
  const [b, hd] = [norm(e.get("base")), norm(e.get("head"))];
  if (e.get("event") === "implementation" && PLAN_SHA.test(b) && PLAN_SHA.test(hd))
    s.pr.push([pos, b, hd]);
};
const ID_REPO: CanonRepo = (raw) => (typeof raw === "string" ? raw : null);
const names = (name: unknown, raw: string, key: string): boolean =>
  h.isStr(name) && (name === raw || cleanRef(name) === key);
const sameShort = (name: unknown, itemId: string): boolean => {
  const m = h.isStr(name) && itemId !== "" ? SHORT_NUM.exec(name) : null;
  return m !== null && sr.normItem(m[1] ?? "") === sr.normItem(itemId);
};
const TELEMETRY = new Set<unknown>(["gate", "usage", "quota-sample"]);
const isTelemetry = (e: PyObject): boolean =>
  TELEMETRY.has(e.get("event")) || e.get("component") === "skill:agent-orchestration";
const isVerifiedForge = (id: unknown): id is PyObject =>
  id instanceof Map &&
  id.get("version") === 1 &&
  id.get("proof") instanceof Map &&
  ["authority", "repo_path", "item_id"].every((k) => h.isStr(id.get(k)));
const sameImplRange = (e: PyObject, r: Receipt): boolean =>
  e.get("event") === "implementation" && e.get("base") === r.base && e.get("head") === r.head;
const isLocalPlan = (entry: PyObject, id: unknown, r: sr.ResolvedScopeRef): id is PyObject =>
  r.hasClaim &&
  r.itemId !== "" &&
  id instanceof Map &&
  id.get("kind") === "local" &&
  !id.has("external") &&
  (entry.get("event") === "implementation" || entry.get("event") === "review-round") &&
  (h.isStr(entry.get("base")) || h.isStr(entry.get("head")));
const isAltVerified = (entry: PyObject, id: unknown, c: Ctx): boolean => {
  const [auth, path, label] = [c.r.identity.authority, c.r.identity.repo_path, entry.get("ref")];
  const f = (s: string) => (auth === "github.com" ? s.toLowerCase() : s);
  const short = h.isStr(path) ? f(`${path}#${c.r.itemId}`) : "";
  return (
    c.r.verified &&
    c.r.identity.kind !== "unknown" &&
    isVerifiedForge(id) &&
    sr.sameIdentity(id, c.r.identity) &&
    !entry.has("ref_shadow") &&
    entry.get("repo") === c.row.repo &&
    h.isStr(label) &&
    short !== "" &&
    h.isStr(auth) &&
    [f(`${auth}/${short}`), short, cleanRef(short)].includes(f(label))
  );
};

/** Exact `plan_refsw` single-plan overlap: `undefined` (none), `planRef`, or `null` (defer). */
function matchPlan(s: Scan, row: Receipt): string | null | undefined {
  const [rb, rh] = [norm(row.base), norm(row.head)];
  const hits: string[] = [];
  for (const [pos, repo, id, base, head] of s.imp) {
    const chain = s.rev.filter(([p, rp, i, b]) => p > pos && rp === repo && i === id && b === base);
    if (chain.length === 0 || s.pr.some(([p, pb]) => p < pos || pb !== base)) continue;
    const defer = s.pr.some(([, , ph]) => ph !== head) || base !== rb || rh !== head;
    if (defer || !chain.every((r) => r[4] === head)) return null;
    hits.push(id);
  }
  return hits.length === 0 ? undefined : hits.length === 1 ? hits[0] : null;
}

function mayCollide(entry: PyObject, c: Ctx): boolean {
  const id = entry.get("ref_identity");
  const local: unknown = id instanceof Map ? id.get("local_id") : undefined;
  const rawItem: unknown = id instanceof Map ? id.get("item_id") : undefined;
  if ([entry.get("ref"), local].some((n) => names(n, c.raw, c.row.ref) || sameShort(n, c.r.itemId)))
    return true;
  if (!c.r.hasClaim) return isUnproven(c.raw, c.row.ref);
  if (!h.isStr(rawItem) || c.r.itemId === "") return true;
  return sr.normItem(rawItem) === sr.normItem(c.r.itemId) || entry.has("ref_shadow");
}

function scanOther(s: Scan, pos: number, entry: PyObject, id: unknown, c: Ctx) {
  if (isLocalPlan(entry, id, c.r)) {
    const [localId, b, hd] = [id.get("local_id"), norm(entry.get("base")), norm(entry.get("head"))];
    const repo = c.canon(entry.get("repo"));
    const ok =
      h.isStr(localId) && repo !== null && sr.strip(repo) !== "" && entry.get("ref") === localId;
    if (!ok || !b || !hd || b === hd) s.bad = true;
    else
      (entry.get("event") === "implementation" ? s.imp : s.rev).push([pos, repo, localId, b, hd]);
  } else if (isAltVerified(entry, id, c)) {
    if (entry.get("event") === "implementation") {
      addPr(s, pos, entry);
      s.adv = `advisory: ${c.raw} (scope) current=distinct shadow=same\n`;
    }
    if (!sameImplRange(entry, c.row)) return undefined;
    if (s.seen) return "multiple";
    [s.seen, s.conflict] = [true, true];
  } else if (mayCollide(entry, c)) return "identity";
  return undefined;
}

const sameOk = (e: PyObject, id: unknown, c: Ctx, unv: boolean): boolean =>
  e.get("repo") === c.row.repo &&
  sr.sameIdentity(id, c.r.identity) &&
  (c.r.verified ? c.r.identity.kind !== "unknown" : unv && sameImplRange(e, c.row)) &&
  (!c.r.hasClaim || sr.POS_INT.test(c.r.itemId)) &&
  !(sr.PR_DASH.test(c.row.ref) && !sr.PR_DASH.test(c.raw)) &&
  !isUnproven(c.raw, c.row.ref) &&
  !e.has("ref_shadow");

function finishPrior(s: Scan, row: Receipt, verified: boolean): PriorResult {
  if (s.bad || (s.seen && !verified && s.imp.length > 0)) return { state: "identity" };
  const overlap = s.imp.length > 0 ? matchPlan(s, row) : undefined;
  if (overlap === null) return { state: "identity" };
  if (overlap !== undefined) return { state: "plan-overlap", planRef: overlap };
  const state = s.conflict ? "conflict" : s.seen ? "repeat" : "new";
  return s.adv !== undefined ? { state, advisory: s.adv } : { state };
}

/** `raw` is the spelling as typed. Collisions or plan overlaps follow Python's admission rules. */
export function prior(
  path: string,
  row: Receipt,
  raw: string,
  r: sr.ResolvedScopeRef,
  canon: CanonRepo = ID_REPO,
  unv = false,
): PriorResult {
  const c: Ctx = { row, raw, r, canon };
  const s: Scan = { seen: false, conflict: false, pr: [], bad: false, imp: [], rev: [] };
  for (const [pos, entry] of reviewEntries(path, { strict: true, validate: true })) {
    if (isTelemetry(entry)) continue;
    const id = entry.get("ref_identity");
    if (entry.get("ref") !== row.ref) {
      const stop = scanOther(s, pos, entry, id, c);
      if (stop !== undefined) return { state: stop };
      continue;
    }
    if (!sameOk(entry, id, c, unv)) return { state: "identity" };
    if (r.verified) addPr(s, pos, entry);
    if (!sameImplRange(entry, row)) continue;
    if (s.seen) return { state: "multiple" };
    [s.seen, s.conflict] = [true, Object.entries(row).some(([k, v]) => entry.get(k) !== v)];
    if (!r.verified && unv && r.identity.kind === "unverified")
      s.adv = `advisory: ${raw} (scope) current=same shadow=unresolved\n`;
  }
  return finishPrior(s, row, r.verified);
}

/** A receipt inside the checkout would change the diff Python takes after writing it. */
export function newLabelDefer(real: string, where: Where): string | undefined {
  const top = toplevel(where);
  return top === undefined || !relative(top, real).startsWith("../")
    ? "scope ledger inside checkout"
    : undefined;
}

/** Check both lock databases before creating directories or opening either lock. */
export function checkLocks(real: string): void {
  deferOnUnsafeLock(reviewsLockPath(real));
  deferOnUnsafeLock(real + LEDGER_LOCK);
}
