// Scope projection, mixed ref spellings, and shadow matching for review-round admission.
import { cleanRef } from "../../projection/clean-ref.ts";
import { isPrintableText } from "../landing/forge/forge-text.ts";
import { sortedCompactDigest } from "../landing/forge/markers.ts";
import { repository } from "../ledger/forge-ref.ts";
import { complete, derive, type Decoded, type SourceRow } from "../shared/identity-sources.ts";
import { exactUnverified } from "./exact-unverified-ref.ts";
import { foreignEvidence, recordedCommits, type Evidence } from "./foreign-rows.ts";
import { localPr, ownLabel } from "./identity-witnesses.ts";
import * as mx from "./mixed-ref-spellings.ts";
import * as ad from "./round-adapters.ts";

export { mixedBudget } from "./mixed-ref-spellings.ts";

const R = ad.pythonRegex;
const ITEM = R(String.raw`^[A-Za-z0-9][A-Za-z0-9_.:-]*\Z`);
const NUM = R(String.raw`^[1-9][0-9]*\Z`);
const LPATH = R(String.raw`^(?:[/~\\]|\.\.?/|[A-Za-z]:[/\\])`);
const PR_RT = ["pull", "pulls", "pull-requests", "merge_requests"];
const PARENTS = ["parent_digest", "parent_row_id", "amendment_of", "amends"];
const ne = (v: unknown): v is string => typeof v === "string" && v !== "";
const str = (r: Py, k: string) => (typeof r.get(k) === "string" ? (r.get(k) as string) : undefined);
const valid = (v: unknown): v is string => ne(v) && ad.strip(v) !== "" && isPrintableText(v);
export const canonProj = (v: unknown, al: ad.Aliases): string | undefined =>
  valid(v) ? (al.get(v) ?? v) : undefined;
const sClean = mx.cleanSpelling;
const fv = (f: SourceRow["derivation"]["kind"]) => (f.ok ? f.value : undefined);
type Py = ad.PyObject;
type Claim = readonly [string, string | null, string];
type Row = Py | Readonly<Record<string, unknown>>;
type Names = ReadonlySet<string>;
type Mark = Readonly<Record<"reader" | "current" | "shadow", string>>;
type Req = Record<"raw" | "trimmed" | "label" | "repo", string> &
  Record<"cap" | "self" | "round", boolean>;
type Deps = Evidence & {
  aliases: ad.Aliases;
  reqId: (r: string) => ad.PyObject | undefined;
  fetched: () => Names;
  isDisjoint: (o: string | undefined, r: string) => boolean;
  budget?: mx.MixedBudget;
};
export type RoundScope = {
  /** The request as `derive` reads it, for the local-plan overlap. */
  request: SourceRow;
  shadowMatch: (r: Row, ok: boolean, rd: string, p?: (l: string) => void, ns?: Names) => boolean;
  isSame: (r: Row) => boolean;
  differences: readonly Mark[];
  resetShadow: () => void;
  conflict: boolean;
  recheck: () => boolean;
  hasMixed: boolean;
  unres?: mx.UnresolvedSummary | undefined;
};
const toPy = (v: unknown): ad.PyJson => {
  if (v === null || v === undefined) return null;
  if (typeof v !== "object") return v as ad.PyJson;
  if (Array.isArray(v)) return v.map(toPy);
  if (v instanceof Map) return v as ad.PyObject;
  return new Map(Object.entries(v).flatMap(([k, x]) => (x === undefined ? [] : [[k, toPy(x)]])));
};
export const asPyRow = (r: Row): ad.PyObject =>
  r instanceof Map ? (r as ad.PyObject) : (toPy(r) as ad.PyObject);
