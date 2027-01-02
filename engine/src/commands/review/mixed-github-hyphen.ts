// GitHub hyphenated-slug & `kind="unknown"` R1 helpers + unresolved admission summary (#618).
// Mirrors `orch_gate_identity_kind.py:296-354,391-423`, `orch_gate_identity_views.py:310-445`,
// and `orch_identity_admission.py:27-36,92-137,234-251`. Uncertain or legacy review rows defer.
import type { YamlMap } from "../../core/yaml.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { complete, type Decoded, type SourceRow } from "../shared/identity-sources.ts";
import { possibleReviewSpendRows } from "./possible-spend.ts";
import { sameRun } from "./resolutions.ts";
import * as ad from "./round-adapters.ts";
import { rawClaim } from "./round-claim.ts";

const NUM = ad.pythonRegex(String.raw`^[1-9][0-9]*\Z`);
const SLUG = ad.pythonRegex(String.raw`^[A-Za-z0-9_.~-]+(?:/[A-Za-z0-9_.~-]+)?\Z`);
const LOCAL_PR = ad.pythonRegex(String.raw`^pr-[1-9][0-9]*\Z`, "i");
const CLEANED_URL = ad.pythonRegex(String.raw`^https?:-[A-Za-z0-9._#:-]+\Z`, "i");
const PR_RT = ["pull", "pulls", "pull-requests", "merge_requests"];
const PROVEN_REPO_SOURCES = new Set(["fetch", "live"]);
const BLOCKING_RES = new Set(["findings", "blocking", "blocked", "fail", "failed", "redesign"]);
const EXACT_READERS = new Set(["review-round", "cap"]);
const LITERAL_OR_BLOCKING = new Set(["finding_total", "rounds", "attempt", "self-review"]);
const HOLD_FLAGS = ["pin", "pinned", "disputed_authorship", "author_conflict"];

export type MixedRes = "same" | "distinct" | "unresolved";
export type ForgeCoords = readonly [authority: string, path: string, item: string];
export type MixedForgeEntry = {
  readonly rv: string | undefined;
  readonly proj: string | undefined;
  readonly row: ad.PyObject;
  readonly digest: string;
  readonly decoded: Decoded | undefined;
  readonly source: SourceRow;
  readonly hit: readonly [boolean, boolean];
};
export type MixedForgeReq = {
  readonly raw: string;
  readonly trimmed: string;
  readonly label: string;
  readonly repo?: string;
  readonly cap?: boolean;
};
export type MixedBudget = Record<"holdRoot" | "holdLedger", string> &
  Record<"result" | "runId", string | undefined> & {
    readonly spendLimit: number;
    readonly roundCounting: "patch" | "review";
  };
export type UnresolvedSummary = { readonly inspectHold: string | undefined };
export type MixedExtra = {
  readonly q: MixedForgeReq;
  readonly reqId: ad.PyObject | undefined;
  readonly hits: readonly MixedForgeEntry[];
  readonly aliases: ad.Aliases;
};

const ne = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);
const isRev = (r: ad.PyObject) =>
  r.get("event") === "review-round" || r.get("event") === "review-cap";

function badRoute({ derivation: { route: rt, kind: kd } }: SourceRow): boolean {
  if (!rt.ok || !kd.ok) return false;
  const lo = rt.value.toLowerCase();
  return (PR_RT.includes(lo) ? "pr" : lo === "issues" ? "issue" : undefined) !== kd.value;
}

function provenForge(r: SourceRow): ForgeCoords | undefined {
  const d = r.derivation;
  if (!complete(d) || badRoute(r) || !d.authority.ok || !d.path.ok || !d.item.ok) return undefined;
  const ok = (s: string) => PROVEN_REPO_SOURCES.has(s);
  return ok(d.authority.source.shape) && ok(d.path.source.shape)
    ? [d.authority.value, d.path.value, d.item.value]
    : undefined;
}

function ghPrItem(r: SourceRow): string | undefined {
  const c = provenForge(r);
  const { authority: au, kind: kd } = r.derivation;
  if (c?.[0] !== "github.com" || !au.ok || au.source.shape !== "fetch") return undefined;
  return kd.ok && kd.value === "pr" && NUM.test(c[2]) ? c[2] : undefined;
}

