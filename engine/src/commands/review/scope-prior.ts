// Which `scope --ref` labels the engine files itself, and what the ledger already holds for one.

import { plainLocal } from "../../host/other-identity.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { pyShown } from "../assets/probe-text.ts";
import { parseForgeItem } from "../landing/forge-item.ts";
import { pyEq } from "../landing/forge/py-value.ts";
import { repository } from "../ledger/forge-ref.ts";
import { isCleanScopeRefUrl } from "../shared/scope-url.ts";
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
  evidence?: PyObject;
  inconsistent: boolean;
  unresolved: boolean;
  conflict: boolean;
  bad: boolean;
  adv?: string;
  pr: [number, string, string][];
  imp: Plan[];
  rev: Plan[];
};
export type PriorResult =
  | {
      state: "identity" | "conflict" | "repeat" | "new" | "inconsistent";
      advisory?: string;
      unresolved?: boolean;
    }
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
  if (c.raw.includes("://")) return false;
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

// Earlier select and complete rows have neither identity nor links to another row.
// A short, already-clean local name decodes as local in Python's build_scope_entry.
const LEGACY_FIELDS = new Set(
  "event repo ref ts role provider model effort complexity risk reviewer surface ui outcome findings provisional".split(
    " ",
  ),
);
function unrelatedLegacy(entry: PyObject, c: Ctx): boolean {
  const event = entry.get("event");
  if (event !== "select" && event !== "complete") return false;
  if (!c.r.verified || !sr.POS_INT.test(c.r.itemId)) return false;
  const repo = entry.get("repo");
  if (!h.isStr(repo) || sr.strip(repo) === "") return false;
  for (const key of entry.keys()) if (!LEGACY_FIELDS.has(key)) return false;
  // The old writer stored a count, not a list of blocking findings.
  const findings = entry.get("findings");
  if (
    findings !== null &&
    findings !== undefined &&
    !(typeof findings === "number" && Number.isSafeInteger(findings) && findings >= 0)
  )
    return false;
  if (!entry.has("ref")) return true;
  const label = entry.get("ref");
  return h.isStr(label) && plainLocal(label) && cleanRef(label) === label && !UNPROVEN.test(label);
}

function mayCollide(entry: PyObject, c: Ctx): boolean {
  const id = entry.get("ref_identity");
  const local: unknown = id instanceof Map ? id.get("local_id") : undefined;
  const rawItem: unknown = id instanceof Map ? id.get("item_id") : undefined;
  if ([entry.get("ref"), local].some((n) => names(n, c.raw, c.row.ref) || sameShort(n, c.r.itemId)))
    return true;
  if (!c.r.hasClaim) return isUnproven(c.raw, c.row.ref);
  if (!entry.has("ref_identity") && unrelatedLegacy(entry, c)) return false;
  if (!h.isStr(rawItem) || c.r.itemId === "") return true;
  return sr.normItem(rawItem) === sr.normItem(c.r.itemId) || entry.has("ref_shadow");
}

// Stored fetch proofs are historical. Never resolve them against today's remotes.
// A bare number, a contradictory label or an adapter proof cannot establish this distinction.
function otherAuthority(entry: PyObject, id: unknown, c: Ctx): boolean {
  const label = entry.get("ref");
  if (!c.r.verified || !c.r.hasClaim || !h.isStr(label) || !isVerifiedForge(id)) return false;
  if (entry.get("event") !== "implementation" && entry.get("event") !== "review-round")
    return false;
  const item = parseForgeItem(label);
  if (
    !item ||
    repository(item.repo) !== item.repo ||
    !sr.POS_INT.test(item.itemId) ||
    entry.get("repo") !== c.row.repo
  )
    return false;
  const slash = item.repo.indexOf("/");
  const authority = item.repo.slice(0, slash);
  if (
    authority === c.r.identity.authority ||
    !authority.includes(".") ||
    !item.repo.slice(slash + 1).includes("/")
  )
    return false;
  return sr.sameIdentity(id, {
    version: 1,
    authority,
    repo_path: item.repo.slice(slash + 1),
    kind: authority === "github.com" ? "pr" : "unknown",
    item_id: item.itemId,
    proof: { fetch: item.repo },
  });
}