export function rowDigest(raw: ad.PyObject): string {
  const out = new Map<string, ad.PyJson>();
  raw.forEach((v, k) => (!k.startsWith("_") || k === "_source_digest") && out.set(k, v));
  return sortedCompactDigest(out);
}
function decodeProof(k: string, repo: string, it: string, pr: ad.PyObject): Decoded | undefined {
  const fetch = pr.get("fetch");
  if (pr.size === 2 && pr.get("adapter") === "github" && pr.get("target") === `${repo}#${it}`) {
    if (k === "pr" && repo.split("/").length === 3 && NUM.test(it)) return ["github", repo, it];
    return undefined;
  }
  if (pr.size === 1 && fetch === repo)
    return [k === "pr" && !repo.startsWith("github.com/") ? "unknown" : k, repo, it];
  const rt = str(pr, "route");
  const ok = rt !== undefined && (k === "issue" ? ["issues"] : PR_RT).includes(rt);
  if (pr.size === 2 && fetch === repo && k !== "unknown" && ok && NUM.test(it))
    return [k, repo, it];
  return undefined;
}
function decodeLocal(f: ad.PyObject): Decoded | undefined {
  const ok = ["version", "kind", "namespace", "local_id", "external"];
  const [ext, ns, lid] = [f.get("external"), str(f, "namespace"), str(f, "local_id")];
  const okE = ext === undefined || ext === null || ext === "unverified";
  if (![...f.keys()].every((x) => ok.includes(x)) || !okE || !ne(ns) || !ne(lid)) return undefined;
  return [ext === "unverified" ? "claim" : "local", ns, lid];
}
function decodeStored(f: ad.PyJson | undefined): Decoded | undefined {
  if (!ad.isDict(f) || f.get("version") !== 1) return undefined;
  const k = str(f, "kind");
  if (k === "local") return decodeLocal(f);
  const [a, rp, it] = [str(f, "authority"), str(f, "repo_path"), str(f, "item_id")];
  const pr = f.get("proof");
  if ((k !== "pr" && k !== "issue" && k !== "unknown") || f.size !== 6) return undefined;
  if (!ne(a) || !ne(rp) || !ne(it) || !ad.isDict(pr)) return undefined;
  const repo = `${a}/${rp}`;
  if (a.includes("/") || repository(repo) !== repo || !ITEM.test(it)) return undefined;
  return decodeProof(k, repo, it, pr);
}
export function decodeRow(row: Py): Decoded | undefined {
  if (row.has("ref_identity")) return decodeStored(row.get("ref_identity"));
  const [val, ns] = [str(row, "ref"), str(row, "repo")];
  if (!ne(val)) return undefined;
  const cl = mx.rawClaim(val);
  if (cl === undefined)
    return Array.from(val).length === 64 || !ne(ns) ? undefined : ["legacy", ns, val];
  const i = cl[0].indexOf("/");
  const [h, p] = i > 0 ? [cl[0].slice(0, i), cl[0].slice(i + 1)] : ["", ""];
  const ok = p.includes("/") && (h.includes(".") || h.includes(":") || h === "localhost");
  const r = val.includes("://") ? cl[0] || null : ok ? repository(`${h.toLowerCase()}/${p}`) : null;
  if (r === null) return undefined;
  return [cl[1] ?? (r.startsWith("github.com/") ? "pr" : "unknown"), r, cl[2]];
}
function candidateNumber(row: ad.PyObject): string | undefined {
  const f = row.get("ref_identity");
  if (row.has("ref_identity") && (!ad.isDict(f) || f.get("external") !== "unverified"))
    return ad.isDict(f) && ne(f.get("item_id")) ? str(f, "item_id") : undefined;
  const lbl = ad.isDict(f) ? f.get("local_id") : row.get("ref");
  const cl = typeof lbl === "string" ? mx.rawClaim(lbl) : undefined;
  return cl !== undefined && cl[2] !== "" ? cl[2] : undefined;
}
const isForge = (d: string) => d === "pr" || d === "issue" || d === "unknown" || d === "github";
function compareLocal(a: Decoded, b: Decoded, al?: ad.Aliases) {
  const b1 = al && (al.get(a[1]) ?? a[1]) === (al.get(b[1]) ?? b[1]) ? a[1] : b[1];
  if (a[1] !== b1) return "distinct" as const;
  if (a[2] === b[2]) return "same" as const;
  if ((cleanRef(a[2]) ?? "item") === (cleanRef(b[2]) ?? "item")) return "unresolved" as const;
  if (a[0] === b[0]) return "distinct" as const;
  const [leg, loc] = a[0] === "legacy" ? [a, b] : [b, a];
  return leg[2] === (cleanRef(loc[2]) ?? "item") ? ("unresolved" as const) : ("distinct" as const);
}
function compareRefs(a: Decoded | undefined, b: Decoded | undefined, al?: ad.Aliases) {
  if (!a || !b || a[0] === "claim" || b[0] === "claim") return "unresolved" as const;
  if (a[1] === b[1] && a[2] === b[2] && isForge(a[0]) && isForge(b[0])) {
    if (a[1].startsWith("github.com/") || a[0] === "github" || b[0] === "github")
      return "same" as const;
    if (a[0] === "unknown" || b[0] === "unknown") return "unresolved" as const;
  }
  if (a[0] === b[0] && a[1] === b[1] && a[2] === b[2]) return "same" as const;
  const loc = (d: string) => d === "local" || d === "legacy";
  return loc(a[0]) && loc(b[0]) ? compareLocal(a, b, al) : ("distinct" as const);
}
function prefHit(a: readonly string[], b: readonly string[]): boolean {
  for (const p of a)
    if (p[0] === "p")
      for (const s of b)
        if (
          s[0] === "s" &&
          (s.slice(9).startsWith(p.slice(7)) || sClean(s.slice(9)).startsWith(p.slice(7)))
        )
          return true;
  return false;
}
export function directHit(req: SourceRow, cand: SourceRow): readonly [boolean, boolean] {
  const cs = new Set(cand.keys);
  for (const k of req.keys) if ((k[0] === "i" || k[0] === "s") && cs.has(k)) return [true, false];
  for (const k of req.keys) if (k[0] === "p" && cs.has(k)) return [true, true];
  return [prefHit(cand.keys, req.keys) || prefHit(req.keys, cand.keys), true];
}
export const epOf = (r: SourceRow): readonly [string | undefined, string | undefined] =>
  [fv(r.derivation.authority), fv(r.derivation.path)] as const;
