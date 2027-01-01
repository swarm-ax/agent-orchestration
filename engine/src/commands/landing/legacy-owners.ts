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
  readonly canonicalTarget: string;
  readonly policyKey: string;
  readonly repo: string;
  readonly ref: string;
  readonly scopeKind: "possible" | "unscoped";
};
type Validation =
  | {
      readonly valid: true;
      readonly edges: readonly Edge[];
      readonly reasonCode: null;
      readonly holdAction: null;
    }
  | {
      readonly valid: false;
      readonly edges: readonly [];
      readonly reasonCode: string;
      readonly holdAction: typeof ASSOCIATION_POLICY_HOLD;
    };
type Target = {
  readonly auth: string;
  readonly path: string;
  readonly item: string;
  readonly norm: string;
  readonly key: string;
};
type Seen = {
  readonly targets: Set<string>;
  readonly labels: Set<string>;
  readonly hostless: Map<string, boolean>;
};

const edgeAuth = pythonRegex(String.raw`^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?\Z`);
const edgePath = pythonRegex(String.raw`^[A-Za-z0-9_.~-]+(?:/[A-Za-z0-9_.~-]+)+\Z`);
const edgeItem = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9_.:-]*\Z`);
const numeric = pythonRegex(String.raw`^[1-9][0-9]*\Z`);
const digits = pythonRegex(String.raw`^[0-9]+\Z`);
const cleanSep = pythonRegex("[^A-Za-z0-9._#:-]+", "g");
const landSep = pythonRegex("[^a-z0-9]+");
const shortRef = pythonRegex(String.raw`^(?:pr[-_ #]+|#)([0-9]+)\Z`, "i");
const hostlessRef = pythonRegex(
  String.raw`^([A-Za-z0-9_.~-]+(?:/[A-Za-z0-9_.~-]+)+)#([A-Za-z0-9][A-Za-z0-9_.:-]*)\Z`,
);
const webUrl = pythonRegex(
  String.raw`^(https?)://([^/?#@\s]+)/(.+?)(?:/-)?/(pull-requests|pulls?|merge_requests|issues)/([0-9]+)` +
    String.raw`(?:/(?:files|commits(?:/[a-fA-F0-9]+)?|changes|diffs|checks|overview|conversation))?/?(?:\?[^#\s]*)?(?:#[^\s]*)?\Z`,
  "i",
);
const routeSeg = pythonRegex(String.raw`/(?:pull-requests|pulls?|merge_requests|issues)/`, "i");
const flatRoute = pythonRegex("-(pull-requests|pulls?|merge_requests|issues)-[0-9]+", "i");
const flatEnd = pythonRegex(
  String.raw`-(pull-requests|pulls?|merge_requests|issues)-([0-9]+)` +
    String.raw`(?:-(?:files|commits(?:-[a-fA-F0-9]+)?|changes|diffs|checks|overview|conversation))?\Z`,
  "i",
);
const leadingZero = pythonRegex(String.raw`^(?:pr[-_ #]+|#)?0[0-9]*\Z`, "i");

const safeStr = (v: unknown): v is string =>
  typeof v === "string" && strip(v) !== "" && v === strip(v) && pyIsPrintable(v);
// Matches Python `_edge_clean_ref`: keeps `a:4242/...` prefixes (unlike generic `cleanRef`).
function edgeClean(v: string): string {
  const s = strip(v).replaceAll(cleanSep, "-");
  let [a, b] = [0, s.length];
  while (s[a] === "-") a++;
  while (b > a && s[b - 1] === "-") b--;
  return s.slice(a, Math.min(b, a + 64)) || "item";
}
const landKey = (v: string) => edgeClean(v).toLowerCase().split(landSep).filter(Boolean).join("-");
const fail = (reasonCode: string): Validation => ({
  valid: false,
  edges: [],
  reasonCode,
  holdAction: ASSOCIATION_POLICY_HOLD,
});
const badSegs = (s: string) => s.split("/").some((p) => p === "." || p === "..");
const foldHostless = (ref: string) => {
  const h = ref.lastIndexOf("#");
  return h < 0 ? ref.toLowerCase() : ref.slice(0, h).toLowerCase() + ref.slice(h);
};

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
  if (port.startsWith("0") || port.length > 5 || Number(port) < 1 || Number(port) > 65535)
    return null;
  return defPort === port ? name : `${name}:${port}`;
}

function normPath(raw: string, auth: string, allowGit: boolean): string | null {
  const s = allowGit && raw.endsWith(".git") ? raw.slice(0, -4) : raw;
  if (!edgePath.test(s) || badSegs(s) || (!allowGit && s.endsWith(".git"))) return null;
  return auth === "github.com" ? s.toLowerCase() : s;
}

function parseTarget(raw: unknown): Target | null {
  if (!safeStr(raw) || raw.includes("@") || raw.includes("://") || raw.includes("?")) return null;
  const h = raw.indexOf("#");
  if (h < 0 || raw.indexOf("#", h + 1) >= 0) return null;
  const [repo, item] = [raw.slice(0, h), raw.slice(h + 1)];
  const sl = repo.indexOf("/");
  if (sl < 0 || !edgeItem.test(item) || (digits.test(item) && !numeric.test(item))) return null;
  const auth = parseAuth(repo.slice(0, sl));
  const path = auth === null ? null : normPath(repo.slice(sl + 1), auth, false);
  if (auth === null || path === null) return null;
  const pHost = parseAuth(repo.slice(0, sl), "443") ?? auth;
  return {
    auth,
    path,
    item,
    norm: `${auth}/${path}#${item}`,
    key: `${pHost}/${pHost === "github.com" ? path.toLowerCase() : path}#${item}`,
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
  if (tgt !== null) return tgt.key;
  const hl = hostlessRef.exec(ref);
  if (hl !== null)
    return `${targetAuth === "github.com" ? (hl[1] ?? "").toLowerCase() : (hl[1] ?? "")}#${hl[2] ?? ""}`;
  return landKey(ref);
}

function validEdgeRef(ref: string): boolean {
  if (!safeStr(ref) || ref.includes("@")) return false;
  if (ref.includes("://")) return parseWebUrl(ref) !== null;
  if (parseTarget(ref) !== null) return true;
  return hostlessRef.test(ref) ? !badSegs(ref.split("#")[0] ?? "") : ref === edgeClean(ref);
}

const sameFold = (a: string, b: string, auth: string) =>
  auth === "github.com" ? a.toLowerCase() === b.toLowerCase() : a === b;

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
    return exp.some((x) => sameFold(x, base, t.auth)) ? "possible" : "unrelated";
  }
  const h = ref.lastIndexOf("#");
  if (h < 0) return "unscoped";
  const [pre, suf] = [ref.slice(0, h), ref.slice(h + 1)];
  if (digits.test(suf) && (!numeric.test(suf) || (digits.test(t.item) && suf !== t.item)))
    return "unrelated";
  if (pre.includes(".") && !sameFold(pre, edgeClean(`${t.auth}/${t.path}`), t.auth))
    return "unrelated";
  return landKey(ref) === landKey(t.norm) ? "possible" : "unscoped";
}