// Mirrors `orch_gate_identity_kind._cohort_candidate` (:451-466) + `check_cohort_contradictions`.
function hasCohortContradiction(
  h: MixedForgeEntry,
  [auth, path, item]: ForgeCoords,
  ex: MixedExtra,
): boolean {
  const d = h.source.derivation;
  const hp = d.project.ok ? (ex.aliases.get(d.project.value) ?? d.project.value) : undefined;
  const sameScope =
    hp === undefined
      ? d.authority.ok && d.authority.value === auth && d.path.ok && d.path.value === path
      : hp === ex.q.repo;
  if (!sameScope || (d.authority.ok && d.authority.value !== auth)) return false;
  if (!(d.item.ok ? d.item.value === item : h.source.keys.includes(`item:${item}`))) return false;
  const fs = [d.project, d.authority, d.path, d.item, d.route, d.kind];
  return (
    badRoute(h.source) ||
    fs.some(
      (f) =>
        !f.ok &&
        (f.code === "contradictory" ||
          f.code === "ambiguous" ||
          (f.code === "malformed" && d.authority.ok && d.path.ok)),
    )
  );
}

/** Matches GitHub `kind="unknown"` + `proof.fetch` (`SHARED`) against proven/shorthand requests. */
export function matchGhShorthand(
  reqSrc: SourceRow,
  reqShort: ForgeCoords | undefined,
  cc: ForgeCoords,
  ex: MixedExtra | undefined,
): MixedRes | undefined {
  const rc = provenForge(reqSrc) ?? reqShort;
  if (rc === undefined || rc[2] !== cc[2]) return undefined;
  if (rc[0] !== "github.com") return "distinct";
  if (rc[1] !== cc[1] || ex?.q.repo === undefined) return undefined;
  return ex.hits.some((h) => hasCohortContradiction(h, cc, ex)) ? undefined : "same";
}

// Matches `orch_identity_admission.exact_subject` (:27-36) for authority-unproven rows.
function isExact(e: MixedForgeEntry, q: MixedForgeReq): boolean {
  if (e.rv === q.raw) return true;
  const cl = rawClaim(q.trimmed);
  if (cl === undefined || cl[0] === "" || cl[2] === "" || e.rv !== (cleanRef(q.raw) ?? "item"))
    return false;
  const d = e.source.derivation;
  return (
    (d.authority.ok || d.authority.safeHint === undefined) &&
    d.witnesses.some((w) => w.value === cl[2])
  );
}

function validUnprovenRef(raw: string, it: string, m: 0 | 1 | 2): boolean {
  if (raw === it) return NUM.test(it);
  const cut = raw.lastIndexOf("#");
  if (!NUM.test(it) || cut < 0 || raw.slice(cut + 1) !== it || Array.from(raw).length >= 64)
    return false;
  const pre = raw.slice(0, cut);
  if (pre === "") return m === 0;
  return SLUG.test(pre) && !pre.includes("..") && (m === 2 || !pre.includes("/"));
}

function validUnprovenFact(fact: ad.PyJson | undefined, it: string, m: 0 | 1 | 2): boolean {
  if (fact === undefined) return true;
  if (!ad.isDict(fact) || fact.get("item_id") !== it) return false;
  const cl = fact.get("claim");
  return typeof cl === "string" && (m !== 1 || !cl.includes("/"));
}

// Matches `orch_gate_identity_kind.py:296-305` (`KindClass.UNPROVEN`, `authority=unverified`).
function isUnproven(
  s: SourceRow,
  raw: string,
  fact: ad.PyJson | undefined,
  it: string,
  m: 0 | 1 | 2,
): boolean {
  if (!validUnprovenRef(raw, it, m) || !validUnprovenFact(fact, it, m)) return false;
  const { project: pr, authority: au, path: pa, item, kind: kd, route: rt } = s.derivation;
  if (!pr.ok || au.ok || au.code !== "unverified" || pa.ok || pa.code !== "unverified")
    return false;
  return (
    item.ok &&
    item.value === it &&
    !kd.ok &&
    kd.code === "unverified" &&
    kd.safeHint === undefined &&
    !rt.ok &&
    rt.code === "missing"
  );
}

