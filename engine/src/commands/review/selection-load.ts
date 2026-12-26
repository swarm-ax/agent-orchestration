// `_load_selection` (orch_review_rounds; A2a, Part of #617): the worker run and the reviewer a
// review round's `--selection` receipt binds, read before the round records anything, with
// `orch_review_models.bound_reviewer`. Read only. What Python prints instead of a binding defers
// before any effect: the fresh select a non-reviewer receipt asks for (`fresh_reviewer`), the
// dispatch-check and retry an unbound or mismatched receipt asks for (`retry_dispatch`,
// `retry_args`), a range only git matches, the identity router's admission and lookup observer, and
// any text Python would print from an error (a path, a YAML or catalog read).
import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import {
  checkView,
  loadCatalog,
  resolver,
  type CatalogModel,
  type Resolve,
} from "../../reviewer-selection/entry.ts";
import { PyValueError } from "../landing/forge/errors.ts";
import { pyTruthy } from "../landing/forge/py-value.ts";
import { Defer } from "./report-text.ts";
import { catalogFile, parsePme } from "./review-identity.ts";
import { lookup, type Lookup } from "./selection-receipt.ts";
import { PythonRaises, pyEquals } from "./values.ts";

type Args = Readonly<Record<string, unknown>>;
type PyObject = Lookup["receipt"];

/** What `_load_selection` reads around the command's arguments. */
export interface SelectionPorts {
  /** `_opt_str(a, "assets") or def_assets()`: the local catalog sits next to it. */
  readonly ap: string;
  /** `_opt_str(a, "ledger") or def_ledger(ap)`. */
  readonly ledger: string;
  /** `core._assets_at(ap)`: the assets mapping. */
  readonly assets: () => YamlMap;
  /** `get_now(a.now)` in epoch microseconds. */
  readonly now: () => number;
  /** Whether the identity router admits rows, so `shadow_match` and the lookup observer act. */
  readonly identity: () => boolean;
  readonly matchesRepo: (boundRepo: string, receiptRepo: string, assets: YamlMap) => boolean;
}

/** The worker run and reviewer the receipt binds, or a refusal to print with rc 1. */
export type Loaded =
  | { readonly runId: string; readonly reviewer: string }
  | { readonly action: string };

const named = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** `row[key]`, which raises KeyError when the row lacks it. */
function field(row: PyObject, key: string) {
  const value = row.get(key);
  if (value === undefined) throw new PythonRaises(`the binding has no ${key}`, "KeyError");
  return value;
}

/** `core._assets_at(ap)` where the engine reads the same view; Python's error text defers. */
function assetsAt(ports: SelectionPorts): YamlMap {
  let assets: YamlMap;
  try {
    assets = ports.assets();
  } catch (error) {
    if (error instanceof Defer) throw error;
    throw new Defer("Python prints the assets error");
  }
  if (assets.has("harnesses")) throw new Defer("harness overlays need Python");
  checkView(assets);
  return assets;
}

/** `_selection_review_range` when no git is needed; a range git must match defers. */
function sameRange(a: Args, bound: PyObject): void {
  const [base, head] = [bound.get("base") ?? null, bound.get("head") ?? null];
  if (!pyTruthy(base) && !pyTruthy(head)) return;
  if (pyEquals(base, a.base ?? null) && pyEquals(head, a.head ?? null)) return;
  throw new Defer("git or retry_dispatch decides another range");
}

/**
 * `_provider_config(assets, provider)`: the first mapping pool whose ID matches, else none. Python
 * iterates `providers or []`: a falsy value is empty, a str or dict iterates to text that names no
 * pool, and any other value is not iterable.
 */
function providerConfig(assets: YamlMap, provider: string): YamlMap | undefined {
  const pools: YamlValue | undefined = assets.get("providers");
  if (Array.isArray(pools)) {
    // `checkView` has casefolded every pool ID and `parsePme` reads only ASCII, so both are ASCII.
    const matches = (pool: YamlValue) => {
      const id = pool instanceof Map ? pool.get("id") : undefined;
      return typeof id === "string" && id.toLowerCase() === provider.toLowerCase();
    };
    return pools.find(matches) as YamlMap | undefined;
  }
  if (pools === true || (typeof pools === "number" && pools !== 0))
    throw new Defer("providers is not iterable");
  return undefined;
}

