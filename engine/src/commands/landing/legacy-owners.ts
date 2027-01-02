// Validate every owner before looking up the landing target. Policy keys erase
// .git and default ports, so equality of those keys cannot validate a spelling.
import { preference, strip } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { Defer } from "../review/report-text.ts";
import { policyKey, type ForgeItem } from "./forge-item.ts";
import { pyIsPrintable } from "./forge/forge-text.ts";
import { validRepoName } from "./identity.ts";
import { legacyItemRefs, scopedLegacyRefs } from "./legacy-item-refs.ts";
import type { LegacyOwner } from "./ports.ts";

export const ASSOCIATION_POLICY_HOLD =
  "hold landing; repair preferences.review.legacy_item_refs in assets.yaml";
type Edge = {
  canonicalTarget: string;
  policyKey: string;
  repo: string;
  ref: string;
  scopeKind: "possible" | "unscoped";
};
type Validation = {
  valid: boolean;
  edges: readonly Edge[];
  reasonCode: string | null;
  holdAction: string | null;
};
type Target = Record<"auth" | "path" | "item" | "norm" | "key", string>;
type Seen = { targets: Set<string>; labels: Set<string>; hostless: Map<string, boolean> };

const rx = pythonRegex;
const PATH_S = String.raw`[A-Za-z0-9_.~-]+(?:/[A-Za-z0-9_.~-]+)+`;
const ITEM_S = String.raw`[A-Za-z0-9][A-Za-z0-9_.:-]*`;
const edgeAuth = rx(String.raw`^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?\Z`);
const edgePath = rx(`^${PATH_S}\\Z`);
const edgeItem = rx(`^${ITEM_S}\\Z`);
const numeric = rx(String.raw`^[1-9][0-9]*\Z`);
const digits = rx(String.raw`^[0-9]+\Z`);
const cleanSep = rx("[^A-Za-z0-9._#:-]+", "g");
const landSep = rx("[^a-z0-9]+");
const shortRef = rx(String.raw`^(?:pr[-_ #]+|#)([0-9]+)\Z`, "i");
const hostlessRef = rx(`^(${PATH_S})#(${ITEM_S})\\Z`);
const ROUTES_RE = String.raw`(?:pull-requests|pulls?|merge_requests|issues)`;
const webUrl = rx(
  `^(https?)://([^/?#@\\s]+)/(.+?)(?:/-)?/(${ROUTES_RE})/([0-9]+)(?:/(?:files|commits(?:/[a-fA-F0-9]+)?|changes|diffs|checks|overview|conversation))?/?(?:\\?[^#\\s]*)?(?:#[^\\s]*)?\\Z`,
  "i",
);
const routeSeg = rx(`/${ROUTES_RE}/`, "i");
const flatRoute = rx(`-${ROUTES_RE}-[0-9]+`, "i");
const flatEnd = rx(
  `-(${ROUTES_RE})-([0-9]+)(?:-(?:files|commits(?:-[a-fA-F0-9]+)?|changes|diffs|checks|overview|conversation))?\\Z`,
  "i",
);
const leadingZero = rx(String.raw`^(?:pr[-_ #]+|#)?0[0-9]*\Z`, "i");
const badItem = (s: string) => digits.test(s) && !numeric.test(s);
const safeStr = (v: unknown): v is string =>
  typeof v === "string" && strip(v) !== "" && v === strip(v) && pyIsPrintable(v);
const badSegs = (s: string) => s.split("/").some((p) => p === "." || p === "..");
const fold = (s: string, auth: string) => (auth === "github.com" ? s.toLowerCase() : s);
const fail = (reasonCode: string): Validation => ({
  valid: false,
  edges: [],
  reasonCode,
  holdAction: ASSOCIATION_POLICY_HOLD,
});
const edgeClean = (v: string) =>
  strip(v).replaceAll(cleanSep, "-").split(rx("^-+|-+\\Z")).join("").slice(0, 64) || "item";