function isUnprovenLocalPr(e: MixedForgeEntry, it: string): boolean {
  const lid = e.decoded?.[0] === "claim" ? e.decoded[2] : undefined;
  if (lid === undefined || e.rv !== lid || !LOCAL_PR.test(lid) || lid.slice(3) !== it) return false;
  const { authority: au, path: pa, item, kind: kd, route: rt, witnesses: ws } = e.source.derivation;
  return (
    [au, pa, item, kd].every((f) => !f.ok && f.code === "unverified") &&
    !kd.ok &&
    kd.safeHint === "pr" &&
    !rt.ok &&
    rt.code === "missing" &&
    ws.every((w) => w.source.shape.endsWith(".pr") && w.value === it)
  );
}

function isMalformedFlattened(e: MixedForgeEntry, it: string): boolean {
  const { authority: au, path: pa, item, kind: kd, route: rt, witnesses: ws } = e.source.derivation;
  const f = e.row.get("ref_identity");
  if (typeof e.rv !== "string" || !CLEANED_URL.test(e.rv)) return false;
  if (e.decoded !== undefined && e.decoded[0] !== "legacy") return false;
  if (f !== undefined && (!ad.isDict(f) || (f.get("claim") ?? "") !== "")) return false;
  return (
    [au, pa, item, kd].every((x) => !x.ok && x.code === "malformed") &&
    !kd.ok &&
    kd.safeHint === undefined &&
    rt.ok &&
    rt.value === "pull" &&
    ws.every((w) => w.source.shape === "legacy.flattened" && w.value === it)
  );
}

function isUnprovenNonReview(e: MixedForgeEntry, q: MixedForgeReq, it: string): boolean {
  const { project: pr, item, witnesses: ws } = e.source.derivation;
  if (isExact(e, q) || !NUM.test(it) || !pr.ok || item.ok || item.safeHint !== it || !ws.length)
    return false;
  return isUnprovenLocalPr(e, it) || isMalformedFlattened(e, it);
}

export function unprovenStored(e: MixedForgeEntry, q: MixedForgeReq, item: string): boolean {
  if (typeof e.rv !== "string") return false;
  const rev = isRev(e.row);
  if (!rev && isUnprovenNonReview(e, q, item)) return true;
  if (e.decoded !== undefined) return false;
  if (rev && (!e.row.has("ref_identity") || isExact(e, q))) return false;
  return isUnproven(e.source, e.rv, e.row.get("ref_identity"), item, rev ? 1 : 0);
}

/** Matches `github.com` `kind="pr"` + `proof.fetch` paired with unproven hyphen/bare `#N` refs. */
export function matchGhUnproven(
  reqSrc: SourceRow,
  e: MixedForgeEntry,
  reqDec: Decoded | undefined,
  extra: MixedExtra,
): MixedRes | undefined {
  const reqGh = ghPrItem(reqSrc);
  if (reqGh !== undefined) return unprovenStored(e, extra.q, reqGh) ? "unresolved" : undefined;
  const candGh = ghPrItem(e.source);
  if (candGh === undefined || reqDec !== undefined) return undefined;
  return isUnproven(reqSrc, extra.q.trimmed, extra.reqId, candGh, 2) ? "unresolved" : undefined;
}

export function isExactUnresolved(e: MixedForgeEntry, q: MixedForgeReq): boolean {
  const { route: rt } = e.source.derivation;
  return !e.hit[1] && !badRoute(e.source) && (rt.ok || rt.code === "missing") && isExact(e, q);
}

/** Matches Python `orch_identity_admission.eligible` (:92-137) for `same` and `unresolved` rows. */
export function allowRow(
  res: MixedRes | undefined,
  same: ReadonlySet<string>,
  r: ad.PyObject,
  rd: string,
  exactRef?: string,
): boolean {
  if (res === "same") return same.has(ne(r.get("ref")) ?? "");
  if (res !== "unresolved") return false;
  if (rd === "peers" || rd === "author") return true;
  const lit = exactRef !== undefined && ne(r.get("ref")) === exactRef;
  if (rd === "moved") return lit;
  if (exactRef !== undefined && EXACT_READERS.has(rd)) return true;
  if (!LITERAL_OR_BLOCKING.has(rd)) return false;
  if (lit) return true;
  const [rv, fd] = [r.get("result"), r.get("findings")];
  return (
    r.get("blocking") === true ||
    (typeof rv === "string" && BLOCKING_RES.has(rv.toLowerCase())) ||
    (Array.isArray(fd) && fd.length > 0)
  );
}