export const epKey = (a?: string, p?: string): string | undefined =>
  ne(a) && ne(p) ? (repository(`${a.toLowerCase()}/${p}`) ?? undefined) : undefined;
export const normEp = (v?: string): string | undefined => {
  const s = v === undefined ? "" : ad.strip(v);
  const i = s.indexOf("/");
  return i > 0 ? epKey(s.slice(0, i), s.slice(i + 1)) : undefined;
};
export const routeBad = (r: SourceRow): boolean => {
  const [rt, kd] = [fv(r.derivation.route), fv(r.derivation.kind)];
  if (rt === undefined || kd === undefined) return false;
  const lo = rt.toLowerCase();
  return (PR_RT.includes(lo) ? "pr" : lo === "issues" ? "issue" : undefined) !== kd;
};
function provenForge(req: SourceRow, cand: SourceRow, rk: string, ck: string, eqP: boolean) {
  const [ra, rpa] = epOf(req);
  const [ca, cpa] = epOf(cand);
  if (ra !== ca) return "distinct" as const;
  if (rpa !== cpa || !eqP) return undefined;
  return ra?.toLowerCase() !== "github.com" && rk !== ck ? undefined : ("same" as const);
}
type Match = "same" | "distinct" | undefined;
export function provenMatch(req: SourceRow, cand: SourceRow, al: ad.Aliases): Match {
  const [rd, cd] = [req.derivation, cand.derivation];
  if (!complete(rd) || !complete(cd) || routeBad(req) || routeBad(cand)) return undefined;
  const [rk, ck] = [fv(rd.kind) ?? "", fv(cd.kind) ?? ""];
  const [ri, ci] = [fv(rd.item) ?? "", fv(cd.item) ?? ""];
  const [rp, cp] = [canonProj(fv(rd.project), al), canonProj(fv(cd.project), al)];
  if (rk === "local" || ck === "local") {
    if (rk !== "local" || ck !== "local") return ri !== ci ? "distinct" : undefined;
    if (rp !== cp) return undefined;
    return ri === ci ? "same" : sClean(ri) === sClean(ci) ? undefined : "distinct";
  }
  return ri !== ci ? "distinct" : provenForge(req, cand, rk, ck, rp === cp);
}
type Entry = mx.MixedForgeEntry;
export type ScopeScan = { visit: (r: Py) => void; hits: Entry[]; parents: string[]; n: number };
export function scopeScanner(raw: string): ScopeScan {
  const rm = new Map<string, ad.PyJson>([["ref", cleanRef(raw) ?? "item"]]);
  const bare = derive(rm, () => undefined, { raw });
  const pUrl = valid(raw) && raw.includes("://") && R("[?#]").test(raw) ? sClean(raw) : undefined;
  const out: ScopeScan = { hits: [], parents: [], n: 0, visit };
  function visit(row: Py) {
    const [pos, rv, pv, decoded] = [out.n++, str(row, "ref"), str(row, "repo"), decodeRow(row)];
    const source = derive(row, () => decoded, { position: pos });
    let hit = directHit(bare, source);
    if (!hit[0] && pUrl !== undefined && rv === pUrl) hit = [true, true];
    else if (!hit[0] && valid(raw) && row.get("event") === "escalate" && rv === raw)
      hit = [true, false];
    if (hit[0]) {
      const proj = ne(pv) && ad.strip(pv) !== "" ? pv : undefined;
      out.hits.push({ row, digest: rowDigest(row), decoded, source, rv, proj, hit });
    } else if (!ad.pyTruthy(row.get("parent_conflict"))) {
      const p = PARENTS.map((f) => row.get(f)).find(ne);
      if (valid(p)) out.parents.push(p);
    }
  }
  return out;
}
const isExact = (e: Entry, q: Req, al: ad.Aliases) => {
  const x = e.decoded;
  const okK = x !== undefined && (x[0] === "local" || (x[0] === "legacy" && e.rv === q.trimmed));
  return okK && x[2] === q.raw && canonProj(x[1], al) === q.repo;
};
const ownForge = (e: Entry, q: Req) => {
  const [kind, repo, item] = e.decoded ?? [];
  const stored = e.row.get("ref_identity");
  return (
    kind === "unknown" &&
    repo?.startsWith("github.com/") !== true &&
    ad.isDict(stored) &&
    str(stored, "kind") === "unknown" &&
    NUM.test(item ?? "") &&
    [e.rv, q.raw, q.label].every((s) => s === `${repo}#${item}`)
  );
};
const sameDecoded = (a?: Decoded, b?: Decoded) =>
  a !== undefined && b !== undefined && a.every((v, i) => v === b[i]);