function hostlessScope(t: Target, rawPath: string, item: string): "possible" | "unrelated" {
  const h = parseAuth(t.auth, "443") ?? t.auth;
  const np = digits.test(item) && !numeric.test(item) ? null : normPath(rawPath, h, true);
  return np !== null && `${h}/${np}#${item}` === t.key ? "possible" : "unrelated";
}

function ownerScope(t: Target, ref: string): "canonical" | "possible" | "unrelated" | "unscoped" {
  if (ref === t.norm) return "canonical";
  if (ref.includes("://")) {
    const u = parseWebUrl(ref);
    const bad = u === null || u.key !== t.key || (u.route === "issues" && t.auth !== "github.com");
    return bad ? "unrelated" : "possible";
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

function recordHostless(ref: string, t: Target, seen: Seen): boolean {
  const hl = hostlessRef.exec(ref);
  if (hl === null) return true;
  const [folded, isGh] = [
    `${(hl[1] ?? "").toLowerCase()}#${hl[2] ?? ""}`,
    t.key.startsWith("github.com/"),
  ];
  const prev = seen.hostless.get(folded);
  if (prev !== undefined && (prev || isGh)) return false;
  seen.hostless.set(folded, isGh);
  return true;
}

function checkOne(rawTarget: unknown, rawEntry: unknown, seen: Seen): Edge | string {
  const t = parseTarget(rawTarget);
  if (t === null) return "invalid_target";
  if (seen.targets.has(t.key)) return "duplicate_target";
  if (
    !(rawEntry instanceof Map) ||
    rawEntry.size !== 2 ||
    !rawEntry.has("repo") ||
    !rawEntry.has("ref")
  )
    return "malformed_entry";
  const [repo, ref] = [rawEntry.get("repo") as unknown, rawEntry.get("ref") as unknown];
  if (typeof repo !== "string" || !validRepoName(repo)) return "invalid_repo";
  if (typeof ref !== "string" || !validEdgeRef(ref)) return "invalid_ref";
  const scope = ownerScope(t, ref);
  if (scope !== "possible" && scope !== "unscoped") return "conflicting_identity";
  const lk = labelKeyOf(ref, t.auth);
  if (!lk || lk === "current-task") return "invalid_ref";
  if (seen.labels.has(lk) || !recordHostless(ref, t, seen)) return "duplicate_label";
  seen.targets.add(t.key);
  seen.labels.add(lk);
  return { canonicalTarget: t.norm, policyKey: t.key, repo, ref, scopeKind: scope };
}

/** Pure port of `orch_gate_identity_edges.validate_legacy_item_refs_map` (with harness override check). */
export function validateLegacyOwners(assets: Parameters<typeof preference>[0]): Validation {
  if (scopedLegacyRefs(assets)) return fail("harness_override");
  const raw = preference(assets, "review.legacy_item_refs");
  if (raw === undefined) return { valid: true, edges: [], reasonCode: null, holdAction: null };
  if (!(raw instanceof Map)) return fail("malformed_map");
  const seen: Seen = { targets: new Set(), labels: new Set(), hostless: new Map() };
  const edges: Edge[] = [];
  for (const [k, v] of raw.entries()) {
    const res = checkOne(k, v, seen);
    if (typeof res === "string") return fail(res);
    edges.push(res);
  }
  return { valid: true, edges, reasonCode: null, holdAction: null };
}

function supportedTarget(item: ForgeItem): boolean {
  const sl = item.repo.indexOf("/");
  const [host, path] = [item.repo.slice(0, sl), item.repo.slice(sl + 1).split("/")];
  return (
    sl > 0 &&
    parseAuth(host) !== null &&
    path.length >= 2 &&
    !path.some((p) => p === "." || p === "..") &&
    !item.repo.endsWith(".git") &&
    !leadingZero.test(item.itemId)
  );
}

function supportedOwner(item: ForgeItem, ref: string): boolean {
  const key = policyKey(item);
  if (ref.includes("://")) {
    // Only `/pull/` URLs match both `_legacy_item_refs` and `_edge_owner_scope`;
    // `/issues/` URLs disagree across the two Python oracles and keep deferring.
    const u = parseWebUrl(ref);
    return u !== null && u.route === "pull" && u.key === key;
  }
  // Host-qualified spellings (e.g. `.git#7`) can disagree across the two Python
  // oracles; admit only the exact hostless path.
  if (ref.includes("/")) {
    const pre = ref.split("/")[0] ?? "";
    if (ref.split("/").length > 2 && (pre.includes(".") || pre === "localhost")) return false;
    return ref === key.slice(key.indexOf("/") + 1);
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
    if (!supportedTarget(item) || !supportedOwner(item, row.ref))
      throw new Defer("legacy owner scope");
    if (row.ref.includes("/") && !row.ref.includes("://")) {
      const [folded, isGh] = [foldHostless(row.ref), policyKey(item).startsWith("github.com/")];
      const prev = hostless.get(folded);
      if (prev !== undefined && (prev || isGh)) throw new Defer("duplicate legacy path");
      hostless.set(folded, isGh);
    }
  }
  return owners;
}
