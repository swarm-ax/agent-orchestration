// Closed, additive helper for mixed forge shorthand & GitHub hyphenated ref spellings (#618).
// Mirrors Python `orch_gate_identity_kind.py:214-244` + `classify_row`/`classify_pair` for
// `KindClass.SHORTHAND`, delegating GitHub hyphenated/unresolved cases to `mixed-github-hyphen.ts`.
import type { Decoded, SourceRow } from "../shared/identity-sources.ts";
import {
  matchGhShorthand,
  matchGhUnproven,
  unprovenStored,
  type ForgeCoords,
  type MixedExtra,
  type MixedForgeEntry,
  type MixedForgeReq,
  type MixedRes,
} from "./mixed-github-hyphen.ts";
import * as ad from "./round-adapters.ts";
import { rawClaim } from "./round-claim.ts";

export { rawClaim };
export {
  allowRow,
  isExactUnresolved,
  mixedBudget,
  summarizeUnresolved,
  type MixedBudget,
  type MixedForgeEntry,
  type MixedForgeReq,
  type MixedRes,
  type UnresolvedSummary,
} from "./mixed-github-hyphen.ts";

const NUM = ad.pythonRegex(String.raw`^[1-9][0-9]*\Z`);
const CLEAN = ad.pythonRegex(String.raw`[^A-Za-z0-9._#:-]+`, "g");
const DASH = ad.pythonRegex(String.raw`^-+|-+\Z`, "g");
const PATH_PREFIX = ad.pythonRegex(String.raw`^(?:[/~]|[A-Za-z]:[/\\]|\.)`);
const PROVEN_REPO_SOURCES = new Set(["fetch", "live"]);
const FORBIDDEN_SHAPES = ["web", "flattened", "candidate", "transport", "pr", "short", "local"];

/** Matches Python `_clean_spelling` (orch_gate_identity_kind.py:10,187-188), without basename. */
export function cleanSpelling(value: string): string {
  return ad.strip(value).replaceAll(CLEAN, "-").replaceAll(DASH, "").slice(0, 64) || "item";
}

/**
 * Matches Python `orch_gate_identity_kind._normalize_spelling_host` / `fold` (:214-224):
 * GitHub folds the entire spelling; other hosts lowercase only the host prefix before `/`.
 */
function foldSpelling(authority: string, text: string): string {
  if (authority === "github.com") return text.toLowerCase();
  const slash = text.indexOf("/");
  return slash >= 0 ? text.slice(0, slash).toLowerCase() + text.slice(slash) : text;
}

/** Matches Python `_matches_shorthand_spellings` (orch_gate_identity_kind.py:219-232). */
function matchesShorthandSpellings(
  row: SourceRow,
  authority: string,
  path: string,
  item: string,
  stored: boolean,
): boolean {
  const spellings = row.keys.filter((k) => k.startsWith("spelling:")).map((k) => k.slice(9));
  if (spellings.length === 0) return false;
  const repo = `${authority}/${path}`;
  const bases = [`${repo}#${item}`, `${repo}.git#${item}`, `${path}#${item}`];
  const exact = new Set(bases.map((b) => foldSpelling(authority, b)));
  const allowed = new Set(exact);
  for (const base of bases) {
    const proj = cleanSpelling(base);
    if (proj.length < 64) allowed.add(foldSpelling(authority, proj));
  }
  if (stored) return spellings.every((v) => allowed.has(foldSpelling(authority, v)));
  return (
    spellings.some((v) => exact.has(foldSpelling(authority, v))) &&
    spellings.every((v) => allowed.has(foldSpelling(authority, v)))
  );
}

/** Matches Python `_has_hash_provenance` (orch_gate_identity_kind.py:235-244). */
function hasHashProvenance(row: SourceRow, authority: string, path: string, item: string): boolean {
  const shapes = row.derivation.witnesses.map((w) => w.source.shape);
  const hasInputHash = shapes.includes("input.hash");
  const hasLegacyHash = shapes.includes("legacy.hash");
  if (!hasInputHash && !hasLegacyHash) return false;
  if (shapes.some((s) => FORBIDDEN_SHAPES.some((bad) => s.endsWith(`.${bad}`)))) return false;
  return matchesShorthandSpellings(row, authority, path, item, hasLegacyHash && !hasInputHash);
}

