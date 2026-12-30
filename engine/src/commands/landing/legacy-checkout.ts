// _repo_identity.ref_rows compares old item claims before association validation.
// A diagnostic is not permission to use the row as evidence.
import { pythonRegex } from "../../parity/regex.ts";
import * as rev from "../review/entry.ts";
import { ledgerRefKey } from "../review/ledger-fields.ts";
import { defer, foreignNumberCandidate } from "./complex-ref.ts";
import { aliasRepo, parseForgeItem, repoKey, type LandingPolicy } from "./entry.ts";
import { policyKey, webClaim, type ForgeItem } from "./forge-item.ts";
import { legacyPrUrlKey } from "./forge/ref-key.ts";
import { legacyLabel } from "./legacy-item-refs.ts";
import { observe } from "./ref-shadow.ts";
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

function checkoutClaim(raw: rev.Entry[1], item: ForgeItem) {
  const label = raw.get("ref");
  if (
    typeof label !== "string" ||
    raw.has("ref_identity") ||
    rev.isTelemetry(raw.get("event")) ||
    raw.get("component") === TELEMETRY
  )
    return null;
  const ranged = commits.some((key) => {
    const sha = raw.get(key);
    return typeof sha === "string" && rev.isCommitSha(sha);
  });
  const candidate = ranged ? claim(label, item) : null;
  if (candidate === null) return null;
  return candidate === "external" && item.repo.startsWith("github.com/") ? "same" : "unresolved";
}

// refRows' checkout-name projection, using the exact entries the decision will see.
export function ledgerNames(
  entries: readonly rev.Entry[],
  ref: string,
  git: rev.Git,
  emit?: (line: string) => void,
): string[] {
  const rk = ledgerRefKey(ref);
  const item = emit && parseForgeItem(ref);

  const candidates = new Map<string, string[]>();
  for (const [, row] of entries) {
    const repo = row.get("repo");
    if (typeof repo !== "string" || row.get("component") === TELEMETRY) continue;
    if (ledgerRefKey(row.get("ref")) !== rk) {
      const shadow = item ? checkoutClaim(row, item) : null;
      if (emit && shadow !== null) {
        observe(emit, ref, "checkout", "distinct", shadow);
      }
      continue;
    }
    for (const key of commits) {
      const sha = row.get(key);
      if (typeof sha !== "string" || !rev.isCommitSha(sha)) continue;
      const names = candidates.get(sha) ?? [];
      names.push(repoKey(repo));
      candidates.set(sha, names);
    }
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

// Check unresolved owners while the ledger snapshot is still read-only.
export function legacyCheck(p: LandingPolicy): (row: rev.Row) => void {
  const item = parseForgeItem(p.ref);
  const owner = p.legacyItem;
  const label = item && owner ? legacyLabel(item, owner.ref) : null;
  return (row) => {
    if (
      !item ||
      (row.event !== "review-round" && !AUTH_EVENTS.has(row.event)) ||
      typeof row.ref !== "string" ||
      row.ref === p.ref ||
      row.ref_identity !== undefined ||
      row.component === TELEMETRY
    )
      return;
    if (foreignNumberCandidate(row, p)) return;
    const candidate = claim(row.ref, item);
    const mapped = row.ref === owner?.ref;
    if (
      ((candidate !== null || mapped) && aliasRepo(row.repo, p.aliases) !== p.repo) ||
      (mapped && (p.repo === null || !p.trustedNames.has(p.repo)))
    )
      defer("legacy project identity");
    // landingRows validates each trusted mapped round before deduplication and holds
    // conflicting amendments. Unassociated rows never reach that validator.
    if (!mapped) return checkUnassociated(row, item, p.ref, label, candidate);
    if (row.event !== "review-round" || validLegacy(row, item, p.aliases)) return;
    // Cap recovery precedes landingRows and needs the original decision history.
    if (hasDecision(row)) defer("legacy review provenance");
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

function hasDecision(row: rev.Row): boolean {
  return (
    Object.hasOwn(row, "cap_decision") ||
    Object.hasOwn(row, "carb_decision") ||
    rev.truthy(row.adjudication_ids)
  );
}