const deferWhy = (q: Req, raw: string | undefined, forge: boolean) => {
  if (raw !== q.label)
    return q.raw.includes("://") ? "--ref URL needs argparse" : "mixed review ref spellings";
  return forge ? "unverified review history" : "local ref collision";
};
function checkLocalPr(e: Entry, cc: string | undefined, q: Req, d: Deps) {
  if (e.rv !== q.label) d.defer("mixed review ref spellings");
  if (q.self) d.defer("local ref collision");
  if ((!q.cap && !q.round) || cc !== q.repo) d.defer("unported review history");
  const okId = ownLabel(e.row, q.trimmed, true) && canonProj(e.decoded?.[1], d.aliases) === q.repo;
  if (!(e.row.has("ref_identity") ? okId : e.rv === q.trimmed)) d.defer("local ref collision");
  if (!q.cap && !(e.row.has("ref_identity") && e.proj === q.repo && e.decoded?.[1] === q.repo))
    d.defer("unported review history");
}
function isLocalClash(e: Entry, q: Req): boolean {
  const [k, it] = [fv(e.source.derivation.kind), fv(e.source.derivation.item)];
  return k === "local" && it !== undefined && it !== q.trimmed && sClean(it) === sClean(q.trimmed);
}
function preGitCheck(q: Req, d: Deps, scan: ScopeScan, isPr: boolean, forge: boolean) {
  for (const p of scan.parents) {
    const h = scan.hits.filter((e) => e.digest === p);
    if (h.length === 1 && !ad.pyTruthy(h[0]?.row.get("parent_conflict")))
      d.defer("unported review history");
  }
  for (const e of scan.hits) {
    const cc = canonProj(e.proj ?? e.source.project, d.aliases);
    const ok = (cc === undefined || cc === q.repo) && !isExact(e, q, d.aliases);
    if (isPr) checkLocalPr(e, cc, q, d);
    else if (ok && !mx.mixedPre(e, q)) {
      if (e.hit[1] || !complete(e.source.derivation) || routeBad(e.source) || isLocalClash(e, q))
        d.defer(deferWhy(q, e.rv, forge));
    }
  }
}
function evalScope(q: Req, d: Deps, scan: ScopeScan, claim?: Claim) {
  if (q.raw !== q.trimmed && scan.n > 0) d.defer("unported review history");
  const [forge, isPr] = [Boolean(claim?.[0].includes("/")), localPr.test(q.trimmed)];
  const unv = exactUnverified(q, d.aliases, scan, isPr, forge, claim);
  if (!unv) preGitCheck(q, d, scan, isPr, forge);
  const bareReq = new Map<string, ad.PyJson>([["repo", q.repo]]);
  bareReq.set("ref", cleanRef(q.raw) ?? "item");
  const reqId = d.reqId(q.repo);
  if (reqId !== undefined) bareReq.set("ref_identity", reqId);
  const reqDec = reqId !== undefined ? decodeRow(bareReq) : undefined;
  const reqSrc = derive(bareReq, () => reqDec, { raw: q.raw, position: scan.n });
  const [rAuth, rPath] = epOf(reqSrc);
  const rEp = epKey(rAuth, rPath);
  const byDig = new Map<string, mx.MixedRes>();
  const [sameRefs, exactDigs] = [new Set<string>(), new Set<string>()];
  let [hasMixed, hasUnres] = [false, false];
  const isTied = (e: Entry, cEp: string | undefined, cc: string) => {
    const ri = e.row.get("ref_identity");
    const pr = ad.isDict(ri) ? ri.get("proof") : undefined;
    const ns = ad.isDict(ri) ? str(ri, "namespace") : undefined;
    const cCo = normEp(ad.isDict(pr) ? str(pr, "fetch") : undefined);
    const okC = (cCo !== undefined && d.fetched().has(cCo)) || (rEp !== undefined && rEp === cEp);
    if (okC || recordedCommits(e.row).length > 0) return true;
    return !d.isDisjoint(e.proj ?? cc, q.repo) || (ns !== undefined && !d.isDisjoint(ns, q.repo));
  };
  const checkTransfer = (cAuth?: string, cEp?: string) => {
    const sameAuth = rAuth?.toLowerCase() === cAuth?.toLowerCase();
    if (rEp === undefined || cEp === undefined || rEp === cEp || !sameAuth) return false;
    if (!d.fetched().has(rEp) || !d.fetched().has(cEp)) d.defer("repo_transfers needs Python");
    return true;
  };
  const foreign = foreignEvidence(q, d, claim !== undefined);
  const extra = { q, reqId, hits: scan.hits, aliases: d.aliases };
  const evalOne = (e: Entry) => {
    const cc = canonProj(e.proj ?? e.source.project, d.aliases);
    const [cAuth, cPath] = epOf(e.source);
    const [cEp, same] = [epKey(cAuth, cPath), cc === q.repo];
    if (cc !== undefined && !same) {
      if (isTied(e, cEp, cc)) foreign.add(e.row, e.digest);
      return "distinct" as const;
    }
    // The pre-check passed over this entry, so nothing short of the proof may answer for it.
    const own = ownForge(e, q);
    if (own && !(same && sameDecoded(reqDec, e.decoded))) d.defer(deferWhy(q, e.rv, forge));
    if (same && checkTransfer(cAuth, cEp)) return "distinct" as const;
    const hitSame = own || unv || isExact(e, q, d.aliases) || (isPr && (q.cap || q.round) && same);
    const hit = hitSame ? "same" : provenMatch(reqSrc, e.source, d.aliases);
    const res = hit ?? mx.matchMixed(reqSrc, e, same, reqDec, extra);
    return res ?? d.defer(deferWhy(q, e.rv, forge));
  };
  for (const e of scan.hits) {
    const [res, dup] = [evalOne(e), byDig.has(e.digest)];
    if (dup && (byDig.get(e.digest) !== res || res === "unresolved"))
      d.defer("unported review history");
    byDig.set(e.digest, res);
    if (res === "unresolved") {
      hasMixed = hasUnres = true;
      if (mx.isExactUnresolved(e, q)) exactDigs.add(e.digest);
    } else if (res === "same") {
      sameRefs.add(e.rv ?? "");
      if (e.rv !== q.label) hasMixed = true;
    }
  }
  const unres = hasUnres ? mx.summarizeUnresolved(scan.hits, byDig, q, d) : undefined;
  const exact = (dig: string) => (exactDigs.has(dig) ? q.raw : undefined);
  return { byDig, exact, sameRefs, reqDec, reqSrc, hasMixed, foreign, unres };
}
const isSkip = (r: ad.PyObject) =>
  (!ad.pyTruthy(r.get("ref")) && !r.has("ref_identity")) ||
  ["gate", "usage", "quota-sample"].includes(str(r, "event") ?? "") ||
  r.get("component") === "skill:agent-orchestration";