/** `_resolve_offer_model(resolve, mid, pool)`: a suffix-only match needs a configured pool. */
function offerModel(resolve: Resolve, mid: string, pool: YamlMap | undefined) {
  const [model] = resolve(mid, true, true);
  const suffixOnly = model !== undefined && resolve(mid, false, true)[0] === undefined;
  return suffixOnly && pool === undefined ? undefined : model;
}

/** `bound_reviewer(core, a, assets_path, bound)`: the bound rung with its catalog model's ID. */
function boundReviewer(a: Args, ports: SelectionPorts, assets: YamlMap, bound: PyObject): string {
  const effective = bound.get("effective");
  const reviewer = pyTruthy(effective) ? effective : field(bound, "rung");
  if (typeof reviewer !== "string") throw new Defer("a reviewer that is not text");
  const parsed = parsePme(reviewer);
  if (parsed === undefined) return reviewer;
  const [provider, mid, effort] = parsed;
  // `loadCatalog` defers wherever Python prints a catalog error.
  const resolve = resolver(loadCatalog(catalogFile(a.catalog), ports.ap));
  const model: CatalogModel | undefined = offerModel(
    resolve,
    mid,
    providerConfig(assets, provider),
  );
  if (model === undefined) return reviewer;
  const id = model.get("id");
  if (typeof id !== "string") throw new Defer("a model ID that is not text");
  return `${provider}:${id}@${effort}`;
}

/** The checks after lookup: a reviewer's receipt bound to this round's repository, ref and range. */
function binding(
  a: Args,
  receipt: PyObject,
  bound: PyObject | undefined,
  matchesRepo: (boundRepo: string, receiptRepo: string) => boolean,
): PyObject {
  if (receipt.get("role") !== "reviewer" || (bound && field(bound, "role") !== "reviewer"))
    throw new Defer("fresh_reviewer prints a fresh select");
  if (bound === undefined || named(a.run_id) !== undefined || named(a.reviewer) !== undefined)
    throw new Defer("retry_dispatch prints a dispatch-check and a retry");
  const ref = field(bound, "ref");
  const repo = field(bound, "repo");
  const receiptRepo = receipt.get("repo");
  if (
    typeof repo !== "string" ||
    repo === "" ||
    typeof receiptRepo !== "string" ||
    receiptRepo === "" ||
    !matchesRepo(repo, receiptRepo)
  )
    throw new PyValueError(
      "--selection repository must match the checkout and any --repo-name; " +
        "use the matching checkout and repository name, or select a reviewer for this checkout",
    );
  if (!pyEquals(ref, cleanRef(typeof a.ref === "string" ? a.ref : null)))
    throw new Defer("retry_dispatch prints a dispatch-check and a retry");
  sameRange(a, bound);
  return bound;
}

/**
 * `_load_selection(core, a)`: undefined without `--selection`, else the bound worker run and
 * reviewer, or a refusal with fixed text.
 */
export function loadSelection(a: Args, ports: SelectionPorts): Loaded | undefined {
  const selection = named(a.selection);
  if (selection === undefined) return undefined;
  if (ports.identity()) throw new Defer("the identity router observes the receipt lookup");
  try {
    const assets = assetsAt(ports);
    const { receipt, bound } = lookup(selection, assets, ports.ledger, ports.now());
    const row = binding(a, receipt, bound, (repo, receiptRepo) =>
      ports.matchesRepo(repo, receiptRepo, assets),
    );
    const runId = row.get("worker_run");
    if (typeof runId !== "string") throw new Defer("a worker run that is not text");
    return { runId, reviewer: boundReviewer(a, ports, assets, row) };
  } catch (error) {
    if (error instanceof PyValueError) return { action: error.message };
    throw error;
  }
}
