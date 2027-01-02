// Cross-project foreign-row predicate for review-round admission without --land (Adenda 6).
// Projects only identity/relation fields on candidate rows, enforces structural/relational vetoes,
// and admits only provably disjoint closed ref_identity shapes whose commits are absent locally.
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { isPrintableText } from "../landing/forge/forge-text.ts";
import { aliasRepo, validRepoName, type Aliases } from "../landing/identity.ts";
import { repository } from "../ledger/forge-ref.ts";
import { namesRoute } from "../shared/identity-spelling.ts";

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
const SHORT_LIKE = pythonRegex(String.raw`^(?:pr[-_ #]+|#)?[0-9]+\Z`, "i");
const SHORT_ISSUE = pythonRegex(String.raw`^#?([1-9][0-9]*)\Z`);
const LOCAL_PR = pythonRegex(String.raw`^pr-[1-9][0-9]{0,31}\Z`, "i");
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
const cleanLocalLabel = (value: string): boolean =>
  value !== "item" &&
  cleanRef(value) === value &&
  !value.includes("#") &&
  !value.includes(":") &&
  !value.startsWith(".") &&
  !namesRoute(value);
const cleanAbsentRef = (ref: unknown): boolean =>
  typeof ref === "string" &&
  ref !== "" &&
  Array.from(ref).length < 64 &&
  cleanRef(ref) === ref &&
  (SHORT_NUM.test(ref) || (cleanLocalLabel(ref) && !SHORT_LIKE.test(ref)));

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
  const same = (raw: string, low: string) =>
    ref === cleanRef(raw) || (gh && ref.toLowerCase() === cleanRef(low));
  if (same(`${auth}/${path}#${item}`, `${cEp}#${item}`)) return true;
  if (
    route !== undefined &&
    (same(`https://${auth}/${path}/${route}/${item}`, `https://${cEp}/${route}/${item}`) ||
      same(`http://${auth}/${path}/${route}/${item}`, `http://${cEp}/${route}/${item}`))
  )
    return true;
  if (ref.includes("://")) {
    const [, host, rawPath, num] = URL_PR.exec(ref) ?? [];
    if (host === undefined || rawPath === undefined || num !== item) return false;
    const stripped = rawPath.endsWith(".git") ? rawPath.slice(0, -4) : rawPath;
    return normEndpoint(host, stripped) === cEp;
  }
  const hash = ref.lastIndexOf("#");
  if (hash <= 0 || ref.slice(hash + 1) !== item) return false;
  const repoPart = ref.slice(0, hash);
  return normEndpointText(repoPart.endsWith(".git") ? repoPart.slice(0, -4) : repoPart) === cEp;
}

function validDisjointPr(
  id: RowFields,
  ref: unknown,
  reqEp: string | undefined,
  fetched: ReadonlySet<string>,
): boolean {
  if ([...id.keys()].length !== 6) return false;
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
    !ITEM_TOKEN.test(item) ||
    !isFields(proof)
  )
    return false;
  const rawRepo = `${auth}/${path}`;
  if (auth.includes("/") || path.endsWith(".git") || repository(rawRepo) !== rawRepo) return false;
  const cEp = rawRepo;
  if (!validPrProof(proof, cEp, item)) return false;
  const cFetch = normEndpointText(nonEmpty(proof, "fetch"));
  if (fetched.has(cEp) || (cFetch !== undefined && fetched.has(cFetch)) || reqEp === cEp)
    return false;
  return prRefMatches(ref, auth, path, cEp, item, nonEmpty(proof, "route"));
}

function issueRefMatches(
  ref: unknown,
  auth: string,
  path: string,
  cEp: string,
  item: string,
): boolean {
  if (typeof ref !== "string" || ref === "" || Array.from(ref).length >= 64 || ref.includes("%"))
    return false;
  if (SHORT_ISSUE.exec(ref)?.[1] === item) return true;
  const gh = cEp.startsWith("github.com/");
  const same = (raw: string, low: string) =>
    ref === cleanRef(raw) || (gh && ref.toLowerCase() === cleanRef(low));
  if (
    same(`${auth}/${path}#${item}`, `${cEp}#${item}`) ||
    same(`https://${auth}/${path}/issues/${item}`, `https://${cEp}/issues/${item}`) ||
    same(`http://${auth}/${path}/issues/${item}`, `http://${cEp}/issues/${item}`)
  )
    return true;
  if (ref.includes("://")) {
    const [, host, rawPath, num] = URL_ISSUE.exec(ref) ?? [];
    if (host === undefined || rawPath === undefined || num !== item) return false;
    const stripped = rawPath.endsWith(".git") ? rawPath.slice(0, -4) : rawPath;
    return normEndpoint(host, stripped) === cEp;
  }
  const hash = ref.lastIndexOf("#");
  if (hash <= 0 || ref.slice(hash + 1) !== item) return false;
  const repoPart = ref.slice(0, hash);
  return normEndpointText(repoPart.endsWith(".git") ? repoPart.slice(0, -4) : repoPart) === cEp;
}

