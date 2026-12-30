// Scope projection, mixed ref spellings, and shadow matching for review-round admission
// (`orch_gate_identity_scope.py`, `orch_gate_identity_refs.py`, `orch_identity_admission.py`).
import { cleanRef } from "../../projection/clean-ref.ts";
import { isPrintableText } from "../landing/forge/forge-text.ts";
import { sortedCompactDigest } from "../landing/forge/markers.ts";
import { repository } from "../ledger/forge-ref.ts";
import { complete, derive, type Decoded, type SourceRow } from "../shared/identity-sources.ts";
import { localPr, ownLabel } from "./identity-witnesses.ts";
import * as ad from "./round-adapters.ts";
import { rawClaim } from "./round-claim.ts";

const R = ad.pythonRegex;
const ITEM = R(String.raw`^[A-Za-z0-9][A-Za-z0-9_.:-]*\Z`);
const NUM = R(String.raw`^[1-9][0-9]*\Z`);
const SHA = R(String.raw`^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})\Z`);
const CLEAN = R(String.raw`[^A-Za-z0-9._#:-]+`, "g");
const DASH = R(String.raw`^-+|-+\Z`, "g");
const LPATH = R(String.raw`^(?:[/~\\]|\.\.?/|[A-Za-z]:[/\\])`);
const PR_RT = ["pull", "pulls", "pull-requests", "merge_requests"];
const ne = (v: unknown): v is string => typeof v === "string" && v !== "";
const str = (r: ad.PyObject, k: string) =>
  typeof r.get(k) === "string" ? (r.get(k) as string) : undefined;
const valid = (v: unknown): v is string =>
  typeof v === "string" && ad.strip(v) !== "" && isPrintableText(v);
export const canonProj = (v: unknown, al: ad.Aliases): string | undefined =>
  valid(v) ? (al.get(v) ?? v) : undefined;
const sClean = (v: string) =>
  ad.strip(v).replaceAll(CLEAN, "-").replaceAll(DASH, "").slice(0, 64) || "item";
