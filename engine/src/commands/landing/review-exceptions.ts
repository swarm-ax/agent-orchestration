// Review exceptions: `_valid_policy_ref`, `valid_waiver`, `applicable_approvals`, `_review_exception_matches`.
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { isMap, type Row } from "../review/projection.ts";
import { isCommitSha } from "../review/refs.ts";
import { Defer, isAscii } from "../review/report-text.ts";
import { validUnexecuted } from "../review/report.ts";
import { need, pyEquals } from "../review/values.ts";
import { parseForgeItem, REPO } from "./forge-item.ts";
import { aliasRepo, validRepoName, type Aliases } from "./identity.ts";

const P = String.raw`[A-Za-z0-9_.~-]+`;
const QUAL = pythonRegex(String.raw`^${P}/${P}(?:/${P})*#[A-Za-z0-9][A-Za-z0-9_.:-]*\Z`);
const T = String.raw`pull/[1-9][0-9]*(?:/(?:files|commits|checks|conversation|changes))?/?(?:[?#]\S*)?\Z`;
const URL_RE = pythonRegex(String.raw`^https?://${REPO}/${T}`, "i");
const RPT_RE = pythonRegex(String.raw`^[a-z][a-z0-9+.-]*://\S+\Z`);
const KEYS = ["repo", "ref", "base", "head", "approval"] as const;
type RepoCtx = { readonly repo: string | null; readonly aliases: Aliases };
type Match = readonly [RepoCtx, ReadonlySet<string>, unknown, string];
type Sh = (r: Row, ok: boolean) => boolean;
type ScalarOf = (parent: object, key: string, value: unknown) => unknown;
export function yamlToPlain(v: unknown, scalar?: ScalarOf, depth?: number): unknown {
  const n = depth ?? 0;
  if (n > 100 || (typeof v === "number" && !Number.isFinite(v))) throw new Defer("bad YAML");
  const child = (parent: object, key: string, val: unknown) =>
    yamlToPlain(scalar === undefined ? val : scalar(parent, key, val), scalar, n + 1);
  if (Array.isArray(v)) return (v as readonly unknown[]).map((x, i) => child(v, String(i), x));
  if (!(v instanceof Map)) return v;
  if (v.has("__proto__")) throw new Defer("__proto__ key");
  const out: Record<string, unknown> = {};
  const map: ReadonlyMap<string, unknown> = v;
  for (const k of map.keys()) out[k] = child(v, k, map.get(k));
  return out;
}
export function validPolicyRef(ref: string): boolean {
  if (!isAscii(ref)) throw new Defer("non-ASCII policy ref");
  const ok = ref === cleanRef(ref) || QUAL.test(ref) || URL_RE.test(ref);
  return ok || parseForgeItem(ref) !== undefined;
}
export function validWaiver(row: unknown): boolean {
  if (!isMap(row)) return false;
  const ks = Object.keys(row).filter((k) => k !== "verification");
  const { repo: rp, ref: rf, base: b, head: h, approval: ap } = row;
  if (ks.length !== 5 || !KEYS.every((k) => ks.includes(k))) return false;
  if (typeof rp !== "string" || typeof rf !== "string" || typeof b !== "string") return false;
  if (typeof h !== "string" || typeof ap !== "string") return false;
  const v = Object.hasOwn(row, "verification") ? validUnexecuted(row.verification) : true;
  if (v === undefined) throw new Defer("non-ASCII waiver verification item");
  if (!v) return false;
  if (!validRepoName(rp) || !validPolicyRef(rf) || !isCommitSha(b) || !isCommitSha(h)) return false;
  if (!isAscii(ap)) throw new Defer("non-ASCII approval URL");
  return RPT_RE.test(ap);
}
export function applicableApprovals(app: unknown, wv?: unknown): readonly unknown[] | undefined {
  if (!Array.isArray(app)) return undefined;
  const w = isMap(wv) ? wv.waiver : undefined;
  const keep = (r: unknown) => !isMap(r) || !Object.hasOwn(r, "verification") || pyEquals(r, w);
  return (app as readonly unknown[]).filter(keep);
}
export function reviewExceptionMatches(row: Row, m: Match, shadow?: Sh): boolean {
  const [ctx, refs, base, head] = m;
  const okR = pyEquals(aliasRepo(need(row, "repo"), ctx.aliases), ctx.repo);
  const okB = pyEquals(need(row, "base"), base ?? null) && pyEquals(need(row, "head"), head);
  if (!okR || !okB) return false;
  const ok = typeof need(row, "ref") === "string" && refs.has(row.ref as string);
  return shadow !== undefined ? shadow(row, ok) : ok;
}
