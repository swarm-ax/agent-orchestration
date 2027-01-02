// Pure verified-forge matching for native `scope` (Slice 2, Refs #618).
// Mirrors Python's `orch_gate_identity_refs._decode`, `orch_gate_identity_sources.derive`,
// `orch_gate_identity_kind.classify_pair`, and `orch_gate_identity_scope.project_scope`
// without touching git or the filesystem (safe under `ctx.locked === true`).
import { ambiguousPath, safeAsciiLabel } from "../../host/item-relation.ts";
import { pyShown } from "../assets/probe-text.ts";
import { isPrintableText } from "../landing/forge/forge-text.ts";
import { complete, derive, type SourceRow } from "../shared/identity-sources.ts";
import { pythonRegex, repoKey, type PyJson, type PyObject } from "./round-adapters.ts";
import { rawClaim } from "./round-claim.ts";
import { asPyRow, decodeRow, directHit, routeBad } from "./round-scope.ts";
import * as sr from "./scope-ref.ts";

export { pyShown };
export { cleanRef, POS_INT, reviewGit, type ResolvedScopeRef } from "./scope-ref.ts";

const BLOCKING_RESULTS = new Set<unknown>(
  "findings blocking blocked fail failed redesign hold error".split(" "),
);
const DISALLOWED_FIELDS =
  "amendment_of amends parent_digest parent_row_id parent_conflict pin pinned disputed_authorship author_conflict cap_decision obligation disappearing_obligation obligations blocking".split(
    " ",
  );

const PATH_PREFIX = pythonRegex(String.raw`^(?:[/~\\]|\.\.?/|[A-Za-z]:[\\/])`);
const FLAT_PREFIX = pythonRegex(String.raw`^https?:-`, "i");
const FLAT_TAIL = pythonRegex(
  String.raw`^(?:-|---)(?:pull-requests|pulls?|merge_requests|issues)-([1-9][0-9]*)(?:-(?:files|commits(?:-[a-fA-F0-9]+)?|changes|diffs|checks|overview))?\Z`,
  "i",
);

export const isPlainControlFree = (e: PyObject): boolean => {
  if (DISALLOWED_FIELDS.some((k) => Boolean(e.get(k)))) return false;
  const links: unknown = e.get("linked_issues");
  if (links !== undefined && links !== null && (!Array.isArray(links) || links.length > 0))
    return false;
  const findings: unknown = e.get("findings");
  if (Array.isArray(findings) && findings.length > 0) return false;
  const result = e.get("result");
  return !(typeof result === "string" && BLOCKING_RESULTS.has(result.toLowerCase()));
};

function hasPercent(value: unknown): boolean {
  if (typeof value === "string") return value.includes("%");
  if (Array.isArray(value)) return value.some(hasPercent);
  if (value instanceof Map) {
    for (const item of value.values()) if (hasPercent(item)) return true;
  }
  return false;
}

/** Exact Python `orch_gate_identity_refs.shadow_match` advisory label formatting. */
function scopeAdvisoryLabel(raw: string, r: sr.ResolvedScopeRef): string {
  let label = sr.strip(raw);
  if (!isPrintableText(label) || label.includes("@") || PATH_PREFIX.test(label)) label = "item";
  if (raw.includes("://")) label = r.claimName !== "" ? `${r.claimName}#${r.itemId}` : "unverified";
  return pyShown(label, 160);
}

function foldHostPrefix(value: string, auth: string, isGh: boolean): string {
  if (isGh) return value.toLowerCase();
  const sep = value[auth.length];
  if (
    value.length > auth.length &&
    (sep === "/" || sep === "-") &&
    value.slice(0, auth.length).toLowerCase() === auth
  )
    return auth + value.slice(auth.length);
  return value;
}

function labelMatchesForge(label: string, auth: string, path: string, itemId: string): boolean {
  const isGh = auth.toLowerCase() === "github.com";
  const repo = `${auth}/${path}`;
  if (label.includes("://")) {
    const cl = rawClaim(label);
    return cl !== undefined && cl[0] === repo && cl[2] === itemId;
  }
  if (FLAT_PREFIX.test(label)) {
    const cleanRepo = sr.cleanRef(repo);
    if (cleanRepo === null) return false;
    const rest = label.slice(label.indexOf(":-") + 2);
    if (rest.length <= cleanRepo.length) return false;
    const prefix = foldHostPrefix(rest.slice(0, cleanRepo.length), auth, isGh);
    if (prefix !== (isGh ? cleanRepo.toLowerCase() : cleanRepo)) return false;
    const tail = FLAT_TAIL.exec(rest.slice(cleanRepo.length));
    return tail !== null && tail[1] === itemId;
  }
  const norm = (s: string) => foldHostPrefix(s, auth, isGh);
  const forms = [
    `${repo}#${itemId}`,
    `${repo}.git#${itemId}`,
    `${path}#${itemId}`,
    `${path}.git#${itemId}`,
  ];
  const expected = new Set<string>();
  for (const form of forms) {
    expected.add(norm(form));
    const cleaned = sr.cleanRef(form);
    if (cleaned !== null) expected.add(norm(cleaned));
  }
  return expected.has(norm(label));
}

