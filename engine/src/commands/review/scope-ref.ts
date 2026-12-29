// `scope --ref` forge spellings: `_claim`, `_resolve_input`, `_decode`, `_compare_refs` and
// `_candidate_number` of orch_gate_identity_refs.py, and `shadow_match` for the scope reader.
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { shown } from "../../supervision/text.ts";
import { landingRemoteRepo } from "../landing/forge/remotes.ts";
import { aliasRepo, type Aliases } from "../landing/identity.ts";
import { repository } from "../ledger/forge-ref.ts";
import type { Entry } from "./ledger-read.ts";
import { brokenFlatUrl, flatUrl, spelledItems, spells } from "./scope-spelling.ts";

type Row = Entry[1];
/** `_claim`: `name` is empty when the spelling states no repository. */
export type Claim = {
  name: string;
  kind?: string | undefined;
  item: string;
  route?: string | undefined;
};
export type Key = { kind: string; repo: string; item: string };
export type Subject = {
  raw: string;
  /** The `ref` the new row records. */
  ref: string;
  repo: string;
  claim: Claim | undefined;
  identity: Record<string, unknown>;
  key: Key | undefined;
  /** The repositories the checkout fetches from, when the identity was read from them. */
  fetched?: ReadonlySet<string> | undefined;
};
export type Diff = { reader: string; current: string; shadow: string };

export const ROUTE = pythonRegex(
  String.raw`^(https?)://([^/?#@\[\]\s]+)/(.+)/(pulls?|pull-requests|issues|merge_requests)/([1-9][0-9]*)(?:/[^?#\s\x00-\x1f\x7f]*)?\Z`,
  "i",
);
const NUMBER = pythonRegex(String.raw`^[1-9][0-9]*\Z`);
const PULL_ROUTES = ["pull", "pulls", "pull-requests", "merge_requests"];
const SHORT = pythonRegex(String.raw`^(?:pr[-_ #]+|#)?([0-9]+)\Z`, "i");
const ITEM = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9_.:-]*\Z`);
const MANGLED = pythonRegex(String.raw`^https?:-`, "i");

const github = (repo: string): boolean => repo.startsWith("github.com/");

function urlClaim(value: string): Claim {
  const match = ROUTE.exec(value);
  if (match !== null) {
    const [, scheme = "", netloc = "", path = "", route = "", item = ""] = match;
    const trimmed = path.endsWith("/-") ? path.slice(0, -2) : path;
    const landed = landingRemoteRepo(`${scheme.toLowerCase()}://${netloc}/${trimmed}`);
    const name = landed === null ? null : repository(landed);
    const lower = route.toLowerCase();
    if (name !== null)
      return { name, kind: lower === "issues" ? "issue" : "pr", item, route: lower };
  }
  return { name: "", item: "" };
}

export function claimOf(value: string): Claim | undefined {
  if (value.includes("://")) return urlClaim(value);
  const short = SHORT.exec(value);
  if (short !== null) {
    const pr = value.slice(0, 2).toLowerCase() === "pr" ? "pr" : undefined;
    return { name: "", kind: pr, item: short[1] ?? "" };
  }
  const at = value.lastIndexOf("#");
  const repo = at < 0 ? "" : value.slice(0, at);
  const item = value.slice(at + 1);
  if (repo !== "" && ITEM.test(item))
    return { name: repo.endsWith(".git") ? repo.slice(0, -4) : repo, item };
  return value.includes("#") || MANGLED.test(value) ? { name: "", item: "" } : undefined;
}

/** `_qualified`: a name that states its own host. */
function qualified(name: string): string | null {
  const slash = name.indexOf("/");
  const host = name.slice(0, slash);
  const path = name.slice(slash + 1);
  const hosted = host.includes(".") || host.includes(":") || host === "localhost";
  return path.includes("/") && hosted ? repository(`${host.toLowerCase()}/${path}`) : null;
}

/** `shared_numbers` folds GitHub only: elsewhere a fetch proof alone says nothing about the kind. */
export function forgeKey(kind: string, repo: string, item: string, routed: boolean): Key {
  return { kind: !routed && kind === "pr" && !github(repo) ? "unknown" : kind, repo, item };
}

function text(map: Row, name: string): string {
  const value = map.get(name);
  return typeof value === "string" ? value : "";
}

