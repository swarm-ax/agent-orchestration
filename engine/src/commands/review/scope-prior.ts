// Which `scope --ref` labels the engine files itself, and what the ledger already holds for one.

import { pythonRegex } from "../../parity/regex.ts";
import { pyShown } from "../assets/probe-text.ts";
import { parseForgeItem } from "../landing/forge-item.ts";
import { pyEq } from "../landing/forge/py-value.ts";
import { isCleanScopeRefUrl } from "../shared/scope-url.ts";
import { reviewEntries, type Entry } from "./ledger-read.ts";
import * as h from "./node-round-helpers.ts";
import { planOverlap, planRows, planSha, type PlanRows } from "./plan-overlap.ts";
import * as sr from "./scope-ref.ts";
import { createScopeRelation, type ScopeRelation } from "./scope-related.ts";

export { createScopeRelation };
export { inputAdvisory, resolveScopeInput, shQuote, type Git } from "./scope-ref.ts";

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
type Ctx = {
  row: Receipt;
  raw: string;
  r: sr.ResolvedScopeRef;
  canon: CanonRepo;
  related?: ScopeRelation | undefined;
};
type Scan = {
  evidence?: PyObject;
  inconsistent: boolean;
  unresolved: boolean;
  conflict: boolean;
  adv?: string;
  pr: [number, string, string][];
  plans: PlanRows;
  invalidPlans: Set<number>;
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
const PATH_PREFIX = pythonRegex(String.raw`^(?:[/~\\]|\.\.?/|[A-Za-z]:[\\/])`);
const SHORT_NUM = pythonRegex(String.raw`\A(?:pr[-_ #]+|#)?([0-9]+)\Z`, "i");
const PLAIN_WORK = new Set<unknown>(["select", "select-receipt", "dispatch-check", "complete"]);
const BLOCKING_RESULTS = new Set<unknown>(
  "findings blocking blocked fail failed redesign hold error".split(" "),
);
const DISALLOWED_FIELDS =
  "amendment_of amends parent_digest parent_row_id parent_conflict pin pinned disputed_authorship author_conflict cap_decision obligation disappearing_obligation obligations blocking".split(
    " ",
  );
const isUnproven = (raw: string, ref: string): boolean => UNPROVEN.test(ref) || UNPROVEN.test(raw);
const addPr = (s: Scan, pos: number, e: PyObject, r: sr.ResolvedScopeRef): void => {
  // Both callers require identical forge identities. Only GitHub shares issue and PR numbers.
  if (r.identity.kind === "issue" && r.identity.authority !== "github.com") return;
  const [b, hd] = [planSha(e.get("base")), planSha(e.get("head"))];
  if (e.get("event") === "implementation" && b !== undefined && hd !== undefined)
    s.pr.push([pos, b, hd]);
};
const ID_REPO: CanonRepo = (raw) => (typeof raw === "string" ? raw : null);
const names = (name: unknown, raw: string, key: string): boolean =>
  h.isStr(name) && (name === raw || sr.cleanRef(name) === key);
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
    entry.get("repo") === c.row.repo &&
    h.isStr(label) &&
    short !== "" &&
    h.isStr(auth) &&
    [f(`${auth}/${short}`), short, sr.cleanRef(short)].includes(f(label))
  );
};

/** Exact `plan_refsw` single-plan overlap: `undefined` (none), `planRef`, or `null` (defer). */
function matchPlan(s: Scan, row: Receipt, git?: sr.Git): string | null | undefined {
  // An earlier PR receipt or one on another base establishes an independent boundary.
  const works = s.plans.works.filter(
    (work) => !s.pr.some(([p, base]) => p < work.position || base !== work.base),
  );
  // A locked rescan has no Git port. Defer if new evidence requires ancestry.
  try {
    const check = (plans: PlanRows) =>
      planOverlap(
        plans,
        undefined,
        row,
        new Map(),
        git ?? (() => h.defer("scope receipt identity")),
      );
    // A malformed identity alone cannot justify a hold. Keep a valid reviewed
    // chain even if another project has malformed evidence under the same name.
    const valid = (part: { position: number }) => !s.invalidPlans.has(part.position);
    const overlap = check({
      ...s.plans,
      works: works.filter(valid),
      reviews: s.plans.reviews.filter(valid),
    });
    if (!overlap) return s.invalidPlans.size > 0 && check({ ...s.plans, works }) ? null : undefined;
    const plan = overlap.plan;
    if (!plan || s.pr.some(([, , head]) => head !== plan.head)) return null;
    return plan.localId;
  } catch {
    return null;
  }
}