/** Assets-scoped budget inputs (`orch_identity_shadow_router.py:194-201`, `orch_review_policy.py:99`). */
export function mixedBudget(
  map: YamlMap,
  a: Readonly<Record<string, unknown>>,
  dir: unknown,
  path: string,
): MixedBudget {
  const lim = ad.preference(map, "review.max_rounds");
  const spendLimit = typeof lim === "number" && Number.isInteger(lim) && lim >= 1 ? lim : 3;
  const roundCounting =
    ad.preference(map, "review.round_counting") === "review" ? "review" : "patch";
  return {
    spendLimit,
    roundCounting,
    holdRoot: ne(dir) ?? ".",
    holdLedger: ne(a.ledger) ?? path,
    result: ne(a.result),
    runId: ne(a.run_id),
  };
}

const isReplayHit = (e: MixedForgeEntry, b: MixedBudget, q: MixedForgeReq, cleanQ: string) =>
  b.result === "findings" &&
  q.cap !== true &&
  b.runId !== undefined &&
  sameRun(e.row.get("run_id"), b.runId) &&
  e.rv === cleanQ;

const isHeldRow = (e: MixedForgeEntry) =>
  e.row.get("event") === "review-cap" ||
  ne(e.row.get("cap_decision")) !== undefined ||
  HOLD_FLAGS.some((k) => ad.pyTruthy(e.row.get(k)));

type SpendRow = Parameters<typeof possibleReviewSpendRows>[0]["rows"][number];

function collectUnresolvedRows(
  hits: readonly MixedForgeEntry[],
  byDig: ReadonlyMap<string, MixedRes>,
  q: MixedForgeReq,
  b: MixedBudget,
): { rows: SpendRow[]; uncertain: MixedForgeEntry[]; replay: boolean } {
  const cleanQ = cleanRef(q.raw) ?? "item";
  const rows: SpendRow[] = [];
  const uncertain: MixedForgeEntry[] = [];
  let replay = false;
  for (let i = 0; i < hits.length; i++) {
    const e = hits[i];
    if (e === undefined) continue;
    const res = byDig.get(e.digest);
    if (res !== "same" && res !== "unresolved") continue;
    if (isReplayHit(e, b, q, cleanQ)) replay = true;
    if (res === "unresolved" && !isExact(e, q)) uncertain.push(e);
    rows.push({
      row: e.row,
      position: i,
      digest: e.digest,
      relation: res,
      reason: res === "same" ? "verified" : "missing_proof",
      prefix: false,
      linked: undefined,
      linkedOnly: false,
    });
  }
  return { rows, uncertain, replay };
}

/** Matches `orch_gate_identity_views.py:310-445` + `orch_identity_admission.py:234-251`. */
export function summarizeUnresolved(
  hits: readonly MixedForgeEntry[],
  byDig: ReadonlyMap<string, MixedRes>,
  q: MixedForgeReq,
  d: {
    readonly aliases: ad.Aliases;
    readonly budget?: MixedBudget;
    readonly defer: (w: string) => never;
  },
): UnresolvedSummary | undefined {
  const { aliases, budget: b, defer } = d;
  if (b === undefined) return undefined;
  const { rows, uncertain, replay } = collectUnresolvedRows(hits, byDig, q, b);
  const sp = possibleReviewSpendRows({ raw: q.raw, project: q.repo, aliases, rows }, b);
  if (sp.controllingReasons.includes("conflicting_slot_link")) defer("mixed review ref spellings");
  const hold =
    !replay &&
    uncertain.length > 0 &&
    (sp.possibleSpend >= b.spendLimit || uncertain.some(isHeldRow));
  const cmd = `orch.py correct-identity --repo-dir ${ad.shellQuote(b.holdRoot)} --ledger ${ad.shellQuote(b.holdLedger)} --dry-run`;
  return { inspectHold: hold ? `hold review; inspect identity with ${cmd}` : undefined };
}