function validDisjointIssue(
  id: RowFields,
  ref: unknown,
  reqEp: string | undefined,
  fetched: ReadonlySet<string>,
): boolean {
  if ([...id.keys()].length !== 6) return false;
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
    !ITEM_NUM.test(item) ||
    !isFields(proof)
  )
    return false;
  const cEp = `${auth}/${path}`;
  if (auth.includes("/") || path.endsWith(".git") || repository(cEp) !== cEp) return false;
  if (
    [...proof.keys()].length !== 2 ||
    proof.get("fetch") !== cEp ||
    proof.get("route") !== "issues"
  )
    return false;
  if (fetched.has(cEp) || reqEp === cEp) return false;
  return issueRefMatches(ref, auth, path, cEp, item);
}

function validUnverified(id: RowFields, ref: unknown): boolean {
  if ([...id.keys()].length !== 5 || id.get("claim") !== "") return false;
  const [kind, item] = [nonEmpty(id, "item_kind"), nonEmpty(id, "item_id")];
  if (
    kind === undefined ||
    !["pr", "unknown", "issue"].includes(kind) ||
    item === undefined ||
    !ITEM_NUM.test(item)
  )
    return false;
  return (
    typeof ref === "string" && Array.from(ref).length < 64 && SHORT_NUM.exec(ref)?.[1] === item
  );
}

function plainLocalNamespace(
  id: RowFields,
  ref: unknown,
  repo: string,
  qRepo: string,
  d: CrossProjectDeps,
): string | undefined {
  if ([...id.keys()].length !== 4) return undefined;
  const [ns, localId] = [nonEmpty(id, "namespace"), nonEmpty(id, "local_id")];
  if (ns === undefined || !validRepoName(ns) || localId === undefined) return undefined;
  if (ref !== localId || Array.from(localId).length >= 64) return undefined;
  if (!cleanLocalLabel(localId) || (!LOCAL_PR.test(localId) && SHORT_LIKE.test(localId)))
    return undefined;
  if (aliasRepo(ns, d.aliases) !== aliasRepo(repo, d.aliases)) return undefined;
  return d.isDisjoint(ns, qRepo) ? ns : undefined;
}

function externalLocalNamespace(id: RowFields, ref: unknown, qRepo: string, d: CrossProjectDeps) {
  if ([...id.keys()].length !== 5 || id.get("external") !== "unverified") return undefined;
  const [ns, localId] = [nonEmpty(id, "namespace"), nonEmpty(id, "local_id")];
  if (ns === undefined || !validRepoName(ns) || localId === undefined || !LOCAL_PR.test(localId))
    return undefined;
  if (ref !== localId || Array.from(localId).length >= 64) return undefined;
  return d.isDisjoint(ns, qRepo) ? ns : undefined;
}

export type CrossProjectRequest = { readonly ep: string | undefined };

export function crossProjectRequest(
  q: { raw: string; repo: string },
  d: CrossProjectDeps,
): CrossProjectRequest | undefined {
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
  d: CrossProjectDeps,
  req: CrossProjectRequest,
): readonly string[] | undefined {
  if (!isFields(id) || id.get("version") !== 1) return undefined;
  const kind = nonEmpty(id, "kind");
  if (kind === "pr") return validDisjointPr(id, ref, req.ep, d.fetched()) ? [repo] : undefined;
  if (kind === "issue")
    return validDisjointIssue(id, ref, req.ep, d.fetched()) ? [repo] : undefined;
  if (kind === "unverified") return validUnverified(id, ref) ? [repo] : undefined;
  if (kind !== "local") return undefined;
  const ns = [...id.keys()].includes("external")
    ? externalLocalNamespace(id, ref, qRepo, d)
    : plainLocalNamespace(id, ref, repo, qRepo, d);
  return ns === undefined ? undefined : [repo, ns];
}

export function disjointCrossProject(
  row: RowFields,
  q: { repo: string },
  d: CrossProjectDeps,
  req: CrossProjectRequest | undefined,
  tied: boolean,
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
  if (!hasIdentity) return !tied && cleanAbsentRef(row.get("ref")) ? [repo] : undefined;
  return disjointIdentity(row.get("ref_identity"), row.get("ref"), repo, q.repo, d, req);
}
