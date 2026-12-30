import { pythonRegex } from "../../parity/regex.ts";
import { ledgerRefKey } from "../review/ledger-fields.ts";
import type { Entry } from "../review/ledger-read.ts";
import { reviewOutcome, type ReviewOptions } from "../review/outcome.ts";
import { isTelemetry } from "../review/refs.ts";
import { Defer } from "../review/report-text.ts";
import { capRefKey } from "../review/review-rows.ts";
import { aliasRepo, optStr, usesLandingForge, type LandingPolicy } from "./entry.ts";
import { parseForgeItem, policyKey } from "./forge-item.ts";
import { legacyPrUrlKey } from "./forge/ref-key.ts";

type Emit = (line: string) => void;
type Mark = { reader: string; current: string; shadow: string };
type Obj = Readonly<Record<string, unknown>>;
const SHORT_REF = pythonRegex(String.raw`^(?:pr[-_ #]+|#)?([0-9]+)\Z`, "i");
const PR_CLAIM = pythonRegex(String.raw`^PR-[1-9][0-9]*\Z`, "i");
const SKILL = "skill:agent-orchestration";

const shortDigits = (ref: string): string | undefined => SHORT_REF.exec(ref)?.[1];
export const isShortRef = (ref: string): boolean => ref.length < 64 && SHORT_REF.test(ref);
const isPrClaim = (ref: string): boolean => PR_CLAIM.test(ref);

export function reviewOnlyShortRef(a: Obj, ref: string): string | undefined {
  const raw = optStr(a, "ref");
  const target = a["target"];
  if ((target !== undefined && target !== null) || usesLandingForge(a) || raw === undefined)
    return undefined;
  return raw === ref && isShortRef(raw) ? raw : undefined;
}

export function isOwnShortIdentity(id: Obj, p: LandingPolicy): boolean {
  if (Object.keys(id).length !== 5 || id["version"] !== 1) return false;
  return isPrClaim(p.ref)
    ? id["kind"] === "local" &&
        id["external"] === "unverified" &&
        id["local_id"] === p.ref &&
        aliasRepo(id["namespace"], p.aliases) === p.repo
    : id["kind"] === "unverified" &&
        id["item_kind"] === "unknown" &&
        id["item_id"] === shortDigits(p.ref) &&
        id["claim"] === "";
}

/** Guards Python's `eligible()` restrictions on short review-only refs before locking. */
export function shortRefGuard(
  a: Obj,
  p: LandingPolicy,
  base: string,
  head: string | undefined,
): (r: Obj) => void {
  if (reviewOnlyShortRef(a, p.ref) === undefined) return () => undefined;
  const opts = p.options as Obj | undefined;
  const maxR = typeof opts?.["max_rounds"] === "number" ? opts["max_rounds"] : 3;
  const hi = a["risk"] === "high" && Boolean(opts?.["cross_family_high_risk"]);
  let [rounds, cap, ready] = [0, false, false];
  return (r) => {
    if (r["ref"] !== p.ref) return;
    if (r["event"] === "review-cap") cap = true;
    let why: string | undefined;
    if (r["event"] === "review-round") {
      if (hi) why = "short ref high-risk";
      else if (
        r["base"] !== base ||
        r["head"] !== head ||
        Boolean(r["delta_from"]) ||
        r["resolves"] !== undefined
      )
        why = "cross-range";
      rounds += 1;
      const out =
        r["result"] === "clean"
          ? "clean"
          : r["result"] === "findings" && opts !== undefined
            ? reviewOutcome(r, maxR, opts as unknown as ReviewOptions)
            : "continue";
      if (out === "clean" || out === "nonblocking") ready = true;
    }
    if (why === undefined && ready && (cap || rounds >= maxR)) why = "short ref cap";
    if (why !== undefined) throw new Defer(why);
  };
}