type Row = ad.PyObject | Readonly<Record<string, unknown>>;
type Print = (l: string) => void;
type Names = ReadonlySet<string>;
type Mark = Readonly<Record<"reader" | "current" | "shadow", string>>;
type Req = {
  raw: string;
  trimmed: string;
  label: string;
  repo: string;
  cap: boolean;
  self: boolean;
  claim?: readonly [string, string | null, string];
};
type Deps = {
  aliases: ad.Aliases;
  reqId: (r: string) => ad.PyObject | undefined;
  fetched: () => Names;
  isDisjoint: (o: string | undefined, r: string) => boolean;
  defer: (r: string) => never;
};
export type RoundScope = {
  shadowMatch: (r: Row, ok: boolean, rd: string, p?: Print, ns?: Names) => boolean;
  isSame: (r: Row) => boolean;
  differences: readonly Mark[];
  resetShadow: () => void;
  hasMixed: boolean;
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
function rowDigest(raw: ad.PyObject): string {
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
function decodeRow(row: ad.PyObject): Decoded | undefined {
  if (row.has("ref_identity")) return decodeStored(row.get("ref_identity"));
  const [val, ns] = [str(row, "ref"), str(row, "repo")];
  if (!ne(val)) return undefined;
  const cl = rawClaim(val);
  if (cl !== undefined) {
    const [h, p] = cl[0].includes("/")
      ? [cl[0].slice(0, cl[0].indexOf("/")), cl[0].slice(cl[0].indexOf("/") + 1)]
      : ["", ""];
    const r = val.includes("://")
      ? cl[0] || null
      : p.includes("/") && (h.includes(".") || h.includes(":") || h === "localhost")
        ? repository(`${h.toLowerCase()}/${p}`)
        : null;
    if (r === null) return undefined;
    return [cl[1] ?? (r.startsWith("github.com/") ? "pr" : "unknown"), r, cl[2]];
  }
  return Array.from(val).length === 64 || !ne(ns) ? undefined : ["legacy", ns, val];
}
function candidateNumber(row: ad.PyObject): string | undefined {
  let lbl: unknown = row.get("ref");
  if (row.has("ref_identity")) {
    const f = row.get("ref_identity");
    if (!ad.isDict(f)) return undefined;
    if (f.get("external") !== "unverified")
      return ne(f.get("item_id")) ? str(f, "item_id") : undefined;
    lbl = f.get("local_id");
  }
  const cl = typeof lbl === "string" ? rawClaim(lbl) : undefined;
  return cl !== undefined && cl[2] !== "" ? cl[2] : undefined;
}

const isForge = (d: string) => d === "pr" || d === "issue" || d === "unknown" || d === "github";
function compareLocal(a: Decoded, b: Decoded, al?: ad.Aliases) {
  const b1 = al && (al.get(a[1]) ?? a[1]) === (al.get(b[1]) ?? b[1]) ? a[1] : b[1];
  if (a[0] === b[0] && a[1] === b1 && a[2] === b[2]) return "same" as const;
  if (a[1] !== b1) return "distinct" as const;
  if (a[2] !== b[2] && (cleanRef(a[2]) ?? "item") === (cleanRef(b[2]) ?? "item"))
    return "unresolved" as const;
  if (a[0] === b[0]) return "distinct" as const;
  const [leg, loc] = a[0] === "legacy" ? [a, b] : [b, a];
  if (leg[2] === loc[2]) return "same" as const;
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
    if (p[0] === "p") {
      const pf = p.slice(7);
      for (const s of b)
        if (s[0] === "s" && (s.slice(9).startsWith(pf) || sClean(s.slice(9)).startsWith(pf)))
          return true;
    }
  return false;
}
function directHit(req: SourceRow, cand: SourceRow): readonly [boolean, boolean] {
  const cs = new Set(cand.keys);
  for (const k of req.keys) if ((k[0] === "i" || k[0] === "s") && cs.has(k)) return [true, false];
  for (const k of req.keys) if (k[0] === "p" && cs.has(k)) return [true, true];
  if (prefHit(cand.keys, req.keys) || prefHit(req.keys, cand.keys)) return [true, true];
  return [false, false];
}

const epOf = (r: SourceRow): readonly [string | undefined, string | undefined] => [
  r.derivation.authority.ok ? r.derivation.authority.value : undefined,
  r.derivation.path.ok ? r.derivation.path.value : undefined,
];
const epKey = (a?: string, p?: string) =>
  a !== undefined && p !== undefined
    ? (repository(`${a.toLowerCase()}/${p}`) ?? undefined)
    : undefined;
const routeBad = (r: SourceRow): boolean => {
  const d = r.derivation;
  if (!d.route.ok || !d.kind.ok) return false;
  const lo = d.route.value.toLowerCase();
  return (PR_RT.includes(lo) ? "pr" : lo === "issues" ? "issue" : undefined) !== d.kind.value;
};
function provenForge(req: SourceRow, cand: SourceRow, rk: string, ck: string, eqP: boolean) {
  const [ra, rpa] = epOf(req);
  const [ca, cpa] = epOf(cand);
  if (ra !== ca) return "distinct" as const;
  if (rpa !== cpa || !eqP) return undefined;
  return ra?.toLowerCase() !== "github.com" && rk !== ck ? undefined : ("same" as const);
}
function provenMatch(req: SourceRow, cand: SourceRow, al: ad.Aliases) {
  const [rd, cd] = [req.derivation, cand.derivation];
  if (!complete(rd) || !complete(cd) || routeBad(req) || routeBad(cand)) return undefined;
  const [rk, ck] = [rd.kind.ok ? rd.kind.value : "", cd.kind.ok ? cd.kind.value : ""];
  const [ri, ci] = [rd.item.ok ? rd.item.value : "", cd.item.ok ? cd.item.value : ""];
  const rp = rd.project.ok ? canonProj(rd.project.value, al) : undefined;
  const cp = cd.project.ok ? canonProj(cd.project.value, al) : undefined;
  if (rk === "local" || ck === "local") {
    if (rk !== "local" || ck !== "local") return ri !== ci ? "distinct" : undefined;
    if (rp !== cp) return undefined;
    return ri === ci ? "same" : sClean(ri) === sClean(ci) ? undefined : "distinct";
  }
  return ri !== ci ? "distinct" : provenForge(req, cand, rk, ck, rp === cp);
}

function makeEntry(row: ad.PyObject, pos: number, bare: SourceRow, raw: string, pUrl?: string) {
  const [digest, decoded] = [rowDigest(row), decodeRow(row)];
  const [rv, pv] = [str(row, "ref"), str(row, "repo")];
  const source = derive(row, () => decoded, { position: pos, digest });
  let hit = directHit(bare, source);
  if (!hit[0] && pUrl !== undefined && rv === pUrl) hit = [true, true];
  else if (!hit[0] && valid(raw) && row.get("event") === "escalate" && rv === raw)
    hit = [true, false];
  const proj = pv !== undefined && ad.strip(pv) !== "" ? pv : undefined;
  return { row, digest, decoded, source, rv, proj, hit };
}
type Entry = ReturnType<typeof makeEntry>;
const isExact = (e: Entry, q: Req, al: ad.Aliases) => {
  const x = e.decoded;
  const okK = x !== undefined && (x[0] === "local" || (x[0] === "legacy" && e.rv === q.trimmed));
  return okK && x[2] === q.raw && canonProj(x[1], al) === q.repo;
};
const deferWhy = (q: Req, raw: string | undefined, forge: boolean) => {
  if (raw !== q.label)
    return q.raw.includes("://") ? "--ref URL needs argparse" : "mixed review ref spellings";
  return forge ? "unverified review history" : "local ref collision";
};
function checkLocalPr(e: Entry, cc: string | undefined, q: Req, d: Deps) {
  if (e.rv !== q.label) d.defer("mixed review ref spellings");
  if (q.self) d.defer("local ref collision");
  if (!q.cap || cc !== q.repo) d.defer("unported review history");
  const okId = ownLabel(e.row, q.trimmed, true) && canonProj(e.decoded?.[1], d.aliases) === q.repo;
  if (!(e.row.has("ref_identity") ? okId : e.rv === q.trimmed)) d.defer("local ref collision");
}
function isLocalClash(e: Entry, q: Req): boolean {
  const cd = e.source.derivation;
  const [k, it] = [cd.kind.ok ? cd.kind.value : "", cd.item.ok ? cd.item.value : ""];
  return k === "local" && it !== q.trimmed && sClean(it) === sClean(q.trimmed);
}
const PARENTS = ["parent_digest", "parent_row_id", "amendment_of", "amends"];
const COMMITS = ["base", "head", "old_base", "old_head", "delta_from", "candidate_parent"];
function preGitCheck(q: Req, d: Deps, entries: readonly Entry[], isPr: boolean, forge: boolean) {
  const nc = (e: Entry) => !ad.pyTruthy(e.row.get("parent_conflict"));
  const dIdx = new Map<string, Entry[]>();
  for (const e of entries) dIdx.set(e.digest, [...(dIdx.get(e.digest) ?? []), e]);
  const checkParent = (e: Entry) => {
    const p = nc(e) ? PARENTS.map((f) => e.row.get(f)).find(ne) : undefined;
    const h = valid(p) ? (dIdx.get(p) ?? []) : [];
    if (h.length === 1 && h[0] !== e && h[0]?.hit[0] === true && nc(h[0]))
      d.defer("unported review history");
  };
  for (const e of entries) {
    const [hasD, prefOnly] = e.hit;
    if (q.raw !== q.trimmed && (hasD || e.rv === q.label)) d.defer("unported review history");
    if (!hasD) checkParent(e);
    else if (isPr) checkLocalPr(e, canonProj(e.proj ?? e.source.project, d.aliases), q, d);
    else {
      const cc = canonProj(e.proj ?? e.source.project, d.aliases);
      if ((cc !== undefined && cc !== q.repo) || isExact(e, q, d.aliases)) continue;
      if (prefOnly || !complete(e.source.derivation) || routeBad(e.source) || isLocalClash(e, q))
        d.defer(deferWhy(q, e.rv, forge));
    }
  }
}

function evalScope(q: Req, d: Deps, rows: readonly ad.PyObject[]) {
  const [forge, isPr] = [Boolean(q.claim?.[0].includes("/")), localPr.test(q.trimmed)];
  const bareReq = new Map<string, ad.PyJson>([
    ["repo", q.repo],
    ["ref", cleanRef(q.raw) ?? "item"],
  ]);
  const bare = derive(bareReq, () => undefined, { raw: q.raw });
  const isQ = valid(q.raw) && q.raw.includes("://") && R("[?#]").test(q.raw);
  const entries = rows.map((row, pos) =>
    makeEntry(row, pos, bare, q.raw, isQ ? sClean(q.raw) : undefined),
  );
  preGitCheck(q, d, entries, isPr, forge);
  const reqId = d.reqId(q.repo);
  if (reqId !== undefined) bareReq.set("ref_identity", reqId);
  const reqDec = reqId !== undefined ? decodeRow(bareReq) : undefined;
  const reqSrc = derive(bareReq, () => reqDec, { raw: q.raw, position: rows.length });
  const [rAuth, rPath] = epOf(reqSrc);
  const rEp = epKey(rAuth, rPath);
  const byDig = new Map<string, "same" | "distinct">();
  let hasMixed = false;
  const isTied = (e: Entry, cEp: string | undefined, cc: string) => {
    const ri = e.row.get("ref_identity");
    const pr = ad.isDict(ri) ? ri.get("proof") : undefined;
    const ns = ad.isDict(ri) ? str(ri, "namespace") : undefined;
    const cCo = ad.isDict(pr) ? str(pr, "fetch") : undefined;
    const sha = COMMITS.some((f) => SHA.test(str(e.row, f) ?? ""));
    const okC = (cCo !== undefined && d.fetched().has(cCo)) || (rEp !== undefined && rEp === cEp);
    if (sha || okC || !d.isDisjoint(e.proj ?? cc, q.repo)) return true;
    return ns !== undefined && !d.isDisjoint(ns, q.repo);
  };
  const checkTransfer = (cAuth: string | undefined, cEp: string | undefined) => {
    if (rEp === undefined || cEp === undefined || rEp === cEp) return false;
    if (rAuth?.toLowerCase() !== cAuth?.toLowerCase()) return false;
    if (!d.fetched().has(rEp) || !d.fetched().has(cEp)) d.defer("repo_transfers needs Python");
    return true;
  };
  const evalOne = (e: Entry) => {
    const cc = canonProj(e.proj ?? e.source.project, d.aliases);
    const [cAuth, cPath] = epOf(e.source);
    const [cEp, same] = [epKey(cAuth, cPath), cc === q.repo];
    if (cc !== undefined && !same) {
      if (isTied(e, cEp, cc)) d.defer("cross-project ref requires Python admission");
      return "distinct" as const;
    }
    if (same && checkTransfer(cAuth, cEp)) return "distinct" as const;
    const hitSame = isExact(e, q, d.aliases) || (isPr && q.cap && same);
    const res = hitSame ? "same" : provenMatch(reqSrc, e.source, d.aliases);
    if (res === undefined) d.defer(deferWhy(q, e.rv, forge));
    if (res === "same" && e.rv !== q.raw) hasMixed = true;
    return res;
  };
  for (const e of entries) {
    if (!e.hit[0]) continue;
    const res = evalOne(e);
    if (byDig.has(e.digest) && byDig.get(e.digest) !== res) d.defer("unported review history");
    byDig.set(e.digest, res);
  }
  return { byDig, reqDec, hasMixed };
}
const isSkip = (r: ad.PyObject) =>
  (!ad.pyTruthy(r.get("ref")) && !r.has("ref_identity")) ||
  ["gate", "usage", "quota-sample"].includes(str(r, "event") ?? "") ||
  r.get("component") === "skill:agent-orchestration";
function mergeAliases(al: ad.Aliases, prior?: Decoded, reqDec?: Decoded, ns?: ReadonlySet<string>) {
  if (!prior || !reqDec || ns?.has(prior[1]) !== true || !ns.has(reqDec[1])) return al;
  const m = new Map<string, string>();
  al.forEach((v, k) => m.set(k, v));
  return m.set(prior[1], reqDec[1]).set(reqDec[1], reqDec[1]);
}
function advisoryLabel(q: Req): string {
  let l = ad.strip(q.raw);
  if (!isPrintableText(l) || l.includes("@") || LPATH.test(l)) l = "item";
  if (q.raw.includes("://")) l = ne(q.claim?.[0]) ? `${q.claim[0]}#${q.claim[2]}` : "unverified";
  return l.length > 160 ? l.slice(0, 159) + "…" : l;
}
export function buildRoundScope(q: Req, d: Deps, rows: readonly ad.PyObject[]): RoundScope {
  const { byDig, reqDec, hasMixed } = evalScope(q, d, rows);
  let reported = false;
  const differences: Mark[] = [];
  const isSame = (raw: Row, r = asPyRow(raw)) => !isSkip(r) && byDig.get(rowDigest(r)) === "same";
  const shadowMatch: RoundScope["shadowMatch"] = (raw, ok, reader, print, ns) => {
    const r = asPyRow(raw);
    if (isSkip(r)) return false;
    const [allowed, prior] = [byDig.get(rowDigest(r)) === "same", decodeRow(r)];
    const ans = compareRefs(prior, reqDec, mergeAliases(d.aliases, prior, reqDec, ns));
    const [old, item] = [ok ? "same" : "distinct", q.claim?.[2]];
    if (ans === "unresolved" && !ok && (!ne(item) || item !== candidateNumber(r))) return allowed;
    const eq = (x: Mark) => x.reader === reader && x.current === old && x.shadow === ans;
    if (ans !== old && !differences.some(eq)) {
      const rep = prior?.[0] === "claim" && reqDec?.[1] === prior[1] && reqDec[2] === prior[2];
      if (!reported && !rep) {
        reported = true;
        print?.(`advisory: ${advisoryLabel(q)} (${reader}) current=${old} shadow=${ans}`);
      }
      differences.push({ reader, current: old, shadow: ans });
    }
    return allowed;
  };
  const resetShadow = () => ((reported = false), (differences.length = 0));
  return { shadowMatch, isSame, differences, resetShadow, hasMixed };
}
