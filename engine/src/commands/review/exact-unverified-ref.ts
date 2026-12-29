// Exact-spelling unverified-request admission for review-round (#618 R4a).
// Matches Python's `exact_subject` + `eligible` when every same-project hit carries the exact
// request ref string with no prefix, route, clash, malformed, or duplicate-digest failure.
import { isPrintableText } from "../landing/forge/forge-text.ts";
import type { Decoded, Fact, SourceRow } from "../shared/identity-sources.ts";
import { classifySpelling } from "./identity-witnesses.ts";
import * as ad from "./round-adapters.ts";

const CLEAN = ad.pythonRegex(String.raw`[^A-Za-z0-9._#:-]+`, "g");
const DASH = ad.pythonRegex(String.raw`^-+|-+\Z`, "g");
const EXTERNAL_PR = ad.pythonRegex(String.raw`^pr-[1-9][0-9]*\Z`, "i");
const PR_ROUTES = ["pull", "pulls", "pull-requests", "merge_requests"];
const BAD_FAILURES = ["malformed", "contradictory", "ambiguous", "truncated"];
const BAD_SHAPES = ["flattened", "candidate", "transport"];

type Req = Readonly<Record<"raw" | "trimmed" | "label" | "repo", string>> &
  Readonly<Record<"cap" | "self" | "round", boolean>>;
type Entry = Readonly<{
  row: ad.PyObject;
  digest: string;
  decoded: Decoded | undefined;
  source: SourceRow;
  rv: string | undefined;
  proj: string | undefined;
  hit: readonly [boolean, boolean];
}>;
type Scan = Readonly<{ hits: readonly Entry[]; parents: readonly string[] }>;

const validText = (v: unknown): v is string =>
  typeof v === "string" && v !== "" && ad.strip(v) !== "" && isPrintableText(v);
const canonProject = (v: unknown, al: ad.Aliases): string | undefined =>
  validText(v) ? (al.get(v) ?? v) : undefined;
const cleanSpelling = (v: string): string =>
  ad.strip(v).replaceAll(CLEAN, "-").replaceAll(DASH, "").slice(0, 64) || "item";
const badFact = (f: Fact): boolean => !f.ok && BAD_FAILURES.includes(f.code);

function hasBadDerivation(source: SourceRow): boolean {
  const d = source.derivation;
  if (!d.route.ok) {
    if (d.route.code !== "missing") return true;
  } else {
    const lo = d.route.value.toLowerCase();
    const inferred = PR_ROUTES.includes(lo) ? "pr" : lo === "issues" ? "issue" : undefined;
    if (inferred === undefined || (d.kind.ok && inferred !== d.kind.value)) return true;
  }
  return [d.project, d.authority, d.path, d.item, d.kind].some(badFact);
}

function isLocalClash(entry: Entry, req: Req): boolean {
  const { kind, item } = entry.source.derivation;
  return (
    kind.ok &&
    kind.value === "local" &&
    item.ok &&
    item.value !== req.trimmed &&
    cleanSpelling(item.value) === cleanSpelling(req.trimmed)
  );
}

function eligibleRequest(
  req: Req,
  isPr: boolean,
  forge: boolean,
  claim: readonly [string, string | null, string] | undefined,
): boolean {
  if (!req.round || req.cap || req.self || isPr || forge || claim === undefined) return false;
  if (req.raw === "" || req.raw !== req.trimmed || req.raw !== req.label) return false;
  if (Array.from(req.raw).length >= 64 || EXTERNAL_PR.test(req.trimmed)) return false;
  const sp = classifySpelling(req.raw);
  return sp.route === null && !BAD_SHAPES.includes(sp.shape);
}

function hasParentWitness(scan: Scan): boolean {
  for (const parent of scan.parents) {
    const matched = scan.hits.filter((entry) => entry.digest === parent);
    if (matched.length === 1 && !ad.pyTruthy(matched[0]?.row.get("parent_conflict"))) return true;
  }
  return false;
}

function foreignNamespace(decoded: Decoded | undefined, repo: string, al: ad.Aliases): boolean {
  if (decoded === undefined || (decoded[0] !== "local" && decoded[0] !== "claim")) return false;
  return canonProject(decoded[1], al) !== repo;
}

/**
 * True iff `review-round` carries an exact unverified claim whose same-project hits all share the
 * exact request ref string with no prefix, route, clash, malformed, or duplicate-digest failure.
 */
export function exactUnverified(
  req: Req,
  aliases: ad.Aliases,
  scan: Scan,
  isPr: boolean,
  forge: boolean,
  claim: readonly [string, string | null, string] | undefined,
): boolean {
  if (!eligibleRequest(req, isPr, forge, claim) || hasParentWitness(scan)) return false;
  let seenSame = false;
  const digests = new Set<string>();
  for (const entry of scan.hits) {
    if (digests.has(entry.digest)) return false;
    digests.add(entry.digest);
    const cc = canonProject(entry.proj ?? entry.source.project, aliases);
    if (cc !== undefined && cc !== req.repo) continue;
    if (cc !== req.repo || entry.rv !== req.label || entry.hit[1]) return false;
    if (isLocalClash(entry, req) || hasBadDerivation(entry.source)) return false;
    if (foreignNamespace(entry.decoded, req.repo, aliases)) return false;
    seenSame = true;
  }
  return seenSame;
}
