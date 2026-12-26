// `_row_refs`, `_ledger_key` and the parts of `_decode` (orch_gate_identity_refs.py) they read.
import { pythonRegex } from "../../parity/regex.ts";
import { forgeMatches } from "../../plan-catalog/pauses.ts";
import { aliasRepo, repoKey, type Aliases } from "../landing/identity.ts";
import { forgeRef, repository } from "../ledger/forge-ref.ts";
import { decisionKeys } from "../plans/plan-fields.ts";
import { deferNow } from "../selection/types.ts";

type Row = Readonly<Record<string, unknown>>;
type Fact = { kind: string; repo: string; item: string };

const NUMBER = pythonRegex(String.raw`^(?:PR-?|#)([1-9][0-9]*)\Z`, "i");
const SHORT = pythonRegex(String.raw`^(?:pr[-_ #]+|#)?([0-9]+)\Z`, "i");
const ITEM = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9_.:-]*\Z`);
const DIGITS = pythonRegex(String.raw`^[0-9]+\Z`);
const LOCAL = new Set(["version", "kind", "namespace", "local_id", "external"]);
const FORGE_KEYS = "authority item_id kind proof repo_path version";
const ROUTES = ["pull", "pulls", "pull-requests", "merge_requests"];

const isMap = (value: unknown): value is Row =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const filled = (value: unknown): value is string => typeof value === "string" && value !== "";
const itemKey = (repo: string, number: string): string =>
  `${repo.toLowerCase()}#${BigInt(number).toString()}`;

function forgeKeys(text: string, repo: string | undefined, batch: number | undefined): string[] {
  return [...decisionKeys(text, repo, batch)].filter((key) => !key.startsWith("text:"));
}

/** `_row_refs`: the Ref cell's items and the ones the State cell names with their repository. */
export function rowRefs(
  cell: string,
  state: string,
  repo: string | undefined,
  batch: number | undefined,
): Set<string> {
  const refs = new Set(forgeKeys(cell, repo, batch));
  for (const { m } of forgeMatches(state).hits)
    if (m[1] !== undefined || m[2] !== undefined)
      for (const key of forgeKeys(m[0], repo, batch)) refs.add(key);
  return refs;
}

function localFact(fact: Row): Fact | null {
  const { external, namespace, local_id: id } = fact;
  const marked = external === "unverified";
  if (!Object.keys(fact).every((key) => LOCAL.has(key))) return null;
  if (!(marked || external === undefined || external === null)) return null;
  if (!filled(namespace) || !filled(id)) return null;
  return { kind: marked ? "claim" : "local", repo: namespace, item: id };
}

/** The proof a stored forge fact carries, as the kind it proves. */
function proven(fact: Row, repo: string, kind: string, item: string): string | null {
  const proof = isMap(fact.proof) ? fact.proof : {};
  const shape = Object.keys(proof).sort().join(" ");
  const numbered = DIGITS.test(item) && !item.startsWith("0");
  if (shape === "adapter target") {
    const github = proof.adapter === "github" && proof.target === `${repo}#${item}`;
    return github && kind === "pr" && repo.split("/").length === 3 && numbered ? "github" : null;
  }
  if (proof.fetch !== repo) return null;
  if (shape === "fetch") return kind === "pr" && !repo.startsWith("github.com/") ? "unknown" : kind;
  const routes = kind === "issue" ? ["issues"] : ROUTES;
  const route = typeof proof.route === "string" && routes.includes(proof.route);
  return shape === "fetch route" && kind !== "unknown" && route && numbered ? kind : null;
}

function storedFact(value: unknown): Fact | null {
  if (!isMap(value) || value.version !== 1) return null;
  const { kind, authority, repo_path: path, item_id: item } = value;
  if (kind === "local") return localFact(value);
  if (kind !== "pr" && kind !== "issue" && kind !== "unknown") return null;
  if (Object.keys(value).sort().join(" ") !== FORGE_KEYS) return null;
  if (!filled(authority) || !filled(path) || !filled(item)) return null;
  const repo = `${authority}/${path}`;
  if (authority.includes("/") || repository(repo) !== repo || !ITEM.test(item)) return null;
  const found = proven(value, repo, kind, item);
  return found === null ? null : { kind: found, repo, item };
}

/** `_decode` of a row without `ref_identity`, when its ref alone states a pull request or issue. */
function claimedFact(ref: string): Fact | null {
  if (ref.includes("://")) {
    const url = forgeRef(ref);
    if (url?.route === undefined) return deferNow("a ledger URL ref needs Python");
    return { kind: url.route === "issues" ? "issue" : "pr", repo: url.name, item: url.item };
  }
  const at = ref.lastIndexOf("#");
  const item = ref.slice(at + 1);
  if (SHORT.test(ref) || at <= 0 || !ITEM.test(item)) return null;
  const cloned = ref.slice(0, at);
  const name = cloned.endsWith(".git") ? cloned.slice(0, -4) : cloned;
  const slash = name.indexOf("/");
  const host = name.slice(0, slash);
  const path = name.slice(slash + 1);
  const hosted = host.includes(".") || host.includes(":") || host === "localhost";
  if (slash < 0 || !path.includes("/") || !hosted) return null;
  const repo = repository(`${host.toLowerCase()}/${path}`);
  return repo?.startsWith("github.com/") === true ? { kind: "pr", repo, item } : null;
}

function rowFact(row: Row): Fact | null {
  if (Object.hasOwn(row, "ref_identity")) return storedFact(row.ref_identity);
  return filled(row.ref) ? claimedFact(row.ref) : null;
}

/** `_ledger_key`: the item a ledger row is about, among `repos` when it names no repository. */
export function ledgerKey(
  row: Row,
  aliases: Aliases,
  repos: ReadonlySet<string>,
): string | undefined {
  const fact = rowFact(row);
  if (fact !== null && ["pr", "issue", "github"].includes(fact.kind)) {
    const repo = fact.repo.startsWith("github.com/") ? fact.repo.slice(11) : fact.repo;
    return DIGITS.test(fact.item) ? itemKey(repo, fact.item) : undefined;
  }
  const local = fact?.kind === "local" ? fact : undefined;
  if (Object.hasOwn(row, "ref_identity") && local === undefined) return undefined;
  const ref = local === undefined ? row.ref : local.item;
  if (typeof ref !== "string") return undefined;
  const number = NUMBER.exec(ref)?.[1];
  if (number === undefined) {
    const found = forgeKeys(ref, undefined, 100);
    return found.length === 1 ? found[0] : undefined;
  }
  const name = local === undefined ? row.repo : local.repo;
  const raw = typeof name === "string" ? aliasRepo(repoKey(name), aliases) : null;
  if (raw === null || raw === "") return undefined;
  const found = [...repos].filter((repo) => aliasRepo(repoKey(repo), aliases) === raw);
  return found.length === 1 ? itemKey(found[0] ?? "", number) : undefined;
}