// _unique_scope_receipt compares all evidence, including ts and idempotency_key.
function recordEvidence(s: Scan, entry: PyObject, row: Receipt): void {
  const copy = new Map(entry);
  copy.delete("ref_identity");
  copy.delete("ref_shadow");
  if (s.evidence) {
    if (!pyEq(s.evidence, copy)) s.inconsistent = true;
    return;
  }
  s.evidence = copy;
  s.conflict = Object.entries(row).some(([k, v]) => entry.get(k) !== v);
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
    if (sameImplRange(entry, c.row)) recordEvidence(s, entry, c.row);
  } else if (mayCollide(entry, c) && !otherAuthority(entry, id, c)) return "identity";
  return undefined;
}

const sameOk = (e: PyObject, id: unknown, c: Ctx, unv: boolean): boolean =>
  e.get("repo") === c.row.repo &&
  sr.sameIdentity(id, c.r.identity) &&
  (c.r.verified || (unv && (c.r.identity.kind === "unverified" || sameImplRange(e, c.row)))) &&
  (!c.r.hasClaim || sr.POS_INT.test(c.r.itemId) || (unv && c.r.itemId === "")) &&
  !(sr.PR_DASH.test(c.row.ref) && !sr.PR_DASH.test(c.raw)) &&
  (!isUnproven(c.raw, c.row.ref) ||
    (c.r.verified &&
      isCleanScopeRefUrl(c.raw) &&
      (c.row.ref.length < 64 || !UNPROVEN.test(c.r.claimName)))) &&
  (!e.has("ref_shadow") || c.r.identity.kind === "unknown" || unv);

function finishPrior(s: Scan, row: Receipt, verified: boolean): PriorResult {
  if (s.bad || ((s.evidence !== undefined || s.unresolved) && !verified && s.imp.length > 0))
    return { state: "identity" };
  const overlap = s.imp.length > 0 ? matchPlan(s, row) : undefined;
  if (overlap === null) return { state: "identity" };
  if (overlap !== undefined) return { state: "plan-overlap", planRef: overlap };
  const state = s.inconsistent
    ? "inconsistent"
    : s.conflict
      ? "conflict"
      : s.evidence
        ? "repeat"
        : "new";
  return {
    state,
    ...(s.adv !== undefined ? { advisory: s.adv } : {}),
    unresolved: s.unresolved,
  };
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
  const s: Scan = {
    inconsistent: false,
    unresolved: false,
    conflict: false,
    pr: [],
    bad: false,
    imp: [],
    rev: [],
  };
  for (const [pos, entry] of reviewEntries(path, { strict: true, validate: true })) {
    if (entry.get("event") === "identity-correction") return { state: "identity" };
    if (isTelemetry(entry)) continue;
    const id = entry.get("ref_identity");
    if (entry.get("ref") !== row.ref) {
      const stop = scanOther(s, pos, entry, id, c);
      if (stop !== undefined) return { state: stop };
      continue;
    }
    if (!sameOk(entry, id, c, unv)) return { state: "identity" };
    if (r.verified) addPr(s, pos, entry);
    // shadow_match runs for implementations before filtering by range, never for review rounds.
    if (
      entry.get("event") === "implementation" &&
      (r.identity.kind === "unknown" || r.identity.kind === "unverified")
    ) {
      s.unresolved = true;
      s.adv = `advisory: ${pyShown(raw, 160)} (scope) current=same shadow=unresolved\n`;
    }
    if (sameImplRange(entry, row)) recordEvidence(s, entry, row);
  }
  return finishPrior(s, row, r.verified && r.identity.kind !== "unknown");
}
