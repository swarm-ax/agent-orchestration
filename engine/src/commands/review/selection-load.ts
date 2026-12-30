// `_load_selection` (orch_review_rounds; A2a, Part of #617): the worker run and the reviewer a
// review round's `--selection` receipt binds, read before the round records anything, with
// `orch_review_models.bound_reviewer`, and the fresh select a non-reviewer receipt asks for
// (`fresh_reviewer`). Read only. What else Python prints instead of a binding defers before any
// effect: the dispatch-check and retry an unbound or mismatched receipt asks for (`retry_dispatch`,
// `retry_args`), a range only git matches, the identity router's admission and lookup observer, and
// any text Python would print from an error (a path, a YAML or catalog read).
import type { YamlMap } from "../../core/yaml.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import {
  checkedView,
  type View,
  loadCatalog,
  resolver,
  offerModel,
  pools,
  providerConfig,
} from "../../reviewer-selection/entry.ts";
import { PyValueError } from "../landing/forge/errors.ts";
import { pyTruthy } from "../landing/forge/py-value.ts";
import { freshReviewer } from "./fresh-reviewer.ts";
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
  readonly matchesRepo: (
    boundRepo: string | undefined,
    receiptRepo: string | undefined,
    assets: YamlMap,
  ) => boolean;
}

/** The worker run and reviewer the receipt binds, or the action Python prints with rc 1. */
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
function assetsAt(ports: SelectionPorts): View {
  let assets: YamlMap;
  try {
    assets = ports.assets();
  } catch (error) {
    if (error instanceof Defer) throw error;
    throw new Defer("Python prints the assets error");
  }
  if (assets.has("harnesses")) throw new Defer("harness overlays need Python");
  return checkedView(assets);
}

/** `_selection_review_range` when no git is needed; a range git must match defers. */
function sameRange(a: Args, bound: PyObject): void {
  const [base, head] = [bound.get("base") ?? null, bound.get("head") ?? null];
  if (!pyTruthy(base) && !pyTruthy(head)) return;
  if (pyEquals(base, a.base ?? null) && pyEquals(head, a.head ?? null)) return;
  throw new Defer("git or retry_dispatch decides another range");
}

/** `bound_reviewer(core, a, assets_path, bound)`: the bound rung with its catalog model's ID. */
function boundReviewer(a: Args, ports: SelectionPorts, view: View, bound: PyObject): string {
  const effective = bound.get("effective");
  const reviewer = pyTruthy(effective) ? effective : field(bound, "rung");
  if (typeof reviewer !== "string") throw new Defer("a reviewer that is not text");
  const parsed = parsePme(reviewer);
  if (parsed === undefined) return reviewer;
  const [provider, mid, effort] = parsed;
  // `loadCatalog` defers wherever Python prints a catalog error.
  const resolve = resolver(loadCatalog(catalogFile(a.catalog), ports.ap));
  const model = offerModel(
    resolve,
    mid,
    providerConfig(pools(view.assets), view.poolId(provider)) ?? new Map(),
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
  assets: YamlMap,
  ports: SelectionPorts,
): PyObject {
  if (receipt.get("role") !== "reviewer" || (bound && field(bound, "role") !== "reviewer"))
    throw new PyValueError(freshReviewer(a, { receipt, bound }));
  if (bound === undefined || named(a.run_id) !== undefined || named(a.reviewer) !== undefined)
    throw new Defer("retry_dispatch prints a dispatch-check and a retry");
  const ref = field(bound, "ref");
  const repo = named(field(bound, "repo"));
  const receiptRepo = named(receipt.get("repo"));
  if (
    !ports.matchesRepo(repo, receiptRepo, assets) ||
    repo === undefined ||
    receiptRepo === undefined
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
 * reviewer, or the action of a receipt Python refuses with fixed text.
 */
export function loadSelection(a: Args, ports: SelectionPorts): Loaded | undefined {
  const selection = named(a.selection);
  if (selection === undefined) return undefined;
  if (ports.identity()) throw new Defer("the identity router observes the receipt lookup");
  try {
    const view = assetsAt(ports);
    const { assets } = view;
    const { receipt, bound } = lookup(selection, assets, ports.ledger, ports.now());
    const row = binding(a, receipt, bound, assets, ports);
    const runId = row.get("worker_run");
    if (typeof runId !== "string") throw new Defer("a worker run that is not text");
    return { runId, reviewer: boundReviewer(a, ports, view, row) };
  } catch (error) {
    if (error instanceof PyValueError) return { action: error.message };
    throw error;
  }
}