type ForgeTarget = {
  readonly repo: string;
  readonly auth: string;
  readonly path: string;
  readonly item: string;
  readonly kind: string;
  readonly isGh: boolean;
  readonly reqSrc: SourceRow;
  readonly canon: (raw: unknown) => string | null;
};

function forgeCoords(src: SourceRow): readonly [string, string, string, string] | undefined {
  const d = src.derivation;
  if (!complete(d) || routeBad(src) || !d.authority.ok || !d.path.ok || !d.item.ok || !d.kind.ok)
    return undefined;
  return [d.authority.value, d.path.value, d.item.value, d.kind.value];
}

function sameCanonRepo(rawRepo: unknown, target: ForgeTarget): boolean {
  if (typeof rawRepo !== "string" || sr.strip(rawRepo) === "" || !isPrintableText(rawRepo))
    return false;
  return (
    rawRepo === target.repo ||
    (repoKey(rawRepo) === rawRepo && target.canon(rawRepo) === target.repo)
  );
}

function matchesEntry(entry: PyObject, target: ForgeTarget): boolean {
  if (entry.get("event") === "review-cap" && !entry.has("ref_identity")) return false;
  if (
    !isPlainControlFree(entry) ||
    hasPercent(entry.get("ref")) ||
    hasPercent(entry.get("ref_identity"))
  )
    return false;
  if (!sameCanonRepo(entry.get("repo"), target)) return false;
  const label = entry.get("ref");
  if (!safeAsciiLabel(label) || sr.strip(label) === "" || label.toLowerCase() === "item")
    return false;
  if (
    Array.from(label).length === 64 ||
    !labelMatchesForge(label, target.auth, target.path, target.item)
  )
    return false;
  const candDec = decodeRow(entry);
  if (candDec === undefined) return false;
  const candSrc = derive(entry, () => candDec);
  const coords = forgeCoords(candSrc);
  if (coords === undefined) return false;
  const [hit, prefixOnly] = directHit(target.reqSrc, candSrc);
  if (!hit || prefixOnly) return false;
  return (
    coords[0] === target.auth &&
    coords[1] === target.path &&
    coords[2] === target.item &&
    (target.isGh || coords[3] === target.kind)
  );
}

export interface VerifiedForgeMatcher {
  readonly advisory: string;
  matches(entry: PyObject): boolean;
}

/** Builds a pure per-scan verified-forge matcher for `scope-prior` and `scope-related`. */
export function createVerifiedForgeMatcher(
  row: { readonly repo: string },
  raw: string,
  r: sr.ResolvedScopeRef,
  canon: (raw: unknown) => string | null,
): VerifiedForgeMatcher | undefined {
  if (!r.verified || !r.hasClaim || !sr.POS_INT.test(r.itemId)) return undefined;
  const { authority, repo_path: repoPath, kind } = r.identity;
  if (
    (kind !== "pr" && kind !== "issue") ||
    typeof authority !== "string" ||
    typeof repoPath !== "string" ||
    raw.includes("%") ||
    ambiguousPath(repoPath)
  )
    return undefined;
  const reqMap = new Map<string, PyJson>([
    ["repo", row.repo],
    ["ref", sr.cleanRef(raw) ?? "item"],
    ["ref_identity", asPyRow(r.identity)],
  ]);
  const reqDec = decodeRow(reqMap);
  const reqSrc = derive(reqMap, () => reqDec, { raw });
  const coords = forgeCoords(reqSrc);
  if (coords === undefined) return undefined;
  const [auth, path, item, reqKind] = coords;
  const target: ForgeTarget = {
    repo: row.repo,
    auth,
    path,
    item,
    kind: reqKind,
    isGh: auth.toLowerCase() === "github.com",
    reqSrc,
    canon,
  };
  return {
    advisory: `advisory: ${scopeAdvisoryLabel(raw, r)} (scope) current=distinct shadow=same\n`,
    matches: (entry) => matchesEntry(entry, target),
  };
}
