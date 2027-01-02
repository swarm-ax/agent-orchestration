// Cross-project PR & unverified foreign-row predicate for review-round admission.
// Admits only provably disjoint rows whose commits can be ruled out locally; identity-bearing
// fields, same/aliased/renamed/shallow repos, and unknown keys remain deferred to Python.
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { validRepoName, type Aliases } from "../landing/identity.ts";
import { repository } from "../ledger/forge-ref.ts";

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

const CROSS_EVENTS = new Set(
  (
    "review-round self-review select select-receipt select-floor complete dispatch-check " +
    "review-cap implementation merge-review-chain"
  ).split(" "),
);
// Keys provably irrelevant to cross-project locality/identity, plus the 6 commit witness fields
// checked by sharedCommit. Identity-bearing keys (shadow, link, linked_issues, obligation,
// repo_transfers, parent_*, amendment_*, amends, correction, row_digest, pin, disputed_authorship,
// author_conflict) and any unknown key remain excluded and defer.
const CROSS_KEYS = new Set(
  (
    "event repo ref ref_identity run_id role provider model effort result complexity risk ts " +
    "skill_version host_id idempotency_key base head old_base old_head delta_from " +
    "candidate_parent worker_run worker provider_instance harness exact_run exact_shorthand " +
    "ref_shadow _ledger_order checkout_head candidate_sha256 candidate_manifest_sha256 " +
    "version_target scope dirty full_rebase patch_id budget_key preserved_from charge_v1 " +
    "is_foreign_clean foreign_clean evidence report report_id report_sha256 finding_classes " +
    "finding_class findings blocking paths items unexecuted resolves implementer family " +
    "author_family relation reviewer selection selection_id selection_run_id cycle cap_cycle " +
    "attempt attempt_key decision cap_decision carb_decision carb_state hygiene_delta " +
    "adjudication_ids adjudications brief_sha surface_rule task_shape quota_reason_mask note " +
    "reason rung candidates score_breakdown rubric pacing provisional emergency service_tier " +
    "hard tail verified requested effective outcome ui mismatch mismatches executed " +
    "executed_model expected observed_run reported metered_approved surface status " +
    "failure_class unflagged review_families usable_review_families"
  ).split(" "),
);
const ITEM_TOKEN = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9_.:-]*\Z`);
const ITEM_NUM = pythonRegex(String.raw`^[1-9][0-9]*\Z`);
const SHORT_NUM = pythonRegex(String.raw`^(?:pr[-_ #]+|#)?([1-9][0-9]*)\Z`, "i");
const LOCAL_PR = pythonRegex(String.raw`^pr-[1-9][0-9]{0,31}\Z`, "i");
const PR_ROUTES = ["pull", "pulls", "pull-requests", "merge_requests"];
const URL_PR = pythonRegex(
  String.raw`^https?://([^/?#@]+)/([^?#]+?)(?:/-)?/(?:pulls?|pull-requests|merge_requests)/([1-9][0-9]*)(?:/[^?#]*)?(?:[?#].*)?\Z`,
  "i",
);

const nonEmpty = (fields: RowFields, key: string): string | undefined => {
  const value = fields.get(key);
  return typeof value === "string" && value !== "" ? value : undefined;
};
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

export function disjointCrossProject(
  row: RowFields,
  q: { repo: string },
  d: CrossProjectDeps,
  req: CrossProjectRequest | undefined,
): readonly string[] | undefined {
  if (req === undefined) return undefined;
  const [repo, event] = [row.get("repo"), row.get("event")];
  if (typeof repo !== "string" || !validRepoName(repo)) return undefined;
  if (typeof event !== "string" || !CROSS_EVENTS.has(event)) return undefined;
  for (const key of row.keys())
    if (typeof key !== "string" || !CROSS_KEYS.has(key)) return undefined;
  if (!d.isDisjoint(repo, q.repo)) return undefined;
  const id = row.get("ref_identity");
  if (!isFields(id) || id.get("version") !== 1) return undefined;
  const kind = nonEmpty(id, "kind");
  if (kind === "pr")
    return validDisjointPr(id, row.get("ref"), req.ep, d.fetched()) ? [repo] : undefined;
  if (kind === "unverified") return validUnverified(id, row.get("ref")) ? [repo] : undefined;
  if (kind !== "local") return undefined;
  const ns = externalLocalNamespace(id, row.get("ref"), q.repo, d);
  return ns === undefined ? undefined : [repo, ns];
}