function decodeFact(fact: Row): Key | undefined {
  const kind = text(fact, "kind");
  if (kind === "local") {
    const external: unknown = fact.get("external");
    const repo = text(fact, "namespace");
    const item = text(fact, "local_id");
    const claimed = external === "unverified";
    if (fact.size !== (fact.has("external") ? 5 : 4) || repo === "" || item === "")
      return undefined;
    if (!claimed && external !== undefined && external !== null) return undefined;
    return { kind: claimed ? "claim" : "local", repo, item };
  }
  const proof: unknown = fact.get("proof");
  const repo = `${text(fact, "authority")}/${text(fact, "repo_path")}`;
  const item = text(fact, "item_id");
  if (!["pr", "issue", "unknown"].includes(kind) || fact.size !== 6 || item === "")
    return undefined;
  if (!(proof instanceof Map) || repository(repo) !== repo) return undefined;
  if (text(fact, "authority").includes("/") || !ITEM.test(item)) return undefined;
  if (adapterProof(proof, repo, item))
    return kind === "pr" ? { kind: "github", repo, item } : undefined;
  return proof.get("fetch") === repo ? fetchKey(proof, kind, repo, item) : undefined;
}

/** A proof from the checkout's fetch remote, alone or with the route of the URL that named the item. */
function fetchKey(proof: Row, kind: string, repo: string, item: string): Key | undefined {
  if (proof.size === 1) return forgeKey(kind, repo, item, false);
  const route: unknown = proof.get("route");
  const routes = kind === "issue" ? ["issues"] : PULL_ROUTES;
  const named = typeof route === "string" && routes.includes(route);
  if (proof.size !== 2 || kind === "unknown" || !named || !NUMBER.test(item)) return undefined;
  return { kind, repo, item };
}

/** The proof a live GitHub read stores; its repository is `github.com/OWNER/NAME`. */
function adapterProof(proof: Row, repo: string, item: string): boolean {
  return (
    proof.size === 2 &&
    proof.get("adapter") === "github" &&
    proof.get("target") === `${repo}#${item}` &&
    repo.split("/").length === 3 &&
    NUMBER.test(item)
  );
}

/** `_decode`: the key a stored row proves, `undefined` when it proves none. */
function decodeRow(row: Row): Key | undefined {
  if (row.has("ref_identity")) {
    const fact = row.get("ref_identity");
    return fact instanceof Map && fact.get("version") === 1 ? decodeFact(fact) : undefined;
  }
  const value = text(row, "ref");
  if (value === "") return undefined;
  const claim = claimOf(value);
  if (claim !== undefined) {
    const repo = value.includes("://") ? claim.name : qualified(claim.name);
    if (repo === null || repo === "") return undefined;
    const kind = claim.kind ?? (github(repo) ? "pr" : "unknown");
    return { kind, repo, item: claim.item };
  }
  const namespace = text(row, "repo");
  return value.length === 64 || namespace === ""
    ? undefined
    : { kind: "legacy", repo: namespace, item: value };
}

const forgeKind = (key: Key) => ["pr", "issue", "unknown", "github"].includes(key.kind);
const stored = (key: Key) => key.kind === "local" || key.kind === "legacy";

/**
 * `_compare_refs`. Python also reads two different local labels that clean alike as unresolved;
 * scope never shows that: such a row is neither admitted nor states a number.
 */
function compareRefs(first: Key | undefined, second: Key | undefined, aliases: Aliases): string {
  if (first === undefined || second === undefined) return "unresolved";
  if (first.kind === "claim" || second.kind === "claim") return "unresolved";
  const item = first.repo === second.repo && first.item === second.item;
  if (item && forgeKind(first) && forgeKind(second)) {
    if (github(first.repo) || first.kind === "github" || second.kind === "github") return "same";
    if (first.kind === "unknown" || second.kind === "unknown") return "unresolved";
  }
  if (item && first.kind === second.kind) return "same";
  const named = (repo: string) => aliases.get(repo) ?? repo;
  const local = stored(first) && stored(second) && first.item === second.item;
  return local && named(first.repo) === named(second.repo) ? "same" : "distinct";
}