/** Python's `repeated = prior and prior[0] == "claim" and prior == decoded` in `shadow_match`. */
export function repeatedShortClaim(raw: Entry[1], ref: string, namespace: unknown): boolean {
  if (!PR_CLAIM.test(ref) || typeof namespace !== "string" || namespace === "") return false;
  const id = raw.get("ref_identity");
  return (
    id instanceof Map &&
    id.size === 5 &&
    id.get("version") === 1 &&
    id.get("kind") === "local" &&
    id.get("external") === "unverified" &&
    id.get("namespace") === namespace &&
    id.get("local_id") === ref
  );
}

// Mirrors change_input for synchronous landing calls. Restore the enclosing
// comparison on every exit, including a nested pre-lock probe or a Defer.
let differences: Mark[] | undefined;
let reported = false;
// Python names the supplied claim, which a review-only forge ref flattens in the policy.
let claimed: string | undefined;
export function withRefShadow<T>(work: () => T): T {
  const [prior, priorReported, priorClaim] = [differences, reported, claimed];
  differences = [];
  reported = false;
  try {
    return work();
  } finally {
    [differences, reported, claimed] = [prior, priorReported, priorClaim];
  }
}

export function nameClaim(ref: string | undefined): string | undefined {
  return (claimed = ref);
}

export function refShadow(): readonly Mark[] {
  return differences ?? [];
}

export function observe(
  out: Emit,
  ref: string,
  reader: string,
  current: string,
  shadow: string,
  silent = false,
): void {
  const marks = differences;
  if (
    current === shadow ||
    marks?.some((m) => m.reader === reader && m.current === current && m.shadow === shadow) === true
  )
    return;
  if (!reported && !silent) {
    reported = true;
    const shown = ref.length > 160 ? ref.slice(0, 159) + "…" : ref;
    out(`advisory: ${shown} (${reader}) current=${current} shadow=${shadow}`);
  }
  marks?.push({ reader, current, shadow });
}

function observeShortClaim(out: Emit, p: LandingPolicy, raw: Entry[1], reader: string): void {
  const label = raw.get("ref");
  const hasRef = typeof label === "string" && label !== "";
  if (isTelemetry(raw.get("event")) || (!hasRef && !raw.has("ref_identity"))) return;
  const repo = aliasRepo(raw.get("repo"), p.aliases);
  const admitted =
    reader === "cap"
      ? repo === p.repo && capRefKey(label) === capRefKey(p.ref)
      : reader === "review-round"
        ? repo !== null && p.names.has(repo) && label === p.ref
        : reader === "scope"
          ? repo === p.repo && ledgerRefKey(label) === ledgerRefKey(p.ref)
          : repo !== null && p.names.has(repo) && ledgerRefKey(label) === ledgerRefKey(p.ref);
  if (!admitted) return;
  const subject = claimed ?? p.ref;
  observe(out, subject, reader, "same", "unresolved", repeatedShortClaim(raw, subject, p.repo));
}

function observeMappedUrl(out: Emit, p: LandingPolicy, ref: string, reader: string): void {
  const item = parseForgeItem(p.ref);
  if (item && legacyPrUrlKey(ref) === policyKey(item))
    observe(
      out,
      p.ref,
      reader,
      "distinct",
      item.repo.startsWith("github.com/") ? "same" : "unresolved",
    );
}

// A mapped pull URL identifies the item on a forge with shared issue and PR numbers.
// Fully qualified references in other repositories are distinct in both projections.
export function observeClaim(out: Emit, p: LandingPolicy, raw: Entry[1], reader: string): void {
  if (raw.get("component") === SKILL) return;
  if (isShortRef(p.ref) && parseForgeItem(p.ref) === undefined)
    return observeShortClaim(out, p, raw, reader);
  const ref = raw.get("ref");
  if (typeof ref !== "string" || raw.has("ref_identity")) return;
  const number = p.ref.split("#")[1];
  if (number === undefined || number === "") return;
  const mapped = p.legacyItem?.ref === ref;
  if (mapped && ref.includes("://")) return observeMappedUrl(out, p, ref, reader);
  if (ref !== "PR-" + number && !(ref.endsWith("#" + number) && (mapped || !ref.includes("/"))))
    return;
  const same = mapped && reader === "cap" && capRefKey(ref) === capRefKey(p.ref);
  observe(out, claimed ?? p.ref, reader, same ? "same" : "distinct", "unresolved");
}
