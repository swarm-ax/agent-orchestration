// The reviewer identity a review round records: `_review_identity` (orch_review_identity_reporting)
// with `review_head`, `_parse_pme`, `_review_model` and `_configured_pools`. It reads the bundled or
// given catalog under its local overlay (`load_catalog_with_local`; Python's `_range_diff_catalog`
// for `--rebase-from` reads the same and only words a read error otherwise, and an unreadable
// catalog defers here) and the providers of the round's assets. A same-model review defers: Python
// refuses it from the harness's own thread, which the port does not read. Text outside ASCII defers;
// a rule Python raises ValueError on raises PyValueError, the round's action.
import { fileURLToPath } from "node:url";

import { isAscii, isPrintable, pyStrip, shellQuote } from "../../commands-dispatch/pycompat.ts";
import { pyRepr } from "../../core/policy-text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { family, loadCatalog, resolveImplementer } from "../../reviewer-selection/entry.ts";
import type { Catalog, CatalogModel } from "../../reviewer-selection/entry.ts";
import { orchCommand } from "../landing/command.ts";
import { PyValueError } from "../landing/forge/errors.ts";
import { Defer } from "./report-text.ts";
import {
  declaredNames,
  freshContextEligible,
  modelId,
  resolveReviewModel,
  sameModel,
  sameSpelling,
  splitPrefix,
  suggestReviewModel,
  yamlTruthy,
} from "./review-models.ts";
import { PythonRaises } from "./values.ts";

type Fields = Readonly<Record<string, unknown>>;
type Pme = readonly [provider: string, model: string, effort: string];

const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max", "ultra"];
const COMMIT_SHA = pythonRegex(String.raw`^[0-9a-f]{40}(?:[0-9a-f]{24})?\Z`);
/** `POOL_ID` (orch_assets): a provider pool id. */
export const POOL_ID = pythonRegex(String.raw`^[A-Za-z0-9._/-]+\Z`);
const REPORT = pythonRegex(String.raw`^[a-z][a-z0-9+.-]*://\S+\Z`);
const CATALOG = new URL("../../../../skills/agent-orchestration/catalog.yaml", import.meta.url);
const DIFFERENT = "run select --role reviewer with a different model and rerun review-round";

/** `_opt_str(a, "catalog") or DEF_CATALOG`: the catalog file the models are read from. */
export const catalogFile = (value: unknown): string =>
  typeof value === "string" && value !== "" ? value : fileURLToPath(CATALOG);

/** What the identity reads around the command's arguments. */
export interface IdentityPorts {
  readonly repoDir: string;
  /** `_opt_str(a, "assets") or def_assets()`: the local catalog sits next to it. */
  readonly ap: string;
  /** `core._assets_at(ap)`, read again for its providers. */
  readonly assets: () => ReadonlyMap<string, unknown>;
  /** `_review_fix_command(a, repo_dir, repo, ref, base, head)`. */
  readonly fixCommand: (base: unknown, head: unknown) => string;
}

const given = (value: unknown): boolean => value !== undefined && value !== null;

/** `repr(value) if value is not None else "missing"` for a flag argparse gives as text. */
function shown(value: unknown): string {
  if (!given(value)) return "missing";
  if (typeof value !== "string" || !isAscii(value)) throw new Defer("repr of a flag outside ASCII");
  return pyRepr(value);
}

/** `review_head(a.head)`: the full reviewed commit, lowercased. */
function reviewHead(value: unknown): string {
  if (given(value) && typeof value !== "string") throw new Defer("--head is not text");
  const head = typeof value === "string" ? value.toLowerCase() : "";
  if (COMMIT_SHA.test(head)) return head;
  const rule = "pass --head with the full reviewed commit SHA and rerun review-round";
  throw new PyValueError(`--head ${shown(value)}: ${rule}`);
}

/** `_parse_pme(value, allow_slash=True)`: `provider:model@effort`, or with a slash. */
export function parsePme(value: unknown): Pme | undefined {
  if (typeof value !== "string") return undefined;
  if (!isAscii(value)) throw new Defer("_parse_pme reads str.isprintable and str.strip");
  const text = pyStrip(value);
  if (text === "" || !isPrintable(value) || value.includes(";")) return undefined;
  const at = text.lastIndexOf("@");
  const pair = pyStrip(text.slice(0, Math.max(at, 0)));
  const cut = pair.includes(":") ? pair.indexOf(":") : pair.indexOf("/");
  if (at < 0 || cut < 0) return undefined;
  const [provider, model] = [pyStrip(pair.slice(0, cut)), pyStrip(pair.slice(cut + 1))];
  const effort = pyStrip(text.slice(at + 1)).toLowerCase();
  if (provider === "" || model === "" || provider.includes(" ")) return undefined;
  return EFFORTS.includes(effort) ? [provider, model, effort] : undefined;
}

