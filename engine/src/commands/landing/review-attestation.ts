// Attestation verification: `_valid_attestation`, `_review_effective`, `status_digest`, `valid_status`.
import * as sel from "../../reviewer-selection/entry.ts";
import { parsePme } from "../review/ledger-fields.ts";
import { isMap, truthy, type Row } from "../review/projection.ts";
import { Defer, isAscii } from "../review/report-text.ts";
import { sameRun, shown } from "../review/resolutions.ts";
import * as rm from "../review/review-models.ts";
import { need, pyEquals } from "../review/values.ts";
import { fingerprint } from "./args.ts";
import { PyOSError, PyValueError } from "./forge/errors.ts";
import { repoAliases, type Aliases } from "./identity.ts";

const SK = "host_id idempotency_key skill_version exact_run ref_shadow _ledger_order checkout_head";
const SKIP = new Set(SK.split(" "));
export { shown, truthy };
export function reviewPref(assets: Cat, key: string): unknown {
  const pr = assets.get("preferences");
  const rv = pr instanceof Map ? pr.get("review") : undefined;
  return rv instanceof Map ? rv.get(key) : undefined;
}
type Cat = sel.Catalog;
type Role = "reviewer" | "implementer";
type Eff = readonly [string, sel.CatalogModel] | null;
type Target = readonly [Row, Row, string, unknown, { repo: string; itemId: string } | null];
type AP = AttestPol;
export type Attest = { readonly signal: Row; readonly reviewer: Row; readonly implementer: Row };
export type AttestPol = { signal: string; parsed: Row; assets: Cat; repo: string | null };
export type AttestPorts = {
  readonly ledgerAttempt: (repo: string | null, ref: unknown, role: Role, aliases: Aliases) => Row;
  readonly statusCorrection?: (rev: Row) => { readonly ok: boolean; readonly correction: unknown };
};
const hex = (c: number): boolean => (c >= 48 && c <= 57) || (c >= 97 && c <= 102);
function isSha(s: string): boolean {
  if (s.length !== 40 && s.length !== 64) return false;
  for (let i = 0; i < s.length; i++) if (!hex(s.charCodeAt(i))) return false;
  return true;
}
export function reviewEffective(att: Row, cat: Cat): Eff {
  if (!isMap(att.select) || !truthy(att.select)) return null;
  const c = isMap(att.complete) ? att.complete : undefined;
  const p = parsePme(c !== undefined && truthy(c.effective) ? c.effective : att.select.effective);
  const m = p === undefined ? undefined : rm.resolveReviewModel(cat, p[1], true);
  return p === undefined || m === undefined ? null : [p[0], m];
}
export function statusDigest(review: Row, correction: unknown): string {
  if (Object.hasOwn(review, "__proto__")) throw new Defer("__proto__ key");
  const fields: Record<string, unknown> = {};
  for (const k of Object.keys(review)) if (!SKIP.has(k)) fields[k] = review[k];
  return fingerprint({ review: fields, correction } as Parameters<typeof fingerprint>[0]);
}
export function validStatus(ev: Row, r: Row, head: string, corr: unknown): boolean {
  if (!Array.isArray(ev.statuses) || r.role !== "reviewer") return false;
  const sig = need(ev, "signal");
  const want = typeof sig === "string" && sig.startsWith("status:") ? sig.slice(7) : sig;
  for (const st of ev.statuses as readonly unknown[]) {
    if (!isMap(st) || typeof st.context !== "string") return false;
    if (st.context !== want) continue;
    const a = pyEquals(st.head ?? null, head) && pyEquals(r.head ?? null, head);
    const b = st.state === "success" && pyEquals(st.producer ?? null, ev.posted_by ?? null);
    const c = sameRun(st.run_id, r.run_id) && truthy(r.family) && r.relation === "cross-family";
    return a && b && c && st.description === "v2 review=" + statusDigest(r, corr);
  }
  return false;
}
function modelsOk(r: Eff, i: Eff, m: sel.CatalogModel | undefined, rev: Row, sf: unknown): boolean {
  if (r === null || i === null || m === undefined) return false;
  const [mid, fam] = [rm.modelId(m), sel.family(i[1])];
  const ok = mid === rev.model && rm.freshContextEligible(i[1], r[1]) && r[0] === rev.provider;
  const same = sel.family(r[1]) === fam && !pyEquals(fam ?? null, sf ?? null);
  return ok && rm.modelId(r[1]) === mid && rm.modelId(i[1]) === rev.implementer && !same;
}
function evHeaderOk(t: Target, p: AP, ref: unknown): boolean {
  const [ev, rev, head, , item] = t;
  const okT = (item === null && !Object.hasOwn(ev, "target")) || pyEquals(ev.target ?? null, ref);
  if (!okT) return false;
  if (typeof ev.head === "string" && !isAscii(ev.head)) throw new Defer("non-ASCII head");
  const hOk = typeof ev.head === "string" && ev.head.toLowerCase() === head;
  const rOk = (truthy(rev.base) || pyEquals(rev.head ?? null, head)) && hOk;
  const sOk = pyEquals(ev.signal ?? null, p.signal) && sameRun(rev.run_id, ev.run_id);
  return rOk && sOk && truthy(rev.provider) && pyEquals(rev.provider, ev.provider ?? null);
}
function postedOk(ev: Row, rev: Row, head: string, p: AP, io: AttestPorts): boolean {
  const hasP = Object.hasOwn(p.parsed, "Review-attest");
  const ch = hasP ? p.parsed["Review-attest"] : reviewPref(p.assets, "attest");
  const oBase = ev.posted_by === "orchestrator" && ch === "orchestrator-with-run-id";
  const oOk = oBase && truthy(rev.report) && pyEquals(ev.report ?? null, rev.report);
  const ok = ev.posted_by === "reviewer" ? sameRun(ev.author_run_id, need(rev, "run_id")) : oOk;
  if (!ok || !p.signal.startsWith("status:review/cross-family/")) return ok;
  const c = io.statusCorrection?.(rev) ?? null;
  return (c === null || c.ok) && validStatus(ev, rev, head, c === null ? null : c.correction);
}
export function validAttestation(t: Target, p: AP, cat: Cat, io: AttestPorts): Attest | null {
  const [ev, rev, head, sf, item] = t;
  if (!truthy(ev) || !isSha(head)) return null;
  const ref = item !== null ? `${item.repo}#${item.itemId}` : need(rev, "ref");
  if (!evHeaderOk(t, p, ref)) return null;
  let [rA, iA]: [Row, Row] = [{}, {}];
  try {
    const al = repoAliases(p.assets);
    rA = io.ledgerAttempt(p.repo, ref, "reviewer", al);
    iA = io.ledgerAttempt(p.repo, ref, "implementer", al);
  } catch (e) {
    if (e instanceof PyOSError || e instanceof PyValueError) return null;
    throw e;
  }
  const [rEff, iEff] = [reviewEffective(rA, cat), reviewEffective(iA, cat)];
  if (!modelsOk(rEff, iEff, rm.resolveReviewModel(cat, ev.model), rev, sf)) return null;
  return postedOk(ev, rev, head, p, io) ? { signal: ev, reviewer: rA, implementer: iA } : null;
}