function mergeAliases(al: ad.Aliases, a?: Decoded, b?: Decoded, ns?: Names) {
  if (!a || !b || ns?.has(a[1]) !== true || !ns.has(b[1])) return al;
  const m = new Map<string, string>();
  al.forEach((v, k) => m.set(k, v));
  return m.set(a[1], b[1]).set(b[1], b[1]);
}
function advisoryLabel(raw: string, claim?: Claim): string {
  let l = ad.strip(raw);
  if (!isPrintableText(l) || l.includes("@") || LPATH.test(l)) l = "item";
  if (raw.includes("://")) l = ne(claim?.[0]) ? `${claim[0]}#${claim[2]}` : "unverified";
  return l.length > 160 ? l.slice(0, 159) + "…" : l;
}
export function buildRoundScope(q: Req, d: Deps, scan: ScopeScan): RoundScope {
  const claim = q.trimmed === "" ? undefined : mx.rawClaim(q.trimmed);
  const ev = evalScope(q, d, scan, claim);
  let reported = false;
  const differences: Mark[] = [];
  const isSame = (raw: Row, r = asPyRow(raw)) =>
    !isSkip(r) && ev.sameRefs.has(str(r, "ref") ?? "") && ev.byDig.get(rowDigest(r)) === "same";
  const shadowMatch: RoundScope["shadowMatch"] = (raw, ok, reader, print, ns) => {
    const r = asPyRow(raw);
    if (isSkip(r)) return false;
    const dig = rowDigest(r);
    const allowed = mx.allowRow(ev.byDig.get(dig), ev.sameRefs, r, reader, ev.exact(dig));
    if (["rounds", "finding_total"].includes(reader)) return allowed;
    // #618: reconcile missing checkout advisories on newly admitted foreign rows.
    if (reader === "checkout" && ev.foreign.has(() => rowDigest(r))) return allowed;
    const prior = decodeRow(r);
    const ans = compareRefs(prior, ev.reqDec, mergeAliases(d.aliases, prior, ev.reqDec, ns));
    const [old, item] = [ok ? "same" : "distinct", claim?.[2]];
    if (ans === "unresolved" && !ok && (!ne(item) || item !== candidateNumber(r))) return allowed;
    const eq = (x: Mark) => x.reader === reader && x.current === old && x.shadow === ans;
    if (ans !== old && !differences.some(eq)) {
      const rep =
        prior?.[0] === "claim" && ev.reqDec?.[1] === prior[1] && ev.reqDec[2] === prior[2];
      if (!reported && !rep) {
        reported = true;
        const lbl = advisoryLabel(q.raw, claim);
        print?.(`advisory: ${lbl} (${reader}) current=${old} shadow=${ans}`);
      }
      differences.push({ reader, current: old, shadow: ans });
    }
    return allowed;
  };
  return {
    request: ev.reqSrc,
    shadowMatch,
    isSame,
    differences,
    resetShadow: () => ((reported = false), (differences.length = 0)),
    hasMixed: ev.hasMixed,
    unres: ev.unres,
    conflict: ev.foreign.conflict(),
    recheck: () => ev.foreign.conflict(),
  };
}