/** `_strip_effort(value)`: the text before a trailing `@effort`. */
function stripEffort(value: string): string {
  if (!isAscii(value)) throw new Defer("_strip_effort reads str.strip");
  const text = pyStrip(value);
  const at = text.lastIndexOf("@");
  if (at >= 0 && EFFORTS.includes(pyStrip(text.slice(at + 1)).toLowerCase()))
    return pyStrip(text.slice(0, at));
  return text;
}

/** `_configured_pools(assets_path)`: the assets' provider ids, lowercased; none if unreadable. */
function configuredPools(read: IdentityPorts["assets"]): ReadonlySet<string> {
  let providers: unknown;
  try {
    providers = read().get("providers");
  } catch (error) {
    if (error instanceof Defer) throw error;
    return new Set();
  }
  const pools = new Set<string>();
  // Python iterates the value: text and mappings hold no provider mappings.
  if (!yamlTruthy(providers) || typeof providers === "string" || providers instanceof Map)
    return pools;
  if (!Array.isArray(providers)) throw new PythonRaises("the providers are not iterable");
  for (const provider of providers as unknown[]) {
    const id: unknown = provider instanceof Map ? provider.get("id") : undefined;
    if (typeof id !== "string") continue;
    if (!isAscii(id)) throw new Defer("a provider id outside ASCII needs str.strip");
    if (pyStrip(id) !== "") pools.add(pyStrip(id).toLowerCase());
  }
  return pools;
}

/** `_review_model`'s retry for a bare value: a pool's `provider:model@effort`, else a known
 *  pool's `pool:model`. The name it tried last and the model that name resolves to. */
function pooledModel(
  catalog: Catalog,
  value: string,
  name: string,
  pools: ReadonlySet<string>,
): readonly [string, CatalogModel | undefined] {
  const parsed = parsePme(value);
  if (parsed !== undefined && POOL_ID.test(parsed[0]))
    return [parsed[1], resolveReviewModel(catalog, parsed[1])];
  const parts = splitPrefix(name);
  if (parts === undefined || !pools.has(pyStrip(parts[0]).toLowerCase())) return [name, undefined];
  const inner = pyStrip(parts[1]);
  return [inner, resolveReviewModel(catalog, inner)];
}

/** Why `_review_model` cannot resolve `value`: the model its name suggests, else the ID it needs. */
function unresolved(catalog: Catalog, flag: string, value: unknown, name: string, selection?: Pme) {
  const rejected = shown(value);
  const suggestion = suggestReviewModel(catalog, name);
  if (suggestion === undefined || suggestion === "")
    return new PyValueError(
      `--${flag} ${rejected}: model required; copy the catalog model ID from the dispatch ` +
        `receipt into --${flag} and rerun review-round`,
    );
  const replacement = selection ? `${selection[0]}:${suggestion}@${selection[2]}` : suggestion;
  return new PyValueError(
    `--${flag} ${rejected}: unresolved model; replace with --${flag} ` +
      `${shellQuote(replacement)} and rerun review-round`,
  );
}

/** `_review_model(catalog, flag, value, selection, pools=)`: the model `value` names. */
function reviewModel(
  catalog: Catalog,
  flag: string,
  value: unknown,
  selection?: Pme,
  pools: ReadonlySet<string> = new Set(),
): CatalogModel {
  if (given(value) && typeof value !== "string") throw new Defer(`--${flag} is not text`);
  const name = selection?.[1] ?? (typeof value === "string" ? stripEffort(value) : "");
  const model = name === "" ? undefined : resolveReviewModel(catalog, name);
  if (model !== undefined) return model;
  if (selection !== undefined || typeof value !== "string")
    throw unresolved(catalog, flag, value, name, selection);
  const [tried, pooled] = pooledModel(catalog, value, name, pools);
  if (pooled !== undefined) return pooled;
  throw unresolved(catalog, flag, value, tried);
}

