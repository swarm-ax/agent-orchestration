// #3391: which review refs name no verified repository, and what a caller can offer instead.
import { pythonRegex } from "../../parity/regex.ts";
import { aliasRepo, repoAliases, repoKey, type Aliases } from "../landing/identity.ts";
import { fetchedRepositories } from "../ledger/forge-ref.ts";
import { reviewCheckoutRepo, type Where } from "../ledger/log-repo.ts";
import { isFlatRef } from "../shared/flat-ref.ts";
import { reviewEntries } from "./ledger-read.ts";
import { readAssetsFile } from "./node-round-helpers.ts";
import type { Row } from "./projection.ts";
import { classify, resolveRoundRef } from "./round-claim.ts";
import { remoteChoices } from "./round-retry.ts";

const NUMERIC = pythonRegex(String.raw`^[1-9][0-9]*\Z`);
const unverified = (identity: Row): boolean =>
  identity["kind"] === "unverified" || identity["external"] === "unverified";

export type ShortRef = {
  raw: string;
  label: string;
  /** The item number or name, and the repository as typed; `""` when the ref has none. */
  item: string;
  claim: string;
  /** The full refs a fetch remote of the checkout proves. */
  choices: string[];
  /** Whether a checkout with the repository's remote would prove the ref as typed. */
  provable: boolean;
  /** A label for the same item as local work. */
  local: string;
};

const UNSAFE = pythonRegex(String.raw`[^A-Za-z0-9._-]+`, "g");
const EDGES = pythonRegex(String.raw`^[-.]+|[-.]+\Z`, "g");

const refused = (value: string, fetched: Set<string>, named: boolean): boolean => {
  const identity = resolveRoundRef(classify({ ref: value }), fetched, named);
  return identity === undefined || unverified(identity) || isFlatRef(value);
};

/** `raw` as a local label. A bare number, `PR-N` or a flattened URL is a short ref again, so those
 * get a prefix. */
function localLabel(raw: string, item: string): string {
  const text = raw.replaceAll(UNSAFE, "-").replaceAll(EDGES, "");
  if (text !== "" && !refused(text, new Set(), false)) return text;
  return "item-" + (item.replaceAll(UNSAFE, "-").replaceAll(EDGES, "") || text || "local");
}

/** `value` when its ledger identity in `where` would be unverified, else undefined. */
export function shortRef(
  value: string,
  where: Where,
  repo: string,
  dir: boolean,
): ShortRef | undefined {
  const ref = classify({ ref: value });
  if (ref.raw === "") return undefined;
  const fetched = fetchedRepositories(where);
  const named = repo !== "" && !dir;
  const identity = resolveRoundRef(ref, fetched, named);
  if (identity === undefined || !unverified(identity)) return undefined;
  const { raw, label, item = "", forge } = ref;
  const claim = forge?.name ?? "";
  const project = repo === "" ? (where.cwd.split("/").at(-1) ?? "") : repo;
  const choices = NUMERIC.test(item) ? remoteChoices(identity, fetched, item, project, claim) : [];
  const own = new Set([claim, "github.com/" + claim]);
  return {
    raw,
    label,
    item,
    claim,
    choices: choices.filter((full) => !refused(full, fetched, named)),
    provable: claim.includes("/") && NUMERIC.test(item) && !refused(raw, own, false),
    local: localLabel(raw, item),
  };
}

const canonical = (name: string, aliases: Aliases): string => aliasRepo(name, aliases) ?? name;

/** Whether this project already has review rounds for the item under an unverified spelling. Their
 * findings hold `land-check` for the full ref (#908), so such an item can only go on as it began. */
export function startedShort(
  ref: ShortRef,
  { where, repo, assets, ledger }: { where: Where; repo: string; assets: string; ledger: string },
): boolean {
  const aliases = repoAliases(readAssetsFile(assets).map);
  const project =
    repo === "" ? reviewCheckoutRepo(where, aliases, where.cwd) : canonical(repoKey(repo), aliases);
  let started = false;
  // The whole ledger is read: a rotation meanwhile must defer.
  for (const [, row] of reviewEntries(ledger, {
    events: ["review-round", "review-cap"],
    strict: true,
  })) {
    const [label, name, id] = [row.get("ref"), row.get("repo"), row.get("ref_identity")];
    if (started || typeof label !== "string") continue;
    if (typeof name === "string" && canonical(name, aliases) !== project) continue;
    if (id instanceof Map && !unverified({ kind: id.get("kind"), external: id.get("external") }))
      continue;
    started =
      label === ref.label || (ref.item !== "" && classify({ ref: label }).item === ref.item);
  }
  return started;
}
