// The reviewer identity a review round records: `_review_identity` (orch_review_identity_reporting)
// with `review_head`, `_parse_pme`, `_review_model` and `_configured_pools`. It reads the bundled or
// given catalog under its local overlay (`load_catalog_with_local`; Python's `_range_diff_catalog`
// for `--rebase-from` reads the same and only words a read error otherwise, and an unreadable
// catalog defers here) and the providers of the round's assets. A same-model review from the
// harness's own thread is refused natively to match Python. Model lookup keeps its own text checks;
// a rule Python raises ValueError on raises PyValueError, the round's action.
import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { pyRepr } from "../../core/policy-text.ts";
import { strip as pyStrip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import {
  Defer,
  type Catalog,
  type CatalogModel,
  family,
  loadTextCatalog,
  resolveImplementer,
} from "../../reviewer-selection/entry.ts";
import { skillFile } from "../../skill-dir.ts";
import { orchCommand } from "../landing/command.ts";
import { PyValueError } from "../landing/forge/errors.ts";
import { EFFORTS, parsePme, runKey, type Pme } from "./ledger-fields.ts";
import {
  declaredNames,
  freshContextEligible,
  modelId,
  resolveReviewModel,
  sameModel,
  sameSpelling,
  splitPrefix,
  suggestReviewModel,
  configuredPools,
} from "./review-models.ts";

export { parsePme };

type Fields = Readonly<Record<string, unknown>>;
type Env = Readonly<Record<string, string | undefined>>;

const IDENTITY_ENV = Symbol("reviewIdentityEnv");
const COMMIT_SHA = pythonRegex(String.raw`^[0-9a-f]{40}(?:[0-9a-f]{24})?\Z`);
/** `POOL_ID` (orch_assets): a provider pool id. */
export const POOL_ID = pythonRegex(String.raw`^[A-Za-z0-9._/-]+\Z`);
const REPORT = pythonRegex(String.raw`^[a-z][a-z0-9+.-]*://\S+\Z`);
const DIFFERENT = "run select --role reviewer with a different model and rerun review-round";
const FRESH = "run select --role reviewer with a fresh context and rerun review-round";

/** Attaches the caller environment to a parsed namespace for `reviewIdentity`. */
export function attachIdentityEnv(a: object, env: Env): void {
  if (Object.isExtensible(a))
    Object.defineProperty(a, IDENTITY_ENV, {
      writable: true,
      enumerable: true,
      configurable: true,
      value: env,
    });
}

function identityEnv(a: Fields): Env | undefined {
  const attached = (a as Record<PropertyKey, unknown>)[IDENTITY_ENV];
  return typeof attached === "object" && attached !== null ? (attached as Env) : undefined;
}

/** `detect_harness` + `_harness_thread_id(200)` projected through `_runs.key`. */
function callerThreadRun(a: Fields, env: Env): string | undefined {
  const explicit = typeof a.current_harness === "string" ? pyStrip(a.current_harness) : "";
  const envHarness = pyStrip(env.AGENT_ORCHESTRATION_HARNESS ?? "");
  const t3 = pyStrip(env.T3CODE_THREAD_ID ?? "");
  const codex = pyStrip(env.CODEX_THREAD_ID ?? "");
  const harness =
    explicit !== ""
      ? explicit
      : envHarness !== ""
        ? envHarness
        : t3 !== ""
          ? "t3"
          : codex !== ""
            ? "codex"
            : "";
  const value = harness === "t3" ? t3 : harness === "codex" ? codex : "";
  return runKey(value);
}

/** `_opt_str(a, "catalog") or DEF_CATALOG`: the catalog file the models are read from. */
export const catalogFile = (
  value: unknown,
  env?: Readonly<Record<string, string | undefined>>,
): string => (typeof value === "string" && value !== "" ? value : skillFile("catalog.yaml", env));

/** What the identity reads around the command's arguments. */
export interface IdentityPorts {
  readonly repoDir: string;
  /** `_opt_str(a, "assets") or def_assets()`: the local catalog sits next to it. */
  readonly ap: string;
  /** The call's one catalog, which the history and range evidence reuse. */
  readonly catalog?: (() => Catalog) | undefined;
  /** `core._assets_at(ap)`, read again for its providers. */
  readonly assets: Parameters<typeof configuredPools>[0];
  /** `_review_fix_command(a, repo_dir, repo, ref, base, head)`. */
  readonly fixCommand: (base: unknown, head: unknown) => string;
  /** Caller environment for `_harness_thread_id` on same-model reviews. */
  readonly env?: Env;
}

const given = (value: unknown): boolean => value !== undefined && value !== null;

/** `repr(value) if value is not None else "missing"` for a flag argparse gives as text. */
function shown(value: unknown): string {
  return typeof value === "string" ? pyRepr(value) : "missing";
}

/** `review_head(a.head)`: the full reviewed commit, lowercased. */
function reviewHead(value: unknown): string {
  const head = typeof value === "string" ? value.toLowerCase() : "";
  if (COMMIT_SHA.test(head)) return head;
  const rule = "pass --head with the full reviewed commit SHA and rerun review-round";
  throw new PyValueError(`--head ${shown(value)}: ${rule}`);
}

/** `_strip_effort(value)`: the text before a trailing `@effort`. */
function stripEffort(value: string): string {
  const text = pyStrip(value);
  const at = text.lastIndexOf("@");
  if (at >= 0 && EFFORTS.includes(pyStrip(text.slice(at + 1)).toLowerCase()))
    return pyStrip(text.slice(0, at));
  return text;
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
  const catalog = ports.catalog?.() ?? loadTextCatalog(catalogFile(a.catalog), ports.ap);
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
    const env = ports.env ?? identityEnv(a);
    if (env === undefined)
      throw new Defer("same-model review requires caller environment for own-thread check");
    const caller = callerThreadRun(a, env);
    if (caller !== undefined && runKey(a.run_id) === caller) throw new PyValueError(FRESH);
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