const matchesLabel = (entry: PyObject, local: unknown, c: Ctx): boolean =>
  [entry.get("ref"), local].some((n) => names(n, c.raw, c.row.ref) || sameShort(n, c.r.itemId));

function mayCollide(entry: PyObject, c: Ctx): boolean {
  const id = entry.get("ref_identity");
  const local: unknown = id instanceof Map ? id.get("local_id") : undefined;
  const rawItem: unknown = id instanceof Map ? id.get("item_id") : undefined;
  if (matchesLabel(entry, local, c)) return true;
  if (!c.r.hasClaim) return isUnproven(c.raw, c.row.ref);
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
    sr.repository(item.repo) !== item.repo ||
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

function localDisposition(
  entry: PyObject,
  project: string | null,
  localId: unknown,
  base: string | undefined,
  c: Ctx,
) {
  const collides = matchesLabel(entry, localId, c);
  const evidence = project === null ? undefined : c.related?.local(entry, project, collides);
  if (evidence === "uncertain") return "identity";
  if (evidence === "not-plan" && entry.get("ref") === localId) return "skip";
  if (collides && evidence === undefined && project !== c.row.repo) return "identity";
  // A different base rules out plan overlap, but not a project conflict.
  if (base !== undefined && base !== c.row.base)
    return collides && (evidence !== "plan" || entry.get("ref") !== localId) ? "identity" : "skip";
  return evidence === "invalid" ? "invalid" : "plan";
}

function scanLocalPlan(
  s: Scan,
  pos: number,
  entry: PyObject,
  id: PyObject,
  c: Ctx,
): "identity" | undefined {
  const rawBase = entry.get("base");
  const base = planSha(rawBase);
  const localId = id.get("local_id");
  const project = c.canon(entry.get("repo"));
  const evidence = localDisposition(entry, project, localId, base, c);
  if (evidence === "identity") return "identity";
  if (evidence === "skip") return;
  const head = planSha(entry.get("head"));
  if (
    !h.isStr(rawBase) ||
    sr.strip(rawBase) === "" ||
    head === undefined ||
    base === head ||
    project === null ||
    sr.strip(project) === "" ||
    !h.isStr(localId) ||
    entry.get("ref") !== localId
  )
    return "identity";
  // Python excludes non-SHA bases from the chain after checking the local identity.
  if (base === undefined) return;
  if (evidence === "invalid") s.invalidPlans.add(pos);
  const list = entry.get("event") === "implementation" ? s.plans.works : s.plans.reviews;
  list.push({ position: pos, project, localId, base, head, exact: entry.get("base") === base });
  return undefined;
}

function scanOther(s: Scan, pos: number, entry: PyObject, id: unknown, c: Ctx) {
  if (isLocalPlan(entry, id, c.r)) return scanLocalPlan(s, pos, entry, id, c);
  if (isAltVerified(entry, id, c)) {
    if (entry.get("event") === "implementation") {
      addPr(s, pos, entry, c.r);
      s.adv = `advisory: ${c.raw} (scope) current=distinct shadow=same\n`;
    }
    if (sameImplRange(entry, c.row)) recordEvidence(s, entry, c.row);
  } else if (
    mayCollide(entry, c) &&
    !otherAuthority(entry, id, c) &&
    c.related?.ignoreOther(entry) !== true
  )
    return "identity";
  return undefined;
}

const isUnverifiedId = (id: unknown): boolean => {
  if (!(id instanceof Map) || id.size !== 5 || id.get("version") !== 1) return false;
  if (id.get("kind") === "unverified") {
    const k: unknown = id.get("item_kind");
    return (
      (k === "pr" || k === "issue" || k === "unknown") &&
      h.isStr(id.get("item_id")) &&
      h.isStr(id.get("claim"))
    );
  }
  return (
    id.get("kind") === "local" &&
    id.get("external") === "unverified" &&
    ["namespace", "local_id"].every((k) => h.isStr(id.get(k)) && id.get(k) !== "")
  );
};

const isPlainControlFree = (e: PyObject): boolean => {
  if (DISALLOWED_FIELDS.some((k) => Boolean(e.get(k)))) return false;
  const links: unknown = e.get("linked_issues");
  if (links !== undefined && links !== null && (!Array.isArray(links) || links.length > 0))
    return false;
  const findings: unknown = e.get("findings");
  if (Array.isArray(findings) && findings.length > 0) return false;
  const result = e.get("result");
  return !(h.isStr(result) && BLOCKING_RESULTS.has(result.toLowerCase()));
};

const isPlainSameWork = (e: PyObject, id: unknown, c: Ctx): boolean =>
  PLAIN_WORK.has(e.get("event")) &&
  e.get("ref") === c.raw &&
  isPlainControlFree(e) &&
  (!e.has("ref_identity") || isUnverifiedId(id));

const exactUnverifiedSubject = (e: PyObject, c: Ctx, unv: boolean): boolean =>
  !PATH_PREFIX.test(c.raw) &&
  !c.raw.includes("://") &&
  e.get("event") !== "review-cap" &&
  isPlainControlFree(e) &&
  (c.row.ref === c.raw || (c.r.claimName !== "" && c.r.itemId !== "") || unv);

const sameOk = (e: PyObject, id: unknown, c: Ctx, unv: boolean): boolean =>
  e.get("repo") === c.row.repo &&
  (!c.r.hasClaim || sr.POS_INT.test(c.r.itemId) || (unv && c.r.itemId === "")) &&
  !(sr.PR_DASH.test(c.row.ref) && !sr.PR_DASH.test(c.raw)) &&
  (!isUnproven(c.raw, c.row.ref) ||
    (c.r.verified &&
      isCleanScopeRefUrl(c.raw) &&
      (c.row.ref.length < 64 || !UNPROVEN.test(c.r.claimName)))) &&
  (sr.sameIdentity(id, c.r.identity)
    ? c.r.verified || exactUnverifiedSubject(e, c, unv)
    : isPlainSameWork(e, id, c));

function finishPrior(s: Scan, row: Receipt, verified: boolean, git?: sr.Git): PriorResult {
  if ((s.evidence !== undefined || s.unresolved) && !verified && s.plans.works.length > 0)
    return { state: "identity" };
  const overlap = s.plans.works.length > 0 ? matchPlan(s, row, git) : undefined;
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
  related?: ScopeRelation,
  git?: sr.Git,
): PriorResult {
  const c: Ctx = { row, raw, r, canon, related };
  const s: Scan = {
    inconsistent: false,
    unresolved: false,
    conflict: false,
    pr: [],
    plans: planRows(new Map()),
    invalidPlans: new Set(),
  };
  for (const [pos, entry] of reviewEntries(path, { strict: true, validate: true })) {
    if (entry.get("event") === "identity-correction") return { state: "identity" };
    if (isTelemetry(entry)) continue;
    related?.observe(entry);
    const id = entry.get("ref_identity");
    if (entry.get("ref") !== row.ref) {
      const stop = scanOther(s, pos, entry, id, c);
      if (stop !== undefined) return { state: stop };
      continue;
    }
    if (!sameOk(entry, id, c, unv)) return { state: "identity" };
    if (r.verified) addPr(s, pos, entry, c.r);
    // shadow_match runs for implementations before filtering by range, never for review rounds.
    if (
      entry.get("event") === "implementation" &&
      (r.identity.kind === "unknown" ||
        r.identity.kind === "unverified" ||
        r.identity.external === "unverified")
    ) {
      s.unresolved = true;
      if (r.identity.external !== "unverified") {
        s.adv = `advisory: ${pyShown(raw, 160)} (scope) current=same shadow=unresolved\n`;
      }
    }
    if (sameImplRange(entry, row)) recordEvidence(s, entry, row);
  }
  if (related && !related.settled()) return { state: "identity" };
  return finishPrior(s, row, r.verified && r.identity.kind !== "unknown", git);
}
