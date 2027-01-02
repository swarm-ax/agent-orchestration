// Pure live PR->issue edge verification ported from orch_gate_identity_issue_edges.py (#1716, #153).
// Routes: evaluateLinkedIssueEdge (unique live link + unique impl & clean review at exact SHA; denials:
// invalid_pr_target|missing_project|invalid_range|not_live|malformed_link|missing_link|multiple_links|
// self_link|repo_mismatch|possible_blocker|missing_implementation|ambiguous_implementation|missing_review|
// ambiguous_review), recheckLinkedIssueEdge (initial_ungranted|target_drift|range_drift|link_removed|
// link_changed+eval), collectLinkedIssueBlockers (blocking tags), classifyLiveSource (live|missing|stale).
// 100% pure: no fs reads, git spawns, locks, writes, global aliasing, or cap-spend transfer.
import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { PyValueError } from "../landing/forge/errors.ts";
import { isPrintableText } from "../landing/forge/forge-text.ts";
import type { Aliases } from "../landing/identity.ts";
import type { Derivation, Fact, SourceRow } from "../shared/identity-sources.ts";
import { isCommitSha } from "./refs.ts";

const ci = (s: string) =>
  s.replaceAll(pythonRegex("[a-z]", "g"), (c) => `[${c}${c.toUpperCase()}]`);
const AUTH_RE = pythonRegex(String.raw`^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?\Z`);
const PATH_RE = pythonRegex(String.raw`^[A-Za-z0-9_.~-]+(?:/[A-Za-z0-9_.~-]+)+\Z`);
const NUM_RE = pythonRegex(String.raw`^[1-9][0-9]*\Z`);
const RT = ci("pull-requests|pulls?|merge_requests|issues");
const NAV = `${ci("files|commits")}(?:/[a-fA-F0-9]+)?|${ci("changes|diffs|checks|overview|conversation")}`;
const WEB_RE = pythonRegex(
  String.raw`^(${ci("http")}[sS]?)://([^/?#@ \t\n\r\f\v]+)/(.+?)(?:/-)?/(${RT})/([0-9]+)(?:/(?:${NAV}))?/?(?:\?[^# \t\n\r\f\v]*)?(?:#[^ \t\n\r\f\v]*)?\Z`,
);
const SEG_RE = pythonRegex(String.raw`/(?:${RT})/`);
const PR_ROUTES = new Set(["pull", "pulls", "pull-requests", "merge_requests"]);
const PROVEN = new Set(["fetch", "live"]);
const FIXED = { globalAlias: false as const, movesCapSpend: false as const };
const DIST = { relation: "distinct", reason: "different" } as const;
const U_PROJ = { relation: "unresolved", reason: "missing_project" } as const;
const U_PROOF = { relation: "unresolved", reason: "missing_proof" } as const;
const VERIFIED = { relation: "same", reason: "verified" } as const;
const NO_BLKS = { possibleBlockers: [] as Strs, hasPossibleBlockers: false as const };

type S = string | null | undefined;
type Strs = readonly string[];
type Rel = "same" | "distinct" | "unresolved";
type Links = Strs | null | undefined;
type Ctx = readonly [string, S];
type Rec<K extends string, V = S> = Readonly<Record<K, V>>;
type RowRef = Pick<SourceRow, "keys"> & { readonly derivation?: Derivation | undefined };
type Opts = {
  readonly rows: Rows;
  readonly aliases?: Aliases | undefined;
  readonly reader?: string | undefined;
  readonly current?: S;
};
export type IssueLinkSource =
  | { readonly kind: "live"; readonly source: "adapter" | "github" }
  | { readonly kind: "missing" }
  | { readonly kind: "stale"; readonly raw: string };
export type LinkedIssueRow = Partial<Rec<"base" | "head" | "digest" | "rawRef">> &
  Rec<"eligibleReview" | "blocking", boolean> & {
    readonly row: RowRef | null | undefined;
    readonly event: string;
    readonly position?: number | null | undefined;
  };
export type ParsedIssueTarget = Rec<
  "authority" | "path" | "item" | "normalized" | "policyRepo" | "policyItem",
  string