/** Extract proven `KindClass.SHORTHAND` coordinates, or `undefined`. */
function shorthandCoords(row: SourceRow): ForgeCoords | undefined {
  const d = row.derivation;
  if (!d.project.ok || !d.authority.ok || !d.path.ok || !d.item.ok) return undefined;
  const [authority, path, item] = [d.authority.value, d.path.value, d.item.value];
  if (!NUM.test(item)) return undefined;
  if (d.route.ok || d.route.code !== "missing") return undefined;
  if (d.kind.ok || d.kind.code !== "unverified" || d.kind.safeHint !== undefined) return undefined;
  if (!PROVEN_REPO_SOURCES.has(d.authority.source.shape)) return undefined;
  if (!PROVEN_REPO_SOURCES.has(d.path.source.shape)) return undefined;
  return hasHashProvenance(row, authority, path, item) ? [authority, path, item] : undefined;
}

function isStoredUnknown(row: ad.PyObject): boolean {
  const stored = row.get("ref_identity");
  return ad.isDict(stored) && stored.get("kind") === "unknown";
}

function isHashRequestForItem(trimmed: string, item: string): boolean {
  if (trimmed.includes("://") || PATH_PREFIX.test(trimmed)) return false;
  const cl = rawClaim(trimmed);
  if (cl === undefined || cl[1] !== null || cl[2] !== item || !cl[0].includes("/")) return false;
  if (cleanSpelling(trimmed).length >= 64) return false;
  const slash = cl[0].indexOf("/");
  const [host, rest] = [cl[0].slice(0, slash), cl[0].slice(slash + 1)];
  const qualified =
    rest.includes("/") && (host.includes(".") || host.includes(":") || host === "localhost");
  return !qualified || host === host.toLowerCase();
}

function preUnproven(e: MixedForgeEntry, q: MixedForgeReq): boolean {
  const dItem = e.source.derivation.item;
  const it = dItem.ok ? dItem.value : dItem.safeHint;
  if (it === undefined) return false;
  const cl = q.trimmed.includes("://") ? rawClaim(q.trimmed) : undefined;
  const reqOk =
    isHashRequestForItem(q.trimmed, it) || (cl !== undefined && cl[0] !== "" && cl[2] === it);
  return reqOk && unprovenStored(e, q, it);
}

/**
 * Pre-git guard for `preGitCheck`: admits a stored shorthand row (non-GitHub or GitHub R1
 * `kind="unknown"` + `proof.fetch`) or a safe unproven GitHub hyphen/bare `#N` row past the
 * pre-check; everything else fails closed.
 */
export function mixedPre(e: MixedForgeEntry, q: MixedForgeReq): boolean {
  if (e.hit[1]) return false;
  if (e.decoded?.[0] === "unknown" && isStoredUnknown(e.row)) {
    const [, repo, item] = e.decoded;
    if (!NUM.test(item)) return false;
    const typed = `${repo}#${item}`;
    if (e.rv === typed && q.raw === typed && q.label === typed) return true;
    const sc = shorthandCoords(e.source);
    if (sc === undefined) return false;
    const cl = q.trimmed.includes("://") ? rawClaim(q.trimmed) : undefined;
    return (
      isHashRequestForItem(q.trimmed, item) ||
      (sc[0] === "github.com" && cl !== undefined && cl[0] !== "" && cl[2] === item)
    );
  }
  return preUnproven(e, q);
}

function matchShorthand(
  reqSrc: SourceRow,
  e: MixedForgeEntry,
  reqDec: Decoded | undefined,
  extra: MixedExtra | undefined,
): MixedRes | undefined {
  const cc = shorthandCoords(e.source);
  if (cc === undefined) return undefined;
  if (cc[0] === "github.com")
    return matchGhShorthand(reqSrc, shorthandCoords(reqSrc), cc, extra?.hits ?? []);
  const rc = reqDec?.[0] === "unknown" ? shorthandCoords(reqSrc) : undefined;
  if (rc === undefined || rc[2] !== cc[2]) return undefined;
  if (rc[0] !== cc[0]) return "distinct";
  return rc[1] === cc[1] && reqDec?.[1] === e.decoded?.[1] && reqDec?.[2] === e.decoded?.[2]
    ? "same"
    : undefined;
}

/**
 * Post-git proof matcher (`orch_gate_identity_kind.py:296-354,391-423`): non-GH shorthand, GH R1
 * `kind="unknown"` + `proof.fetch` (`SHARED`), and GH `kind="pr"` + `proof.fetch` <-> unproven
 * `short-hyphen#N` / `#N` (`"unresolved"`). Everything else returns `undefined` (zero-write defer).
 */
export function matchMixed(
  reqSrc: SourceRow,
  e: MixedForgeEntry,
  sameProject: boolean,
  reqDec: Decoded | undefined,
  extra?: MixedExtra,
): MixedRes | undefined {
  if (!sameProject || e.hit[1]) return undefined;
  if (e.decoded?.[0] === "unknown" && isStoredUnknown(e.row))
    return matchShorthand(reqSrc, e, reqDec, extra);
  return extra === undefined ? undefined : matchGhUnproven(reqSrc, e, reqDec, extra);
}
