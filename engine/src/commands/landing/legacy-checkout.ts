// _repo_identity.ref_rows compares old item claims before association validation.
// A diagnostic is not permission to use the row as evidence.
import { pythonRegex } from "../../parity/regex.ts";
import * as rev from "../review/entry.ts";
import { ledgerRefKey } from "../review/ledger-fields.ts";
import { asPyRow, candidateNumber, compareRefs, decodeRow } from "../review/round-scope.ts";
import { defer, foreignNumberCandidate } from "./complex-ref.ts";
import {
  aliasRepo,
  parseForgeItem,
  repoKey,
  type LandingPolicy,
  policyKey,
  webClaim,
  type ForgeItem,
} from "./entry.ts";
import { legacyPrUrlKey } from "./forge/ref-key.ts";
import { legacyLabel } from "./legacy-item-refs.ts";
import { isShortRef, observe, repeatedShortClaim } from "./ref-shadow.ts";
import { validLegacy } from "./review-rows-gate.ts";

const short = pythonRegex(String.raw`^(?:pr[-_ #]+|#)?([0-9]+)\Z`, "i");
const commits = ["base", "head", "delta_from", "old_base", "old_head"];
const TELEMETRY = "skill:agent-orchestration";
const AUTH_EVENTS = new Set<unknown>(["implementation", "select", "complete", "self-review"]);
function qualified(label: string): boolean {
  const parts = label.split("/");
  const host = parts[0] ?? "";
  return parts.length > 2 && (host.includes(".") || host.includes(":") || host === "localhost");
}

// _claim and _decode distinguish a repository spelling from a qualified
// host/path. A slash alone does not prove the host of a historical claim.
function claim(label: string, item: ForgeItem): "external" | "local" | null {
  if (label.includes("://")) {
    const url = legacyPrUrlKey(label);
    if (url !== null) return url === policyKey(item) ? "external" : null;
    const web = webClaim(label, item);
    const segments = label.split("?")[0]?.split("#")[0]?.split("/");
    // An unreadable URL can name the item with any of its segments.
    if (web === undefined ? segments?.includes(item.itemId) === true : web === "own")
      defer("legacy URL identity");
    return null;
  }
  if (short.exec(label)?.[1] === item.itemId) return "local";
  if (!label.endsWith("#" + item.itemId)) return null;
  if (qualified(label)) {
    const slash = label.indexOf("/");
    const parsed = parseForgeItem(label.slice(0, slash).toLowerCase() + label.slice(slash));
    if (!parsed) return defer("qualified legacy identity");
    return policyKey(parsed) === policyKey(item) ? "external" : null;
  }
  return "local";
}

function hasRange(raw: rev.Entry[1]) {
  return commits.some((key) => {
    const sha = raw.get(key);
    return typeof sha === "string" && rev.isCommitSha(sha);
  });
}

function checkoutClaim(raw: rev.Entry[1], item: ForgeItem) {
  const label = raw.get("ref");
  if (typeof label !== "string" || raw.has("ref_identity")) return null;
  const candidate = claim(label, item);
  if (candidate === null) return null;
  return candidate === "external" && item.repo.startsWith("github.com/") ? "same" : "unresolved";
}

function addRowCommits(row: rev.Entry[1], repo: string, candidates: Map<string, string[]>): void {
  for (const key of commits) {
    const sha = row.get(key);
    if (typeof sha !== "string" || !rev.isCommitSha(sha)) continue;
    const names = candidates.get(sha) ?? [];
    names.push(repoKey(repo));
    candidates.set(sha, names);
  }
}

function checkoutShadow(ref: string, emit: (line: string) => void, conflict: boolean) {
  const item = parseForgeItem(ref);
  const target = conflict && item ? decodeRow(asPyRow({ ref })) : undefined;
  const number = candidateNumber(asPyRow({ ref }));
  return (row: rev.Entry[1], admitted: boolean) => {
    const repo = row.get("repo");
    if (!conflict && typeof repo !== "string") return;
    if (rev.isTelemetry(row.get("event")) || !hasRange(row)) return;
    if (!item) {
      const named = admitted || (conflict && candidateNumber(row) === number);
      if (named && isShortRef(ref))
        observe(
          emit,
          ref,
          "checkout",
          admitted ? "same" : "distinct",
          "unresolved",
          repeatedShortClaim(row, ref, repo),
        );
      return;
    }
    if (!conflict) {
      const shadow = admitted ? null : checkoutClaim(row, item);
      if (shadow !== null) observe(emit, ref, "checkout", "distinct", shadow);
      return;
    }
    const answer = compareRefs(decodeRow(row), target);
    if (answer === "unresolved" && !admitted && candidateNumber(row) !== item.itemId) return;
    observe(emit, ref, "checkout", admitted ? "same" : "distinct", answer);
  };
}