>;
/** @public */
export type ParsedIssueWebUrl = Rec<"authority" | "path" | "route" | "item", string>;
export type EvaluateLinkedIssueEdgeInput = Opts &
  Rec<"prProject" | "verifiedBase" | "verifiedHead"> & {
    readonly prTarget: string;
    readonly liveLinks: Links;
    readonly liveSource: IssueLinkSource;
  };
type EvalRes = ReturnType<typeof evalCore>;
type RecheckRes = ReturnType<typeof recheckCore>;
type Init = Pick<EvalRes, "granted" | "edge" | "possibleBlockers" | "hasPossibleBlockers">;
export type RecheckLinkedIssueEdgeInput = Opts &
  Rec<"executionTarget" | "executionBase" | "executionHead"> & {
    readonly initial: Init;
    readonly executionLiveLinks: Links;
    readonly executionSource: IssueLinkSource;
  };
type T = ParsedIssueTarget;
type Row = LinkedIssueRow;
type Rows = readonly Row[];
type Ts = readonly T[];
type Query = readonly [string, S, S, S, Links, IssueLinkSource];

export function classifyLiveSource(raw: S): IssueLinkSource {
  if (raw === "adapter" || raw === "github") return { kind: "live", source: raw };
  return raw === null || raw === undefined ? { kind: "missing" } : { kind: "stale", raw };
}
const safeStr = (v: unknown): v is string =>
  typeof v === "string" && strip(v) !== "" && strip(v) === v && isPrintableText(v);
const sha = (v: unknown) =>
  typeof v === "string" && isCommitSha(strip(v).toLowerCase()) ? strip(v).toLowerCase() : undefined;
const sameKey = (a: T, b: T) => a.policyRepo === b.policyRepo && a.policyItem === b.policyItem;
const tagOf = (e: Row, i: number) =>
  typeof e.digest === "string" && e.digest !== "" ? e.digest : `idx:${i}`;
const isProven = (f: Fact): f is Extract<Fact, { ok: true }> => f.ok && PROVEN.has(f.source.shape);