const landKey = (v: string) => edgeClean(v).toLowerCase().split(landSep).filter(Boolean).join("-");
function parseAuth(host: string, defPort?: string): string | null {
  const low = host.toLowerCase();
  if (
    !edgeAuth.test(low) ||
    low.includes("..") ||
    (!low.includes(".") && !low.includes(":") && low !== "localhost")
  )
    return null;
  const c = low.indexOf(":");
  const name = c < 0 ? low : low.slice(0, c);
  if (!name || name.endsWith(".")) return null;
  if (c < 0) return name;
  const port = low.slice(c + 1);
  return port.startsWith("0") || port.length > 5 || Number(port) < 1 || Number(port) > 65535
    ? null
    : defPort === port
      ? name
      : `${name}:${port}`;
}
function normPath(raw: string, auth: string, allowGit: boolean): string | null {
  const s = allowGit && raw.endsWith(".git") ? raw.slice(0, -4) : raw;
  return !edgePath.test(s) || badSegs(s) || (!allowGit && s.endsWith(".git"))
    ? null
    : fold(s, auth);
}
function parseTarget(raw: unknown): Target | null {
  if (!safeStr(raw) || raw.includes("@") || raw.includes("://") || raw.includes("?")) return null;
  const h = raw.indexOf("#");
  const [repo, item] = [raw.slice(0, h), raw.slice(h + 1)];
  const sl = repo.indexOf("/");
  if (h < 0 || item.includes("#") || sl < 0 || !edgeItem.test(item) || badItem(item)) return null;
  const auth = parseAuth(repo.slice(0, sl));
  const path = auth === null ? null : normPath(repo.slice(sl + 1), auth, false);
  if (auth === null || path === null) return null;
  const pHost = parseAuth(repo.slice(0, sl), "443") ?? auth;
  return {
    auth,
    path,
    item,
    norm: `${auth}/${path}#${item}`,
    key: `${pHost}/${fold(path, pHost)}#${item}`,
  };
}
function parseWebUrl(raw: string): { route: string; key: string } | null {
  const m = safeStr(raw) ? webUrl.exec(raw) : null;
  if (!m) return null;
  const [, scheme = "", netloc = "", rawPath = "", route = "", item = ""] = m;
  if (!numeric.test(item) || routeSeg.test(`/${rawPath}/`)) return null;
  const auth = parseAuth(netloc, scheme.toLowerCase() === "https" ? "443" : "80");
  const path = auth === null ? null : normPath(rawPath, auth, true);
  return auth !== null && path !== null
    ? { route: route.toLowerCase(), key: `${auth}/${path}#${item}` }
    : null;
}
function labelKeyOf(ref: string, targetAuth: string): string {
  const url = parseWebUrl(ref);
  if (url !== null) return `url:${url.key}`;
  const tgt = parseTarget(ref);
  if (tgt !== null) return `url:${tgt.key}`;
  const hl = hostlessRef.exec(ref);
  return hl !== null ? `${fold(hl[1] ?? "", targetAuth)}#${hl[2] ?? ""}` : landKey(ref);
}
export function matchesOwnerLabel(item: ForgeItem, label: string, ref: unknown): boolean {
  const auth = item.repo.split("/")[0] ?? "";
  return safeStr(ref) && labelKeyOf(label, auth) === labelKeyOf(ref, auth);
}
function validEdgeRef(ref: string): boolean {
  if (!safeStr(ref) || ref.includes("@")) return false;
  if (ref.includes("://")) return parseWebUrl(ref) !== null;
  return (
    parseTarget(ref) !== null ||
    (hostlessRef.test(ref) ? !badSegs(ref.split("#")[0] ?? "") : ref === edgeClean(ref))
  );
}
function flatScope(t: Target, ref: string): "possible" | "unrelated" | "unscoped" {
  const flat = flatEnd.exec(ref);
  if (flat !== null) {
    const [route, num] = [(flat[1] ?? "").toLowerCase(), flat[2] ?? ""];
    if (
      !numeric.test(num) ||
      (digits.test(t.item) && num !== t.item) ||
      (route === "issues" && t.auth !== "github.com")
    )
      return "unrelated";
    const base = ref.slice(0, flat.index + flat[0].indexOf(num) + num.length);
    const exp = ["https", "http"].flatMap((s) =>
      ["", "/-"].map((m) => edgeClean(`${s}://${t.auth}/${t.path}${m}/${route}/${t.item}`)),
    );
    return exp.some((x) => fold(x, t.auth) === fold(base, t.auth)) ? "possible" : "unrelated";
  }
  const h = ref.lastIndexOf("#");
  if (h < 0) return "unscoped";
  const [pre, suf] = [ref.slice(0, h), ref.slice(h + 1)];
  if (badItem(suf) || (digits.test(suf) && digits.test(t.item) && suf !== t.item))
    return "unrelated";
  if (pre.includes(".") && fold(pre, t.auth) !== fold(edgeClean(`${t.auth}/${t.path}`), t.auth))
    return "unrelated";
  return landKey(ref) === landKey(t.norm) ? "possible" : "unscoped";
}
function hostlessScope(t: Target, rawPath: string, item: string): "possible" | "unrelated" {
  const h = parseAuth(t.auth, "443") ?? t.auth;
  const np = badItem(item) ? null : normPath(rawPath, h, true);
  return np !== null && `${h}/${np}#${item}` === t.key ? "possible" : "unrelated";
}
function ownerScope(t: Target, ref: string): "canonical" | "possible" | "unrelated" | "unscoped" {
  if (ref === t.norm) return "canonical";
  if (ref.includes("://")) {
    const u = parseWebUrl(ref);
    return u?.key === t.key && (u.route !== "issues" || t.auth === "github.com")
      ? "possible"
      : "unrelated";
  }
  const p = parseTarget(ref);
  if (p !== null)
    return p.key !== t.key ? "unrelated" : p.norm === t.norm ? "canonical" : "possible";
  const hl = hostlessRef.exec(ref);
  if (hl !== null) return hostlessScope(t, hl[1] ?? "", hl[2] ?? "");
  const s = shortRef.exec(ref);
  if (s !== null)
    return numeric.test(s[1] ?? "") && (!digits.test(t.item) || s[1] === t.item)
      ? "possible"
      : "unrelated";
  return flatScope(t, ref);
}
function addHostless(seen: Map<string, boolean>, ref: string, isGh: boolean): boolean {
  const h = ref.lastIndexOf("#");
  const folded = h < 0 ? ref.toLowerCase() : ref.slice(0, h).toLowerCase() + ref.slice(h);
  const prev = seen.get(folded);
  if (prev !== undefined && (prev || isGh)) return false;
  seen.set(folded, isGh);
  return true;
}
const isGh = (k: string) => k.startsWith("github.com/");
const isHostless = (r: string) => r.includes("/") && !r.includes("://");
function checkOne(rawTarget: unknown, rawEntry: unknown, seen: Seen): Edge | string {
  const t = parseTarget(rawTarget);
  if (t === null) return "invalid_target";
  if (seen.targets.has(t.key)) return "duplicate_target";
  const pair =
    rawEntry instanceof Map && rawEntry.size === 2 && rawEntry.has("repo") && rawEntry.has("ref");
  if (!pair) return "malformed_entry";
  const [repo, ref] = [rawEntry.get("repo") as unknown, rawEntry.get("ref") as unknown];
  if (typeof repo !== "string" || !validRepoName(repo)) return "invalid_repo";
  if (typeof ref !== "string" || !validEdgeRef(ref)) return "invalid_ref";
  const scope = ownerScope(t, ref);
  if (scope !== "possible" && scope !== "unscoped") return "conflicting_identity";
  const lk = labelKeyOf(ref, t.auth);
  if (!lk || lk === "current-task") return "invalid_ref";
  if (
    seen.labels.has(lk) ||
    (hostlessRef.test(ref) && !addHostless(seen.hostless, ref, isGh(t.key)))
  )
    return "duplicate_label";
  seen.targets.add(t.key);
  seen.labels.add(lk);
  return { canonicalTarget: t.norm, policyKey: t.key, repo, ref, scopeKind: scope };
}
const okOwners = (edges: Edge[]): Validation => ({
  valid: true,
  edges,
  reasonCode: null,
  holdAction: null,
});
export function validateLegacyOwners(assets: Parameters<typeof preference>[0]): Validation {
  if (scopedLegacyRefs(assets)) return fail("harness_override");
  const raw = preference(assets, "review.legacy_item_refs");
  if (raw === undefined) return okOwners([]);
  if (!(raw instanceof Map)) return fail("malformed_map");
  const seen: Seen = { targets: new Set(), labels: new Set(), hostless: new Map() };
  const edges: Edge[] = [];
  for (const [k, v] of raw.entries()) {
    const res = checkOne(k, v, seen);
    if (typeof res === "string") return fail(res);
    edges.push(res);
  }
  return okOwners(edges);
}
function supportedOwner(item: ForgeItem, ref: string): boolean {
  const key = policyKey(item);
  if (ref.includes("://")) {
    const u = validEdgeRef(ref) ? parseWebUrl(ref) : null;
    return u !== null && u.route === "pull" && u.key === key;
  }
  if (ref.includes("/")) {
    const pre = ref.split("/")[0] ?? "";
    const hostQ = ref.split("/").length > 2 && (pre.includes(".") || pre === "localhost");
    return !hostQ && ref === key.slice(key.indexOf("/") + 1);
  }
  if (flatRoute.test(ref) || leadingZero.test(ref)) return false;
  const idx = ref.lastIndexOf("#");
  return idx < 0 || (!ref.slice(0, idx).includes(".") && ref.slice(idx + 1) === item.itemId);
}
export function validatedOwners(assets: Parameters<typeof preference>[0]): readonly LegacyOwner[] {
  const value = preference(assets, "review.legacy_item_refs");
  if (value === undefined) return [];
  const owners = legacyItemRefs(value);
  if (!owners) throw new Defer("invalid legacy item map");
  const hostless = new Map<string, boolean>();
  for (const { item, row } of owners) {
    if (parseTarget(`${item.repo}#${item.itemId}`) === null || !supportedOwner(item, row.ref))
      throw new Defer("legacy owner scope");
    if (isHostless(row.ref) && !addHostless(hostless, row.ref, isGh(policyKey(item))))
      throw new Defer("duplicate legacy path");
  }
  return owners;
}
