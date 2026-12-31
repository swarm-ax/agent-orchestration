// #3391: which review refs name no verified repository, and what a caller can offer instead.
import { pythonRegex } from "../../parity/regex.ts";
import { aliasRepo, repoAliases, repoKey, type Aliases } from "../landing/identity.ts";
import { fetchedRepositories } from "../ledger/forge-ref.ts";
import { reviewCheckoutRepo, type Where } from "../ledger/log-repo.ts";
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
};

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
  const identity = resolveRoundRef(ref, fetched, repo !== "" && !dir);
  if (identity === undefined || !unverified(identity)) return undefined;
  const { raw, label, item = "", forge } = ref;
  const claim = forge?.name ?? "";
  const project = repo === "" ? (where.cwd.split("/").at(-1) ?? "") : repo;
  const choices = NUMERIC.test(item) ? remoteChoices(identity, fetched, item, project, claim) : [];
  return { raw, label, item, claim, choices };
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