// refRows' checkout-name projection, using the exact entries the decision will see.
export function ledgerNames(
  entries: readonly rev.Entry[],
  ref: string,
  git: rev.Git,
  emit?: (line: string) => void,
  aliasConflict?: boolean,
): string[] {
  const rk = ledgerRefKey(ref);
  // A correction can change what a row names, so its ledger keeps the plain comparison.
  const corrected = entries.some(([, row]) => row.get("event") === "identity-correction");
  const shadowRow = emit && checkoutShadow(ref, emit, aliasConflict === true && !corrected);
  const candidates = new Map<string, string[]>();
  for (const [, row] of entries) {
    const repo = row.get("repo");
    if (row.get("component") === TELEMETRY) continue;
    const admitted = ledgerRefKey(row.get("ref")) === rk;
    shadowRow?.(row, admitted);
    if (admitted && typeof repo === "string") addRowCommits(row, repo, candidates);
  }
  if (!candidates.size) return [];
  const input = Buffer.from([...candidates.keys()].join("\n") + "\n");
  const out = git(["cat-file", "--batch-check=%(objectname) %(objecttype)"], input);
  const names = new Set<string>();
  for (const line of out.stdout.split("\n"))
    if (line.endsWith(" commit"))
      for (const name of candidates.get(line.slice(0, -7)) ?? []) names.add(name);
  return [...names];
}

function checkUnassociated(
  row: rev.Row,
  item: ForgeItem,
  ref: string,
  label: string | null,
  candidate: "external" | "local" | null,
): void {
  if (label !== null && legacyLabel(item, String(row.ref)) === label)
    defer("normalized legacy owner");
  if (candidate === null) return;
  const isRound = row.event === "review-round";
  const cap = isRound && candidate === "local" ? sharedCapReason(row, ref) : undefined;
  defer(cap ?? (isRound ? "complex ref" : "unverified ref identity"));
}

// Keep unresolved owner edges and ambiguous amendments on the full identity
// projection. Check them while the ledger snapshot is still read-only.
export function legacyCheck(p: LandingPolicy): (row: rev.Row) => void {
  const item = parseForgeItem(p.ref);
  const owner = p.legacyItem;
  const label = item && owner ? legacyLabel(item, owner.ref) : null;
  const seen = new Map<string, string>();
  return (row) => {
    const isRound = row.event === "review-round";
    if (
      !item ||
      (!isRound && !AUTH_EVENTS.has(row.event)) ||
      typeof row.ref !== "string" ||
      row.ref === p.ref ||
      row.ref_identity !== undefined ||
      row.component === TELEMETRY
    )
      return;
    if (foreignNumberCandidate(row, p)) return;
    const candidate = claim(row.ref, item);
    if ((candidate !== null || row.ref === owner?.ref) && aliasRepo(row.repo, p.aliases) !== p.repo)
      defer("legacy project identity");
    if (row.ref !== owner?.ref) return checkUnassociated(row, item, p.ref, label, candidate);
    if (!isRound) return;
    if (!validLegacy(row, item, p.aliases) && !Object.hasOwn(row, "_adjudications"))
      defer("legacy review provenance");
    checkAmendment(row, seen);
  };
}

// Preserve specific cap recovery reasons before returning the broader identity defer.
function sharedCapReason(row: rev.Row, ref: string): string | undefined {
  if (rev.capRefKey(row.ref) !== rev.capRefKey(ref)) return undefined;
  if (rev.truthy(row.adjudication_ids)) return "cap adjudication history";
  if (rev.truthy(row.candidate_sha256) || rev.truthy(row.candidate_manifest_sha256))
    return "cap candidate";
  return undefined;
}

function checkAmendment(row: rev.Row, seen: Map<string, string>): void {
  const key = rev.runKey(row.run_id);
  if (key === undefined) return;
  const prior = seen.get(key);
  const encoded = JSON.stringify(row);
  if (prior !== undefined && prior !== encoded) defer("legacy review amendment");
  seen.set(key, encoded);
}