function canonProject(proj: S, al?: Aliases) {
  if (typeof proj !== "string" || strip(proj) === "") return undefined;
  let cur = proj;
  for (const seen = new Set<string>(); al?.has(cur) === true && !seen.has(cur);) {
    seen.add(cur);
    const nxt = al.get(cur);
    if (typeof nxt !== "string" || strip(nxt) === "") break;
    cur = nxt;
  }
  return cur;
}
function parseAuth(host: string, drop?: string) {
  const lo = host.toLowerCase();
  const [name = "", port = ""] = lo.split(":");
  if (!AUTH_RE.test(lo) || lo.includes("..") || name === "" || name.endsWith(".")) return undefined;
  if (!lo.includes(".") && !lo.includes(":") && lo !== "localhost") return undefined;
  if (port === "") return name;
  const n = Number.parseInt(port, 10);
  if (port.startsWith("0") || port.length > 5 || !(n > 0 && n <= 65535)) return undefined;
  return drop !== undefined && port === drop ? name : `${name}:${port}`;
}
function parsePath(raw: string, auth: string, git = false) {
  const p = git && raw.endsWith(".git") ? raw.slice(0, -4) : raw;
  if (!PATH_RE.test(p) || p.split("/").some((s) => s === "." || s === "..")) return undefined;
  return !git && p.endsWith(".git") ? undefined : auth === "github.com" ? p.toLowerCase() : p;
}
export function parseCanonicalIssueTarget(raw: unknown): T | undefined {
  if (!safeStr(raw) || raw.includes("@") || raw.includes("://") || raw.includes("?")) return;
  const [h, s] = [raw.indexOf("#"), raw.indexOf("/")];
  if (h < 0 || s < 0 || s > h) return undefined;
  const [rh, rp, item] = [raw.slice(0, s), raw.slice(s + 1, h), raw.slice(h + 1)];
  const authority = item.includes("#") || !NUM_RE.test(item) ? undefined : parseAuth(rh);
  const path = authority !== undefined ? parsePath(rp, authority) : undefined;
  if (authority === undefined || path === undefined) return undefined;
  const ph = parseAuth(rh, "443") ?? authority;
  const normalized = `${authority}/${path}#${item}`;
  const policyRepo = `${ph}/${ph === "github.com" ? path.toLowerCase() : path}`;
  return { authority, path, item, normalized, policyRepo, policyItem: item };
}
/** @public */
export function parseIssueWebUrl(raw: unknown): ParsedIssueWebUrl | undefined {
  const m = safeStr(raw) ? WEB_RE.exec(raw) : null;
  const [, sc = "", nl = "", rp = "", rs = "", item = ""] = m ?? [];
  if (m === null || !NUM_RE.test(item) || SEG_RE.test(`/${rp}/`)) return undefined;
  const authority = parseAuth(nl, sc.toLowerCase() === "https" ? "443" : "80");
  const path = authority !== undefined ? parsePath(rp, authority, true) : undefined;
  if (authority === undefined || path === undefined) return undefined;
  return { authority, path, route: rs.toLowerCase(), item };
}
/** @public */
export function issueFlattenedSpellings(a: string, p: string, item: string): ReadonlySet<string> {
  const f = (s: string, sc: string) => cleanRef(`${sc}://${a}/${p}/${s}/${item}`) ?? "item";
  const all = ["issues", "-/issues"].flatMap((s) => [f(s, "https"), f(s, "http")]);
  const ok = all.filter((x) => x.length < 64 && x.endsWith(`-issues-${item}`));
  return new Set(a === "github.com" ? ok.map((x) => x.toLowerCase()) : ok);
}
function matchFlat(keys: Strs, auth: string, t: T) {
  const flat = issueFlattenedSpellings(auth, t.path, t.item);
  const key = `${t.policyRepo}#${t.policyItem}`;
  const hit = (s: string) => {
    if (flat.has(auth === "github.com" ? s.toLowerCase() : s)) return true;
    const u = parseIssueWebUrl(s);
    return u?.route === "issues" && `${u.authority}/${u.path}#${u.item}` === key;
  };
  return flat.size > 0 && keys.some((k) => k.startsWith("spelling:") && hit(k.slice(9)));
}
const badDeriv = (d: Derivation, auth: string) =>
  (!d.kind.ok && d.kind.code === "contradictory") ||
  (d.kind.ok && d.kind.value === "local") ||
  (!d.route.ok && ["ambiguous", "contradictory", "malformed"].includes(d.route.code)) ||
  (d.route.ok && PR_ROUTES.has(d.route.value.toLowerCase()) && auth !== "github.com");
function matchProven(d: Derivation, t: T) {
  const a = isProven(d.authority) ? parseAuth(d.authority.value, "443") : undefined;
  const p = a !== undefined && isProven(d.path) ? parsePath(d.path.value, a) : undefined;
  return (
    p !== undefined && d.item.ok && d.item.value === t.policyItem && `${a}/${p}` === t.policyRepo
  );
}
function rowMatches(e: Row, t: T, proj: string, al?: Aliases) {
  const [d, auth] = [e.row?.derivation, parseAuth(t.authority, "443") ?? t.authority];
  if (d === undefined || !d.project.ok) return false;
  if (canonProject(d.project.value, al) !== proj || badDeriv(d, auth)) return false;
  if (isProven(d.authority) || isProven(d.path)) return matchProven(d, t);
  const r = d.route;
  return r.ok && r.value.toLowerCase() === "issues" && matchFlat(e.row?.keys ?? [], auth, t);
}
type Scope = Readonly<Record<"canonicalProject" | "base" | "head", string>>;
const covers = (e: Row, t: T, s: Scope, al?: Aliases) =>
  sha(e.base) === s.base && sha(e.head) === s.head && rowMatches(e, t, s.canonicalProject, al);
/** The rows that an edge already granted stands for. */
export function withinLinkedIssue(edge: LinkedIssueEdge, aliases: Aliases): (row: Row) => boolean {
  const issue = parseCanonicalIssueTarget(edge.issueTarget);
  return (row) => issue !== undefined && covers(row, issue, edge, aliases);
}

