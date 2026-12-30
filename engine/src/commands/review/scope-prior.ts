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
import { hasOuterSpace, normItem, sameIdentity, type ResolvedScopeRef } from "./scope-ref.ts";

export { inputAdvisory, resolveScopeInput, shQuote } from "./scope-ref.ts";

type PyObject = Entry[1];
type PyVal = ReturnType<PyObject["get"]>;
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
type Ctx = { row: Receipt; raw: string; r: ResolvedScopeRef; canon: CanonRepo };
type Scan = {
  seen: boolean;
  conflict: boolean;
  prPos: number;
  bad: boolean;
  adv?: string;
  imp: Plan[];
  rev: Plan[];
};
export type PriorResult =
  | { state: "identity" | "multiple" | "conflict" | "repeat" | "new"; advisory?: string }
  | { state: "plan-overlap"; planRef: string };

/** Python reads `a-pull-b` as flattened, `item` as empty, and skips `@`, `?` and non-ASCII. */
const UNPROVEN = pythonRegex(String.raw`pull|issue|merge_request|^item\Z|[@?]|[^\x20-\x7e]`, "i");
const SHORT_NUM = pythonRegex(String.raw`\A(?:pr[-_ #]+|#)?([0-9]+)\Z`, "i");
const isUnproven = (raw: string, ref: string): boolean =>
  UNPROVEN.test(ref) || UNPROVEN.test(raw) || hasOuterSpace(raw);
const norm = (v: unknown): string => (h.isStr(v) ? v.trim().toLowerCase() : "");
const ID_REPO: CanonRepo = (raw) => (typeof raw === "string" ? raw : null);
const names = (name: unknown, raw: string, key: string): boolean =>
  h.isStr(name) && (name === raw || cleanRef(name) === key);
const sameShort = (name: unknown, itemId: string): boolean => {
  const m = h.isStr(name) && itemId !== "" ? SHORT_NUM.exec(name) : null;
  return m !== null && normItem(m[1] ?? "") === normItem(itemId);
};
const isTelemetry = (entry: PyObject): boolean => {
  const ev = entry.get("event");
  return (
    (h.isStr(ev) && (ev === "gate" || ev === "usage" || ev === "quota-sample")) ||
    entry.get("component") === "skill:agent-orchestration"
  );
};
const isVerifiedForge = (id: PyVal): id is PyObject =>
  id instanceof Map &&
  id.get("version") === 1 &&
  id.get("proof") instanceof Map &&
  ["authority", "repo_path", "item_id"].every((k) => h.isStr(id.get(k)));
const sameImplRange = (entry: PyObject, row: Receipt): boolean =>
  entry.get("event") === "implementation" &&
  entry.get("base") === row.base &&
  entry.get("head") === row.head;
const isLocalPlan = (entry: PyObject, id: PyVal, r: ResolvedScopeRef): id is PyObject =>
  r.hasClaim &&
  id instanceof Map &&
  id.get("kind") === "local" &&
  !id.has("external") &&
  (entry.get("event") === "implementation" || entry.get("event") === "review-round") &&
  (h.isStr(entry.get("base")) || h.isStr(entry.get("head")));
const isAltVerified = (entry: PyObject, id: PyVal, c: Ctx): boolean => {
  const label = entry.get("ref");
  const { authority: auth, repo_path: path } = c.r.identity;
  const f = (s: string) => (auth === "github.com" ? s.toLowerCase() : s);
  const short = h.isStr(path) ? f(`${path}#${c.r.itemId}`) : "";
  return (
    c.r.verified &&
    isVerifiedForge(id) &&
    sameIdentity(id, c.r.identity) &&
    !entry.has("ref_shadow") &&
    entry.get("repo") === c.row.repo &&
    h.isStr(label) &&
    h.isStr(auth) &&
    short !== "" &&
    [f(`${auth}/${short}`), short, cleanRef(short)].includes(f(label))
  );
};

/** Exact `plan_refsw` single-plan overlap: `undefined` (none), `planRef`, or `null` (defer). */
function matchPlan(s: Scan, row: Receipt): string | null | undefined {
  const [rb, rh] = [norm(row.base), norm(row.head)];
  const hits: string[] = [];
  for (const [pos, repo, id, base, head] of s.imp) {
    const chain = s.rev.filter(([p, rp, i, b]) => p > pos && rp === repo && i === id && b === base);
    if (chain.length === 0 || pos > s.prPos) continue;
    if (base !== rb || !chain.every((r) => r[4] === head) || rh !== head) return null;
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
  return normItem(rawItem) === normItem(c.r.itemId) || entry.has("ref_shadow");
}

function scanOther(
  s: Scan,
  pos: number,
  entry: PyObject,
  id: PyVal,
  c: Ctx,
): "identity" | "multiple" | undefined {
  if (isLocalPlan(entry, id, c.r)) {
    const [localId, b, hd] = [id.get("local_id"), norm(entry.get("base")), norm(entry.get("head"))];
    if (!h.isStr(localId) || !b || !hd || b === hd) s.bad = true;
    else {
      const target = entry.get("event") === "implementation" ? s.imp : s.rev;
      target.push([pos, c.canon(entry.get("repo")) ?? "", localId, b, hd]);
    }
  } else if (isAltVerified(entry, id, c)) {
    if (!sameImplRange(entry, c.row)) return undefined;
    if (pos < s.prPos) s.prPos = pos;
    if (s.seen) return "multiple";
    [s.seen, s.conflict, s.adv] = [
      true,
      true,
      `advisory: ${c.raw} (scope) current=distinct shadow=same\n`,
    ];
  } else if (mayCollide(entry, c)) return "identity";
  return undefined;
}

function finishPrior(s: Scan, row: Receipt): PriorResult {
  if (s.bad) return { state: "identity" };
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
  r: ResolvedScopeRef,
  canon: CanonRepo = ID_REPO,
  unv = false,
): PriorResult {
  const c: Ctx = { row, raw, r, canon };
  const s: Scan = { seen: false, conflict: false, prPos: Infinity, bad: false, imp: [], rev: [] };
  for (const [pos, entry] of reviewEntries(path, { strict: true, validate: true })) {
    if (isTelemetry(entry)) continue;
    const id = entry.get("ref_identity");
    if (entry.get("ref") !== row.ref) {
      const stop = scanOther(s, pos, entry, id, c);
      if (stop !== undefined) return { state: stop };
      continue;
    }
    const ok =
      entry.get("repo") === row.repo &&
      sameIdentity(id, r.identity) &&
      (r.verified || unv) &&
      !isUnproven(raw, row.ref) &&
      !entry.has("ref_shadow");
    if (!ok) return { state: "identity" };
    if (!sameImplRange(entry, row)) continue;
    if (r.verified && pos < s.prPos) s.prPos = pos;
    if (s.seen) return { state: "multiple" };
    s.seen = true;
    s.conflict = Object.entries(row).some(([k, v]) => entry.get(k) !== v);
    if (!r.verified && unv) s.adv = `advisory: ${row.ref} (scope) current=same shadow=unresolved\n`;
  }
  return finishPrior(s, row);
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
