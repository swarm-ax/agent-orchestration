// _repo_identity.ref_rows compares old item claims before association validation.
// A diagnostic is not permission to use the row as evidence.
import * as rev from "../review/entry.ts";
import { ledgerRefKey } from "../review/ledger-fields.ts";
import { Defer } from "../review/report-text.ts";
import { aliasRepo, parseForgeItem, repoKey, type LandingPolicy } from "./entry.ts";
import { legacyLabel } from "./legacy-item-refs.ts";
import { validLegacy } from "./review-rows-gate.ts";

const commits = ["base", "head", "delta_from", "old_base", "old_head"];
function unresolvedClaim(raw: rev.Entry[1], id: string): boolean {
  const label = raw.get("ref");
  return (
    typeof label === "string" &&
    !raw.has("ref_identity") &&
    raw.get("event") !== "gate" &&
    label.endsWith("#" + id) &&
    !label.includes("/") &&
    commits.some((key) => {
      const sha = raw.get(key);
      return typeof sha === "string" && rev.isCommitSha(sha);
    })
  );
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
      if (item && !reported && unresolvedClaim(row, item.itemId)) {
        const shown = ref.length > 160 ? ref.slice(0, 159) + "…" : ref;
        emit(`advisory: ${shown} (checkout) current=distinct shadow=unresolved`);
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
    const claim = !row.ref.includes("/") && row.ref.endsWith("#" + item.itemId);
    if ((claim || row.ref === owner?.ref) && aliasRepo(row.repo, p.aliases) !== p.repo)
      throw new Defer("legacy project identity");
    if (row.ref !== owner?.ref) {
      if (label !== null && legacyLabel(item, row.ref) === label)
        throw new Defer("normalized legacy owner");
      if (claim && row.result === "findings") throw new Defer("unresolved legacy findings");
      return;
    }
    if (!validLegacy(row, item, p.aliases) && !Object.hasOwn(row, "_adjudications"))
      throw new Defer("legacy review provenance");
    checkAmendment(row, seen);
  };
}

function checkAmendment(row: rev.Row, seen: Map<string, string>): void {
  const key = rev.runKey(row.run_id);
  if (key === undefined) return;
  const prior = seen.get(key);
  const encoded = JSON.stringify(row);
  if (prior !== undefined && prior !== encoded) throw new Defer("legacy review amendment");
  seen.set(key, encoded);
}