export function collectLinkedIssueBlockers(r: Rows, ts: Ts, p: string, a?: Aliases): Strs {
  const hit = (e: Row) => e.blocking && ts.some((t) => rowMatches(e, t, p, a));
  return [...new Set(r.flatMap((e, i) => (hit(e) ? [tagOf(e, i)] : [])))];
}
function parseLinks(raw: Links) {
  const all = Array.from(raw ?? [], parseCanonicalIssueTarget);
  const [parsed, seen] = [[] as T[], new Set<string>()];
  for (const t of all) {
    const k = t === undefined ? "" : `${t.policyRepo}\0${t.policyItem}`;
    if (t === undefined || seen.has(k)) continue;
    seen.add(k);
    parsed.push(t);
  }
  return { ok: all.every((t) => t !== undefined), parsed };
}
function diag([reader, cur]: Ctx, digest: string | null, f: string | null, r: Rel, reason: string) {
  if (typeof reader !== "string" || strip(reader) === "" || !isPrintableText(reader))
    throw new PyValueError("reader must be a non-empty printable string");
  const base = { reader, edgeKind: "linked_issue" as const, digest, failedComponent: f };
  return { ...base, relation: r, reason, shadow: r, current: cur ?? undefined };
}
function makeDenier(ctx: Ctx) {
  return <const R extends string>(r: R, c: string, b: Strs = [], u = false) => {
    const id = r === "missing_project" ? U_PROJ : u || b.length > 0 ? U_PROOF : DIST;
    const diagnostic = diag(ctx, null, c, id.relation, r);
    const tail = { reasonCode: r, possibleBlockers: b, hasPossibleBlockers: b.length > 0 };
    return { ...FIXED, granted: false as const, edge: null, identity: id, diagnostic, ...tail };
  };
}
function finishEval(ctx: Ctx, b: readonly [T, T, string, string, string], blks: Strs, o: Opts) {
  const [pr, ch, canonicalProject, base, head] = b;
  const no = makeDenier(ctx);
  if (blks.length > 0) return no("possible_blocker", "blockers", blks, true);
  const scope = { canonicalProject, base, head };
  const ok = (e: Row) => covers(e, ch, scope, o.aliases);
  const hits = o.rows.flatMap((e, i) => (ok(e) ? [[e, tagOf(e, i)] as const] : []));
  const u = (f: (e: Row) => boolean) => [...new Set(hits.filter(([e]) => f(e)).map(([, t]) => t))];
  const uI = u((e) => e.event === "implementation");
  const uR = u((e) => e.event === "review-round" && e.eligibleReview && !e.blocking);
  if (uI.length === 0) return no("missing_implementation", "implementation");
  if (uI.length > 1) return no("ambiguous_implementation", "implementation", [], true);
  if (uR.length === 0) return no("missing_review", "review");
  if (uR.length > 1) return no("ambiguous_review", "review", [], true);
  const [implementationDigest, reviewDigest] = [uI[0] ?? "", uR[0] ?? ""];
  const { normalized: issueTarget, authority, path, item: issueItem } = ch;
  const meta = { ...FIXED, prTarget: pr.normalized, issueTarget, authority, path, issueItem };
  const edge = { ...meta, canonicalProject, base, head, implementationDigest, reviewDigest };
  const diagnostic = diag(ctx, reviewDigest, null, "same", "verified_linked_issue");
  const headOk = { ...FIXED, granted: true as const, edge, identity: VERIFIED, diagnostic };
  return { ...headOk, reasonCode: null, ...NO_BLKS };
}
function evalCore(ctx: Ctx, [prT, prP, vB, vH, lks, src]: Query, o: Opts) {
  const no = makeDenier(ctx);
  const pr = parseCanonicalIssueTarget(prT);
  if (pr === undefined) return no("invalid_pr_target", "pr_target", [], true);
  const proj = canonProject(prP, o.aliases);
  if (proj === undefined) return no("missing_project", "project", [], true);
  const [base, head] = [sha(vB), sha(vH)];
  if (base === undefined || head === undefined || base === head)
    return no("invalid_range", "range", [], true);
  const { ok, parsed } = parseLinks(lks);
  const sameRepo = parsed.filter((t) => t.policyRepo === pr.policyRepo && !sameKey(t, pr));
  const blks = collectLinkedIssueBlockers(o.rows, sameRepo, proj, o.aliases);
  if (src.kind !== "live") return no("not_live", "live_links", blks, true);
  if (!ok) return no("malformed_link", "live_links", blks, true);
  const ch = parsed[0];
  if (ch === undefined) return no("missing_link", "live_links", blks);
  if (parsed.length > 1) return no("multiple_links", "live_links", blks, true);
  if (sameKey(ch, pr)) return no("self_link", "live_links", blks, true);
  if (ch.policyRepo !== pr.policyRepo) return no("repo_mismatch", "repository", blks);
  return finishEval(ctx, [pr, ch, proj, base, head], blks, o);
}
function recheckCore(i: RecheckLinkedIssueEdgeInput) {
  const ctx: Ctx = [i.reader ?? "linked_issue_recheck", i.current];
  const no = makeDenier(ctx);
  const { granted, edge: e, possibleBlockers: pb, hasPossibleBlockers: hb } = i.initial;
  if (!granted || e === null) return no("initial_ungranted", "live_links", pb, hb);
  const [exL, exS] = [i.executionLiveLinks, i.executionSource];
  const iPr = parseCanonicalIssueTarget(e.prTarget);
  const iIss = parseCanonicalIssueTarget(e.issueTarget);
  const { ok, parsed } = parseLinks(exL);
  const repoKey = iPr !== undefined ? iPr.policyRepo : `${e.authority}/${e.path}`;
  const plausible = parsed.filter((t) => t.policyRepo === repoKey);
  if (iIss !== undefined && !plausible.some((t) => sameKey(t, iIss))) plausible.push(iIss);
  const blks = collectLinkedIssueBlockers(i.rows, plausible, e.canonicalProject, i.aliases);
  const fail = <const R extends string>(r: R, c: string) => no(r, c, blks, true);
  if (exS.kind !== "live") return fail("not_live", "live_links");
  const exPr = parseCanonicalIssueTarget(i.executionTarget);
  if (exPr === undefined || iPr === undefined || !sameKey(exPr, iPr))
    return fail("target_drift", "pr_target");
  if (sha(i.executionBase) !== e.base || sha(i.executionHead) !== e.head)
    return fail("range_drift", "range");
  if (!ok) return fail("malformed_link", "live_links");
  const cur = parsed[0];
  if (cur === undefined) return fail("link_removed", "live_links");
  if (parsed.length > 1) return fail("multiple_links", "live_links");
  if (iIss === undefined || !sameKey(cur, iIss)) return fail("link_changed", "live_links");
  return evalCore(ctx, [e.prTarget, e.canonicalProject, e.base, e.head, exL, exS], i);
}

/** @public */
export type LinkedIssueDiagnostic = ReturnType<typeof diag>;
/** @public */
export type EvaluateLinkedIssueEdgeResult = EvalRes;
/** @public */
export type RecheckLinkedIssueEdgeResult = RecheckRes;
/** @public */
export type LinkedIssueEdge = Extract<EvalRes, { granted: true }>["edge"];
/** @public */
export type EvaluateDenialReason = Extract<EvalRes, { granted: false }>["reasonCode"];
/** @public */
export type RecheckDenialReason = Extract<RecheckRes, { granted: false }>["reasonCode"];
export function evaluateLinkedIssueEdge(i: EvaluateLinkedIssueEdgeInput): EvalRes {
  const { prTarget, prProject, verifiedBase, verifiedHead, liveLinks, liveSource } = i;
  return evalCore(
    [i.reader ?? "linked_issue", i.current],
    [prTarget, prProject, verifiedBase, verifiedHead, liveLinks, liveSource],
    i,
  );
}
export const recheckLinkedIssueEdge: (i: RecheckLinkedIssueEdgeInput) => RecheckRes = recheckCore;
