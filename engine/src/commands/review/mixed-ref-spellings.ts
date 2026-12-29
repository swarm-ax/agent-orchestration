// Closed, additive helper for non-GitHub forge shorthand ref spelling mixes (#618 R4a).
// Mirrors Python `orch_gate_identity_kind.py:214-244` (`_normalize_spelling_host`,
// `_matches_shorthand_spellings`, `_has_hash_provenance`) and `classify_row`/`classify_pair`
// for `KindClass.SHORTHAND`. Every ambiguous, truncated, legacy, or unverified row stays deferred.
import type { Decoded, SourceRow } from "../shared/identity-sources.ts";
import * as ad from "./round-adapters.ts";
import { rawClaim } from "./round-claim.ts";

export { rawClaim };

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

export type MixedForgeEntry = {
  readonly rv: string | undefined;
  readonly row: ad.PyObject;
  readonly decoded: Decoded | undefined;
  readonly source: SourceRow;
  readonly hit: readonly [boolean, boolean];
};

export type MixedForgeReq = {
  readonly raw: string;
  readonly trimmed: string;
  readonly label: string;
};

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

type ForgeCoords = readonly [authority: string, path: string, item: string];

/** Extract proven non-GitHub `KindClass.SHORTHAND` coordinates, or `undefined`. */
function shorthandCoords(row: SourceRow): ForgeCoords | undefined {
  const d = row.derivation;
  if (!d.project.ok || !d.authority.ok || !d.path.ok || !d.item.ok) return undefined;
  const [authority, path, item] = [d.authority.value, d.path.value, d.item.value];
  if (authority === "github.com" || !NUM.test(item)) return undefined;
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

/**
 * Pre-git guard for `preGitCheck`: admits a stored non-GitHub shorthand row past the pre-check
 * only when it carries a verified `kind: "unknown"` proof and either matches `ownForge` exactly
 * or pairs with a non-URL, non-64-char hash-shaped forge spelling for the same numeric item
 * (with lowercase host when host-qualified, matching Python's `_normalize_spelling_host`).
 */
export function mixedPre(e: MixedForgeEntry, q: MixedForgeReq): boolean {
  if (e.hit[1] || e.decoded?.[0] !== "unknown" || !isStoredUnknown(e.row)) return false;
  const [, repo, item] = e.decoded;
  if (!NUM.test(item)) return false;
  const typed = `${repo}#${item}`;
  if (e.rv === typed && q.raw === typed && q.label === typed) return true;
  return shorthandCoords(e.source) !== undefined && isHashRequestForItem(q.trimmed, item);
}

/**
 * Post-git proof matcher for `evalOne`: returns `"same"` only when both request and stored entry
 * prove `KindClass.SHORTHAND` for the exact same canonical `(authority, repo_path, item)` in the
 * same canonical project; returns `"distinct"` when both prove independent authorities; otherwise
 * `undefined` (caller defers `"mixed review ref spellings"` with zero writes).
 */
export function matchMixed(
  reqSrc: SourceRow,
  e: MixedForgeEntry,
  sameProject: boolean,
  reqDec: Decoded | undefined,
): "same" | "distinct" | undefined {
  if (!sameProject || reqDec?.[0] !== "unknown" || e.decoded?.[0] !== "unknown") return undefined;
  if (!isStoredUnknown(e.row)) return undefined;
  const [rc, cc] = [shorthandCoords(reqSrc), shorthandCoords(e.source)];
  if (rc === undefined || cc === undefined || rc[2] !== cc[2]) return undefined;
  if (rc[0] !== cc[0]) return "distinct";
  if (rc[1] !== cc[1]) return undefined;
  return reqDec[1] === e.decoded[1] && reqDec[2] === e.decoded[2] ? "same" : undefined;
}