/** The reviewer's model; a loose spelling of the implementer's model asks for another model. */
function reviewerModel(catalog: Catalog, a: Fields, selection: Pme, implemented: CatalogModel) {
  const reviewed = resolveReviewModel(catalog, selection[1]);
  if (reviewed !== undefined) return reviewed;
  const loose = resolveImplementer(catalog, selection[1]);
  const same =
    loose !== undefined && (sameModel(implemented, loose) || sameSpelling(implemented, loose));
  if (same) throw new PyValueError(DIFFERENT);
  return reviewModel(catalog, "reviewer", a.reviewer, selection);
}

/** `core.review_family(model)`, which the identity needs nonempty. */
function familyOf(model: CatalogModel): string {
  const named = family(model);
  if (named !== undefined) return named;
  const rule = "in the catalog and rerun review-round";
  throw new PyValueError(`set a non-empty family for ${modelId(model)} ${rule}`);
}

/** The action for a reviewer that spells the implementer's model in another family. */
function aliasAction(a: Fields, repo: string, ref: string, ports: IdentityPorts, id: string) {
  const args = ["--role", "reviewer", "--implementer", id, "--risk", "high"];
  args.push("--complexity", "standard", "--repo-dir", ports.repoDir, "--repo", repo, "--ref", ref);
  const select = orchCommand(a, "select", args, ["catalog", "assets", "ledger"]);
  const record = ports.fixCommand(a.base ?? null, a.head ?? null);
  return (
    `--reviewer ${shown(a.reviewer)} aliases the implementer model; run ${select} ` +
    `--available "$REVIEW_OFFERS" with current offers, then record the new review with ${record}`
  );
}

/** `_review_report(value)`: a link with a scheme. */
export const reviewReport = (value: unknown): value is string =>
  typeof value === "string" && REPORT.test(value);

/** `--report` when given: a link without credentials or a query. */
function reportLink(value: unknown): string | undefined {
  if (!given(value) || value === "") return undefined;
  if (typeof value === "string" && !isAscii(value)) throw new Defer("the report link reads \\S");
  if (!reviewReport(value))
    throw new PyValueError("pass the reviewer's report link with --report URL");
  const [path = ""] = value.slice(value.indexOf("://") + 3).split("#", 1);
  const ends = [path.indexOf("/"), path.indexOf("?")].filter((at) => at >= 0);
  const authority = path.slice(0, ends.length > 0 ? Math.min(...ends) : path.length);
  if (authority.includes("@") || path.includes("?"))
    throw new PyValueError("remove credentials or query string from --report URL");
  return value;
}

/** `_review_identity(a, ap, repo_dir, repo, ref)`: the identity fields of the reviewer's row. */
export function reviewIdentity(a: Fields, repo: string, ref: string, ports: IdentityPorts): Fields {
  if (![a.reviewer, a.implementer, a.report, given(a.base) ? null : a.head].some(given)) return {};
  const head = reviewHead(a.head);
  const selection = parsePme(a.reviewer);
  if (selection === undefined) {
    const rule = "pass --reviewer P:M@E from the dispatch receipt and rerun review-round";
    throw new PyValueError(`--reviewer ${shown(a.reviewer)}: ${rule}`);
  }
  const catalog = loadCatalog(catalogFile(a.catalog), ports.ap);
  const pools = configuredPools(ports.assets);
  const implemented = reviewModel(catalog, "implementer", a.implementer, undefined, pools);
  const reviewed = reviewerModel(catalog, a, selection, implemented);
  const [author, other] = [familyOf(implemented), familyOf(reviewed)];
  const [model, implementer] = [modelId(reviewed), modelId(implemented)];
  if (other !== author && sameSpelling(implemented, reviewed))
    throw new PyValueError(aliasAction(a, repo, ref, ports, implementer));
  const declared = declaredNames(reviewed);
  if (!freshContextEligible(implemented, reviewed)) throw new PyValueError(DIFFERENT);
  if (sameModel(implemented, reviewed)) {
    if (!declared.has(selection[1])) throw new PyValueError(DIFFERENT);
    throw new Defer("Python refuses a same-model review from the harness's own thread");
  }
  const report = reportLink(a.report);
  const [provider, , effort] = selection;
  const relation = author === other ? "same-family" : "cross-family";
  const fields = { head, provider, model, effort, implementer, family: other };
  return {
    ...fields,
    author_family: author,
    relation,
    ...(report === undefined ? {} : { report }),
  };
}
