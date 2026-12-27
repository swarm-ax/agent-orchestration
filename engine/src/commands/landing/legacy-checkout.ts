// _repo_identity.ref_rows compares old item claims before association validation.
// A diagnostic is not permission to use the row as evidence.
import * as rev from "../review/entry.ts";
import { ledgerRefKey } from "../review/ledger-fields.ts";
import { Defer } from "../review/report-text.ts";
import { aliasRepo, parseForgeItem, repoKey, type LandingPolicy } from "./entry.ts";
import { policyKey, type ForgeItem } from "./forge-item.ts";
import { legacyPrUrlKey } from "./forge/ref-key.ts";
import { legacyLabel } from "./legacy-item-refs.ts";
import { validLegacy } from "./review-rows-gate.ts";

const commits = ["base", "head", "delta_from", "old_base", "old_head"];
function qualified(label: string): boolean {
  const parts = label.split("/");
  const host = parts[0] ?? "";
  return parts.length > 2 && (host.includes(".") || host.includes(":") || host === "localhost");
}

function matchingClaim(item: ForgeItem): "same" | "unresolved" {
  return item.repo.startsWith("github.com/") ? "same" : "unresolved";
}

// _claim and _decode distinguish a repository spelling from a qualified
// host/path. A slash alone does not prove the host of a historical claim.
function claim(label: string, item: ForgeItem): "same" | "unresolved" | null {
  if (label.includes("://")) {
    const url = legacyPrUrlKey(label);
    if (url !== null) return url === policyKey(item) ? matchingClaim(item) : null;
    if (label.split("?")[0]?.split("#")[0]?.split("/").includes(item.itemId) === true)
      throw new Defer("legacy URL identity");
    return null;
  }
  if (!label.endsWith("#" + item.itemId)) return null;
  if (qualified(label)) {
    const parsed = parseForgeItem(label);
    if (!parsed) throw new Defer("qualified legacy identity");
    return policyKey(parsed) === policyKey(item) ? matchingClaim(item) : null;
  }
  return "unresolved";
}

function checkoutClaim(raw: rev.Entry[1], item: ForgeItem) {
  const label = raw.get("ref");
  if (typeof label !== "string" || raw.has("ref_identity") || raw.get("event") === "gate")
    return null;
  const ranged = commits.some((key) => {
    const sha = raw.get(key);
    return typeof sha === "string" && rev.isCommitSha(sha);
  });
  return ranged ? claim(label, item) : null;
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
  let reported = false;
  const candidates = new Map<string, string[]>();
  for (const [, row] of entries) {
    const repo = row.get("repo");
    if (typeof repo !== "string") continue;
    if (ledgerRefKey(row.get("ref")) !== rk) {
      const shadow = item && !reported ? checkoutClaim(row, item) : null;
      if (emit && shadow !== null) {
        const shown = ref.length > 160 ? ref.slice(0, 159) + "…" : ref;
        emit(`advisory: ${shown} (checkout) current=distinct shadow=${shadow}`);
        reported = true;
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

// Keep unresolved owner edges and ambiguous amendments on the full identity
// projection. Check them while the ledger snapshot is still read-only.
export function legacyCheck(p: LandingPolicy): (row: rev.Row) => void {
  const item = parseForgeItem(p.ref);
  const owner = p.legacyItem;
  const label = item && owner ? legacyLabel(item, owner.ref) : null;
  const seen = new Map<string, string>();
  return (row) => {
    if (
      !item ||
      row.event !== "review-round" ||
      typeof row.ref !== "string" ||
      row.ref === p.ref ||
      row.ref_identity !== undefined
    )
      return;
    const candidate = claim(row.ref, item);
    if ((candidate !== null || row.ref === owner?.ref) && aliasRepo(row.repo, p.aliases) !== p.repo)
      throw new Defer("legacy project identity");
    if (row.ref !== owner?.ref) {
      if (label !== null && legacyLabel(item, row.ref) === label)
        throw new Defer("normalized legacy owner");
      if (candidate === "same") throw new Defer("complex ref");
      if (candidate === "unresolved" && row.result === "findings")
        throw new Defer(row.ref.includes("/") ? "unresolved legacy findings" : "complex ref");
      return;
    }
    checkOwner(row, row.ref, item, p);
    checkAmendment(row, seen);
  };
}

function checkOwner(row: rev.Row, ref: string, item: ForgeItem, p: LandingPolicy): void {
  // Policy lookup strips .git, but that spelling cannot prove a review match.
  if (ref.endsWith(".git#" + item.itemId) && qualified(ref))
    throw new Defer("qualified .git legacy owner");
  if (!validLegacy(row, item, p.aliases) && !Object.hasOwn(row, "_adjudications"))
    throw new Defer("legacy review provenance");
}

function checkAmendment(row: rev.Row, seen: Map<string, string>): void {
  const key = rev.runKey(row.run_id);
  if (key === undefined) return;
  const prior = seen.get(key);
  const encoded = JSON.stringify(row);
  if (prior !== undefined && prior !== encoded) throw new Defer("legacy review amendment");
  seen.set(key, encoded);
}