/** `_candidate_number`: the number a row states, whatever it proves. */
function candidateNumber(row: Row): string | undefined {
  let label: unknown = row.get("ref");
  if (row.has("ref_identity")) {
    const fact = row.get("ref_identity");
    if (!(fact instanceof Map)) return undefined;
    if (fact.get("external") !== "unverified") {
      const item: unknown = fact.get("item_id");
      return typeof item === "string" ? item : undefined;
    }
    const local: unknown = fact.get("local_id");
    label = local;
  }
  return typeof label === "string" ? claimOf(label)?.item : undefined;
}

export const sameProject = (row: Row, repo: string, aliases: Aliases): boolean => {
  const named = row.get("repo");
  return typeof named === "string" && (aliasRepo(named, aliases) ?? named) === repo;
};

/** The ref and identity facts a row states, then the issues it links. */
function statedLabels(row: Row): string[] {
  const id = row.get("ref_identity");
  const facts: unknown[] =
    id instanceof Map ? [id.get("item_id"), id.get("local_id"), id.get("claim")] : [];
  const links = row.get("linked_issues");
  const listed: readonly unknown[] = Array.isArray(links) ? links : [];
  const values: unknown[] = [row.get("ref"), ...facts, ...listed];
  return values.filter((value) => typeof value === "string");
}

/** A row that may state this subject's item, which Python weighs when another project wrote it. */
export function sharesItem(row: Row, subject: Subject): boolean {
  const { claim, raw } = subject;
  const cleaned = cleanRef(raw);
  const labels = statedLabels(row);
  // The ledger cuts a label at 64 characters, and one may encode its number.
  const cut = (value: string) =>
    (value.length === 64 && cleaned?.startsWith(value) === true) ||
    (cleaned?.length === 64 && cleanRef(value) === cleaned);
  if (labels.some((value) => value.includes("%") || cut(value))) return true;
  if (claim === undefined) {
    const wanted = new Set([raw, cleaned ?? raw]);
    const stated = labels.flatMap((value) => [
      value,
      cleanRef(value) ?? value,
      claimOf(value)?.item ?? value,
      ...spelledItems(value),
    ]);
    return wanted.has(candidateNumber(row) ?? "") || stated.some((value) => wanted.has(value));
  }
  // A label may pad its number with zeros.
  let first = 0;
  while (claim.item[first] === "0" && first < claim.item.length - 1) first += 1;
  return mentions(row, `0*${claim.item.slice(first)}`);
}

/** The route and number a label states as a URL, whole or flattened; a cut label states none. */
function labelRoutes(label: string): { route: string; item: string }[] {
  if (label.length === 64) return [];
  const match = ROUTE.exec(label);
  const url = match === null ? undefined : { route: match[4] ?? "", item: match[5] ?? "" };
  return [flatUrl(label), url].filter((one) => one !== undefined);
}

/**
 * A row of this project whose URL label Python reads against it: a flattened one ends in no number,
 * or it states another number, route or kind than the stored identity.
 */
export function contradicted(row: Row, subject: Subject): boolean {
  const item = subject.claim?.item;
  if (item === undefined || !mentions(row, item)) return false;
  const label = text(row, "ref");
  if (brokenFlatUrl(label)) return true;
  const fact = row.get("ref_identity");
  if (!(fact instanceof Map)) return false;
  const stated: unknown = fact.get("item_id");
  const kind: unknown = fact.get("kind");
  const proof: unknown = fact.get("proof");
  const proved: unknown = proof instanceof Map ? proof.get("route") : undefined;
  return labelRoutes(label).some((one) => {
    const route = one.route.toLowerCase();
    const named = route === "issues" ? "issue" : "pr";
    return (
      (typeof stated === "string" && stated !== one.item) ||
      (typeof proved === "string" && proved !== route) ||
      ((kind === "pr" || kind === "issue") && kind !== named)
    );
  });
}

/**
 * A row of this project that proves the item in another repository of the same forge, one the
 * checkout does not fetch from: Python holds it until the owner confirms the move.
 */
export function maybeMoved(row: Row, subject: Subject): boolean {
  const prior = decodeRow(row);
  const { key, fetched } = subject;
  if (prior === undefined || key === undefined || !forgeKind(prior) || !forgeKind(key))
    return false;
  const host = (repo: string) => repo.slice(0, repo.indexOf("/"));
  return (
    prior.item === key.item &&
    prior.repo !== key.repo &&
    host(prior.repo) === host(key.repo) &&
    fetched?.has(prior.repo) !== true
  );
}

