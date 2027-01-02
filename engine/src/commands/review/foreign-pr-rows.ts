// Cross-project foreign-row predicate for review-round admission without --land (Adenda 6 & 8).
// Projects only identity/relation fields on candidate rows, enforces structural/relational vetoes,
// and admits only provably disjoint closed ref_identity shapes whose commits are absent locally.
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { isPrintableText } from "../landing/forge/forge-text.ts";
import { aliasRepo, validRepoName, type Aliases } from "../landing/identity.ts";
import { repository } from "../ledger/forge-ref.ts";
import { namesRoute, spelling } from "../shared/identity-spelling.ts";

export interface RowFields {
  get(key: string): unknown;
  keys(): Iterable<unknown>;
}
export interface CrossProjectDeps {
  readonly aliases: Aliases;
  reqId(repo: string): RowFields | undefined;
  fetched(): ReadonlySet<string>;
  isDisjoint(other: string | undefined, repo: string): boolean;
}
export type CrossProjectRequest = { readonly ep: string | undefined };
type Decoded = readonly [string, string, string];
type Deps = CrossProjectDeps;
type Req = CrossProjectRequest;
const isFields = (value: unknown): value is RowFields => value instanceof Map;
// Conservative presence vetoes on foreign candidate rows (Adenda 6 Section 2).
const VETO_KEYS = new Set(
  (
    "shadow link linked_issues repo_transfers amends correction row_digest " +
    "rehome_from rehomed_from pin pinned disputed_authorship author_conflict " +
    "obligation obligations disappearing_obligation approval authorized_exception " +
    "invalidates moved_from supersedes waiver"
  ).split(" "),
);
const ITEM_TOKEN = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9_.:-]*\Z`);
const ITEM_NUM = pythonRegex(String.raw`^[1-9][0-9]*\Z`);
const SHORT_NUM = pythonRegex(String.raw`^(?:pr[-_ #]+|#)?([1-9][0-9]*)\Z`, "i");
const SHORT_PADDED = pythonRegex(String.raw`^(?:pr[-_ #]+|#)?0*[1-9][0-9]*\Z`, "i");
const SHORT_LIKE = pythonRegex(String.raw`^(?:pr[-_ #]+|#)?[0-9]+\Z`, "i");
const SHORT_ISSUE = pythonRegex(String.raw`^#?([1-9][0-9]*)\Z`);
const LOCAL_PR = pythonRegex(String.raw`^pr-[1-9][0-9]{0,31}\Z`, "i");
const CLEAN_HOST_HASH = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]*#([1-9][0-9]*)\Z`);
const OWNER_REPO_HASH = pythonRegex(String.raw`^[A-Za-z0-9_.~-]+/[A-Za-z0-9_.~-]+#[1-9][0-9]*\Z`);
const CLEAN_URL_PREFIX = pythonRegex(String.raw`^[Hh][Tt][Tt][Pp][Ss]?:-`);
const PR_ROUTES = ["pull", "pulls", "pull-requests", "merge_requests"];
const URL_PR = pythonRegex(
  String.raw`^https?://([^/?#@]+)/([^?#]+?)(?:/-)?/(?:pulls?|pull-requests|merge_requests)/([1-9][0-9]*)(?:/[^?#]*)?(?:[?#].*)?\Z`,
  "i",
);
const URL_ISSUE = pythonRegex(
  String.raw`^https?://([^/?#@]+)/([^?#]+?)(?:/-)?/issues/([1-9][0-9]*)/?\Z`,
  "i",
);
const nonEmpty = (fields: RowFields, key: string): string | undefined => {
  const value = fields.get(key);
  return typeof value === "string" && value !== "" ? value : undefined;
};
const shortText = (v: unknown): v is string =>
  typeof v === "string" && v !== "" && Array.from(v).length < 64 && isPrintableText(v);
const isVetoedKey = (key: unknown): boolean => {
  if (typeof key !== "string") return true;
  if (VETO_KEYS.has(key) || key.startsWith("parent_") || key.startsWith("amendment_")) return true;
  if (key.startsWith("_") && key !== "_ledger_order" && key !== "_source_digest") return true;
  return key !== "ref_identity" && key.split("_").includes("identity");
};
const validEvent = (event: unknown): event is string =>
  typeof event === "string" &&
  event.trim() !== "" &&
  isPrintableText(event) &&
  event !== "identity-correction";

export function hasForeignVeto(row: RowFields): boolean {
  if (!validEvent(row.get("event"))) return true;
  for (const key of row.keys()) if (isVetoedKey(key)) return true;
  return false;
}
const normEndpoint = (authority?: string, path?: string): string | undefined =>
  authority === undefined || path === undefined || authority.includes("/")
    ? undefined
    : (repository(`${authority.toLowerCase()}/${path}`) ?? undefined);
const normEndpointText = (raw?: string): string | undefined => {
  const slash = raw?.indexOf("/") ?? -1;
  return slash > 0 && raw !== undefined
    ? normEndpoint(raw.slice(0, slash), raw.slice(slash + 1))
    : undefined;
};
const noUrlMeta = (v: string): boolean =>
  !v.includes("://") && !v.includes("%") && !v.includes("@") && !v.includes("?");
const cleanLocalLabel = (v: string): boolean =>
  v !== "item" &&
  cleanRef(v) === v &&
  !v.includes("#") &&
  !v.includes(":") &&
  !v.startsWith(".") &&
  !namesRoute(v);
function isCleanUrl(ref: string, item?: string): boolean {
  if (!CLEAN_URL_PREFIX.test(ref) || ref.includes("/") || !noUrlMeta(ref) || cleanRef(ref) !== ref)
    return false;
  const sp = spelling(ref);
  return (
    sp.shape === "flattened" &&
    (item === undefined || (sp.parts.length === 1 && sp.parts[0] === item))
  );
}
function validAbsentHostPath(ref: string, dec: Decoded | undefined, req: Req, d: Deps): boolean {
  if (!noUrlMeta(ref) || dec === undefined) return false;
  const [kind, cEp, item] = dec;
  if ((kind !== "pr" && kind !== "unknown") || !ITEM_NUM.test(item) || repository(cEp) !== cEp)
    return false;
  return cEp !== req.ep && !d.fetched().has(cEp);
}
function validAbsentRef(
  ref: unknown,
  tied: boolean,
  dec: Decoded | undefined,
  req: Req,
  d: Deps,
): boolean {
  if (!shortText(ref)) return false;
  if (cleanRef(ref) === ref && !SHORT_NUM.test(ref) && CLEAN_HOST_HASH.test(ref)) return true;
  if (isCleanUrl(ref) || validAbsentHostPath(ref, dec, req, d)) return true;
  if (tied) return false;
  if (SHORT_PADDED.test(ref)) return true;
  if (cleanRef(ref) === ref && cleanLocalLabel(ref) && !SHORT_LIKE.test(ref)) return true;
  return dec === undefined && noUrlMeta(ref) && OWNER_REPO_HASH.test(ref);
}
function validPrProof(proof: RowFields, repo: string, itemId: string): boolean {
  const size = [...proof.keys()].length;
  if (size === 1) return proof.get("fetch") === repo;
  if (size !== 2 || !ITEM_NUM.test(itemId)) return false;
  if (proof.get("fetch") === repo) return PR_ROUTES.includes(nonEmpty(proof, "route") ?? "");
  return (
    proof.get("adapter") === "github" &&
    proof.get("target") === `${repo}#${itemId}` &&
    repo.split("/").length === 3
  );
}
function matchesHashOrUrl(ref: string, cEp: string, item: string, urlRe: RegExp): boolean {
  if (ref.includes("://")) {
    const [, host, rawPath, num] = urlRe.exec(ref) ?? [];
    if (host === undefined || rawPath === undefined || num !== item) return false;
    return normEndpoint(host, rawPath.endsWith(".git") ? rawPath.slice(0, -4) : rawPath) === cEp;
  }
  const hash = ref.lastIndexOf("#");
  if (hash <= 0 || ref.slice(hash + 1) !== item) return false;
  const repoPart = ref.slice(0, hash);
  return normEndpointText(repoPart.endsWith(".git") ? repoPart.slice(0, -4) : repoPart) === cEp;
}
const sameCleaned = (ref: string, gh: boolean, raw: string, low: string): boolean =>
  ref === cleanRef(raw) || (gh && ref.toLowerCase() === cleanRef(low));
const sameRouteUrl = (
  ref: string,
  gh: boolean,
  auth: string,
  path: string,
  cEp: string,
  route: string,
  item: string,
): boolean =>
  sameCleaned(
    ref,
    gh,
    `https://${auth}/${path}/${route}/${item}`,
    `https://${cEp}/${route}/${item}`,
  ) ||
  sameCleaned(ref, gh, `http://${auth}/${path}/${route}/${item}`, `http://${cEp}/${route}/${item}`);
function matchesPathShorthand(
  ref: string,
  auth: string,
  path: string,
  cEp: string,
  item: string,
  gh: boolean,
): boolean {
  if (!ITEM_NUM.test(item) || ref.includes("%")) return false;
  const [raw, low] = [`${path}#${item}`, `${cEp.slice(auth.length + 1)}#${item}`];
  return sameCleaned(ref, gh, raw, low) || ref === raw || (gh && ref.toLowerCase() === low);
}
function prRefMatches(
  ref: unknown,
  auth: string,
  path: string,
  cEp: string,
  item: string,
  route?: string,
): boolean {
  if (typeof ref !== "string" || ref === "" || Array.from(ref).length >= 64) return false;
  if (SHORT_NUM.exec(ref)?.[1] === item) return true;
  const gh = cEp.startsWith("github.com/");
  if (
    sameCleaned(ref, gh, `${auth}/${path}#${item}`, `${cEp}#${item}`) ||
    matchesPathShorthand(ref, auth, path, cEp, item, gh)
  )
    return true;
  if (route !== undefined && sameRouteUrl(ref, gh, auth, path, cEp, route, item)) return true;
  return matchesHashOrUrl(ref, cEp, item, URL_PR);
}
function parseForgeId(id: RowFields, itemRe: RegExp) {
  if ([...id.keys()].length !== 6) return undefined;
  const [auth, path, item, proof] = [
    nonEmpty(id, "authority"),
    nonEmpty(id, "repo_path"),
    nonEmpty(id, "item_id"),
    id.get("proof"),
  ];
  if (
    auth === undefined ||
    path === undefined ||
    item === undefined ||
    !itemRe.test(item) ||
    !isFields(proof)
  )
    return undefined;
  const cEp = `${auth}/${path}`;
  if (auth.includes("/") || path.endsWith(".git") || repository(cEp) !== cEp) return undefined;
  return { auth, path, item, proof, cEp };
}
function validDisjointPr(
  id: RowFields,
  ref: unknown,
  reqEp: string | undefined,
  fetched: ReadonlySet<string>,
  tied: boolean,
): boolean {
  const f = parseForgeId(id, ITEM_TOKEN);
  if (f === undefined || !validPrProof(f.proof, f.cEp, f.item)) return false;
  const cFetch = normEndpointText(nonEmpty(f.proof, "fetch"));
  if (fetched.has(f.cEp) || (cFetch !== undefined && fetched.has(cFetch)) || reqEp === f.cEp)
    return false;
  return (
    (!tied && ref === "item") ||
    prRefMatches(ref, f.auth, f.path, f.cEp, f.item, nonEmpty(f.proof, "route"))
  );
}
function issueRefMatches(
  ref: unknown,
  auth: string,
  path: string,
  cEp: string,
  item: string,
): boolean {
  if (!shortText(ref) || ref.includes("%")) return false;
  if (SHORT_ISSUE.exec(ref)?.[1] === item) return true;
  const gh = cEp.startsWith("github.com/");
  if (
    sameCleaned(ref, gh, `${auth}/${path}#${item}`, `${cEp}#${item}`) ||
    sameRouteUrl(ref, gh, auth, path, cEp, "issues", item)
  )
    return true;
  return matchesHashOrUrl(ref, cEp, item, URL_ISSUE);
}
function validDisjointIssue(
  id: RowFields,
  ref: unknown,
  reqEp: string | undefined,
  fetched: ReadonlySet<string>,
): boolean {
  const f = parseForgeId(id, ITEM_NUM);
  if (f === undefined || [...f.proof.keys()].length !== 2) return false;
  if (f.proof.get("fetch") !== f.cEp || f.proof.get("route") !== "issues") return false;
  if (fetched.has(f.cEp) || reqEp === f.cEp) return false;
  return issueRefMatches(ref, f.auth, f.path, f.cEp, f.item);
}
const validRepoClaim = (claim: string, repo: string, qRepo: string, d: Deps) =>
  validRepoName(claim) &&
  cleanRef(claim) === claim &&
  !claim.includes("/") &&
  !claim.includes("#") &&
  !namesRoute(claim) &&
  aliasRepo(claim, d.aliases) === aliasRepo(repo, d.aliases) &&
  d.isDisjoint(claim, qRepo);
function validQualifiedClaim(claim: string, req: Req, fetched: ReadonlySet<string>): boolean {
  if (!isPrintableText(claim) || claim.includes("#") || !noUrlMeta(claim) || namesRoute(claim))
    return false;
  const slash = claim.indexOf("/");
  if (slash <= 0) return false;
  const [host, path] = [claim.slice(0, slash), claim.slice(slash + 1)];
  if (!path.includes("/") || (!host.includes(".") && !host.includes(":") && host !== "localhost"))
    return false;
  const cEp = normEndpoint(host, path);
  if (cEp === undefined || (req.ep === undefined && fetched.size === 0)) return false;
  return cEp !== req.ep && !fetched.has(cEp);
}
function validUnverified(
  id: RowFields,
  ref: unknown,
  repo: string,
  qRepo: string,
  req: Req,
  d: Deps,
): boolean {
  if ([...id.keys()].length !== 5) return false;
  const [kind, item, claim] = [nonEmpty(id, "item_kind"), nonEmpty(id, "item_id"), id.get("claim")];
  if (
    kind === undefined ||
    !["pr", "unknown", "issue"].includes(kind) ||
    item === undefined ||
    !ITEM_NUM.test(item) ||
    typeof claim !== "string" ||
    !shortText(ref)
  )
    return false;
  const shortOk = SHORT_NUM.exec(ref)?.[1] === item;
  if (claim === "") return shortOk;
  if (cleanRef(ref) !== ref) return false;
  const hostHashOk = CLEAN_HOST_HASH.exec(ref)?.[1] === item;
  if (validRepoClaim(claim, repo, qRepo, d)) return shortOk || hostHashOk;
  return (
    validQualifiedClaim(claim, req, d.fetched()) && (shortOk || hostHashOk || isCleanUrl(ref, item))
  );
}
function parseLocalBase(id: RowFields, ref: unknown) {
  const [ns, localId] = [nonEmpty(id, "namespace"), nonEmpty(id, "local_id")];
  if (ns === undefined || !validRepoName(ns) || localId === undefined) return undefined;
  if (ref !== localId || Array.from(localId).length >= 64) return undefined;
  return { ns, localId };
}
function plainLocalNamespace(id: RowFields, ref: unknown, repo: string, qRepo: string, d: Deps) {
  if ([...id.keys()].length !== 4) return undefined;
  const loc = parseLocalBase(id, ref);
  if (loc === undefined) return undefined;
  if (
    !cleanLocalLabel(loc.localId) ||
    (!LOCAL_PR.test(loc.localId) && SHORT_LIKE.test(loc.localId))
  )
    return undefined;
  if (aliasRepo(loc.ns, d.aliases) !== aliasRepo(repo, d.aliases)) return undefined;
  return d.isDisjoint(loc.ns, qRepo) ? loc.ns : undefined;
}
function externalLocalNamespace(id: RowFields, ref: unknown, qRepo: string, d: Deps) {
  if ([...id.keys()].length !== 5 || id.get("external") !== "unverified") return undefined;
  const loc = parseLocalBase(id, ref);
  return loc !== undefined && LOCAL_PR.test(loc.localId) && d.isDisjoint(loc.ns, qRepo)
    ? loc.ns
    : undefined;
}

export function crossProjectRequest(q: { raw: string; repo: string }, d: Deps): Req | undefined {
  const reqId = d.reqId(q.repo);
  if (!isFields(reqId) || reqId.get("version") !== 1) return undefined;
  const kind = nonEmpty(reqId, "kind");
  if (kind === "pr") {
    const ep = normEndpoint(nonEmpty(reqId, "authority"), nonEmpty(reqId, "repo_path"));
    return ep === undefined ? undefined : { ep };
  }
  const bare = reqId.get("claim") === "" && !q.raw.includes("/") && !q.raw.includes("://");
  return kind === "unverified" && bare ? { ep: undefined } : undefined;
}
function disjointIdentity(
  id: unknown,
  ref: unknown,
  repo: string,
  qRepo: string,
  d: Deps,
  req: Req,
  tied: boolean,
): readonly string[] | undefined {
  if (!isFields(id) || id.get("version") !== 1) return undefined;
  const kind = nonEmpty(id, "kind");
  if (kind === "pr")
    return validDisjointPr(id, ref, req.ep, d.fetched(), tied) ? [repo] : undefined;
  if (kind === "issue")
    return validDisjointIssue(id, ref, req.ep, d.fetched()) ? [repo] : undefined;
  if (kind === "unverified")
    return validUnverified(id, ref, repo, qRepo, req, d) ? [repo] : undefined;
  if (kind !== "local") return undefined;
  const ns = [...id.keys()].includes("external")
    ? externalLocalNamespace(id, ref, qRepo, d)
    : plainLocalNamespace(id, ref, repo, qRepo, d);
  return ns === undefined ? undefined : [repo, ns];
}

export function disjointCrossProject(
  row: RowFields,
  q: { repo: string },
  d: Deps,
  req: Req | undefined,
  tied: boolean,
  decoded?: Decoded,
): readonly string[] | undefined {
  if (req === undefined) return undefined;
  const repo = row.get("repo");
  if (typeof repo !== "string" || !validRepoName(repo) || !validEvent(row.get("event")))
    return undefined;
  let hasIdentity = false;
  for (const key of row.keys()) {
    if (isVetoedKey(key)) return undefined;
    if (key === "ref_identity") hasIdentity = true;
  }
  if (!d.isDisjoint(repo, q.repo)) return undefined;
  if (!hasIdentity)
    return validAbsentRef(row.get("ref"), tied, decoded, req, d) ? [repo] : undefined;
  return disjointIdentity(row.get("ref_identity"), row.get("ref"), repo, q.repo, d, req, tied);
}