/**
 * Rows of a non-GitHub item that only Python's projection tells apart: one that stored no identity,
 * or issue and merge request rows of one number. `routes` gathers the kinds seen so far.
 */
export function projectedOnly(row: Row, subject: Subject, routes: Set<string>): boolean {
  const item = subject.claim?.item;
  if (item === undefined || !mentions(row, item)) return false;
  const key = decodeRow(row);
  const forge = [key, subject.key].find((one) => one !== undefined && forgeKind(one));
  if (forge === undefined || github(forge.repo)) return false;
  if (!row.has("ref_identity")) return true;
  if (key === undefined || !forgeKind(key)) return false;
  routes.add(`${key.kind} ${key.repo}`);
  return routes.has(`issue ${key.repo}`) && routes.has(`pr ${key.repo}`);
}

/** The shadow delta of a row, unless it is unresolved evidence about another number. */
function shadowDiff(
  row: Row,
  subject: Subject,
  admitted: boolean,
  answer: string,
): Diff | undefined {
  const item = subject.claim?.item ?? "";
  const unrelated =
    answer === "unresolved" && !admitted && (item === "" || item !== candidateNumber(row));
  const current = admitted ? "same" : "distinct";
  return unrelated || answer === current ? undefined : { reader: "scope", current, shadow: answer };
}

/** Two verified repositories, whose long URLs can still clean to one ledger key. */
const otherRepo = (a: Key | undefined, b: Key | undefined): boolean =>
  a !== undefined && b !== undefined && forgeKind(a) && forgeKind(b) && a.repo !== b.repo;

const otherItem = (a: Key | undefined, b: Key | undefined): boolean =>
  a !== undefined && b !== undefined && forgeKind(a) && forgeKind(b) && a.item !== b.item;

/** An exact label of this subject, which the projection admits without proof of identity. */
function exactLabel(row: Row, subject: Subject): boolean {
  const label = row.get("ref");
  const prior = decodeRow(row);
  if (otherRepo(prior, subject.key)) return false;
  // A cut label proves nothing against an identity that names another item.
  if (typeof label === "string" && label.length === 64 && otherItem(prior, subject.key))
    return false;
  if (label === subject.raw) return true;
  const { name = "", item = "" } = subject.claim ?? {};
  if (name === "" || item === "" || label !== cleanRef(subject.raw)) return false;
  // A label states its number whatever the row's identity says, even one cleaning mangled.
  const own = text(row, "ref");
  return (
    candidateNumber(row) === item || claimOf(own)?.item === item || flatUrl(own)?.item === item
  );
}

const equal = (a: Key | undefined, b: Key | undefined): boolean =>
  a !== undefined && b !== undefined && a.kind === b.kind && a.repo === b.repo && a.item === b.item;

/** Whether a row is one the new receipt must agree with, and its shadow delta. */
export function scopeMatch(
  row: Row,
  subject: Subject,
  aliases: Aliases,
): { eligible: boolean; diff: Diff | undefined; repeated: boolean } {
  const named = sameProject(row, subject.repo, aliases);
  const prior = decodeRow(row);
  const answer = compareRefs(prior, subject.key, aliases);
  const diff = shadowDiff(row, subject, named && row.get("ref") === subject.ref, answer);
  // The projection reads two fetch proofs of one item as the same, though neither states a kind.
  const same = equal(prior, subject.key);
  const proven =
    same &&
    prior !== undefined &&
    forgeKind(prior) &&
    spells(text(row, "ref"), subject.raw, prior.repo, prior.item);
  const eligible = answer === "same" || proven || (named && exactLabel(row, subject));
  return { eligible, diff, repeated: same && prior?.kind === "claim" };
}

export function advisoryLine(subject: Subject, diff: Diff): string {
  const { raw, claim } = subject;
  const label = raw.includes("://") ? `${claim?.name ?? ""}#${claim?.item ?? ""}` : raw;
  return `advisory: ${shown(label, 160)} (scope) current=${diff.current} shadow=${diff.shadow}\n`;
}

/** Whether any stored label of a row states the number `item`. */
function mentions(row: Row, item: string): boolean {
  const number = pythonRegex(String.raw`(?<![0-9])` + item + String.raw`(?![0-9])`);
  return statedLabels(row).some((value) => number.test(value));
}
