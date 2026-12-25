// record_patch (orch_review_cap.py): the patch identity and round charge of a clean-tree range. Git
// and the version observation (orch_gate_version_io.VersionObservation) are injected hooks.
import { truthy } from "./projection.ts";
import type { Row } from "./projection.ts";
import { asPython } from "./python-rule.ts";
import { shown } from "./resolutions.ts";
import type { Retry } from "./resolutions.ts";
import { need, pyEquals } from "./values.ts";

/** `orch_gate_version.Unavailable`: the objects a version read is missing and how to fetch them. */
export interface Unavailable {
  readonly missing: string;
  readonly endpoints: readonly string[];
  readonly recovery: string;
}
/** The current version facts: the target branch, the source kind and the base the user supplied. */
export interface Observed {
  readonly target?: readonly [ref: unknown, tip: unknown, remote: unknown];
  readonly source: string;
  readonly supplied: unknown;
}
export interface PatchHooks {
  /** `_review_patch_id(root, base, head, verified=True)`: `[kind, digest hex]` and the diff evidence. */
  readonly patchId: (
    base: unknown,
    head: unknown,
  ) => { readonly patch?: readonly [string, string]; readonly diff?: string };
  /** `load_objects(row, prior)` then `current(row, ...)`. */
  readonly observe: (row: Row, prior: Row) => Observed | Unavailable;
  /** `compare(prior, current)`: the patch change kind, or the objects it could not read. */
  readonly compare: (
    prior: Row,
    observed: Observed,
  ) => { readonly kind: string; readonly error?: Unavailable };
  readonly retry: Retry;
}
export type Patched =
  | { readonly kind: "patched"; readonly fields: Row }
  | { readonly kind: "invalid"; readonly message: string };

const unavailable = (read: Unavailable, row: Row, retry: Retry): Patched => ({
  kind: "invalid",
  message: `missing ${read.missing} for ${read.endpoints.join(" ")}; ${read.recovery}; retry ${retry(row, [])}`,
});

/**
 * `record_patch`: a clean-tree range records its patch id; an ordinary round charges one round unless
 * its patch is unchanged from the last earlier round (a pure rebase), which it then preserves.
 */
function copyTarget(target: readonly [unknown, unknown, unknown]): unknown[] {
  const out: unknown[] = [];
  for (const part of target) out.push(part);
  return out;
}

function patchFields(
  row: Row,
  earlier: readonly Row[],
  ordinary: boolean,
  options: Row,
  hooks: PatchHooks,
): Patched {
  const fields: Record<string, unknown> = {};
  const patched = (): Patched => ({ kind: "patched", fields });
  if (row.dirty !== false || !truthy(row.base) || !truthy(row.head)) return patched();
  const { patch, diff } = hooks.patchId(row.base, row.head);
  if (patch) fields.patch_id = `${patch[0]}:${patch[1]}`;
  if (!ordinary) return patched();
  fields.charge_v1 = 1;
  // Python formats the budget key before it reads row["ref"]; str() of a JSON value never raises, so
  // reading the ref first keeps its KeyError where a container base would defer.
  need(row, "ref");
  if (!patch) {
    fields.version_diff = diff ?? "unreadable";
    fields.budget_key = `range:${shown(row.base)}..${shown(row.head)}`;
  }
  const prior = earlier.findLast((other) => !truthy(other.cap_decision)) ?? {};
  const observed = hooks.observe({ ...row, ...fields }, prior);
  if ("missing" in observed) return unavailable(observed, { ...row, ...fields }, hooks.retry);
  if (observed.target) fields.version_target = copyTarget(observed.target);
  if (observed.source === "snapshot") fields.version_source = "snapshot";
  if (!pyEquals(observed.supplied, row.base)) fields.supplied_base = observed.supplied;
  const key = truthy(prior.patch_id) ? prior.patch_id : prior.budget_key;
  if (!truthy(key) || !truthy(prior.base) || !truthy(prior.head)) return patched();
  const compared = hooks.compare(prior, observed);
  if (compared.error) {
    if (options.round_counting === "review") return patched();
    return unavailable(compared.error, { ...row, ...fields }, hooks.retry);
  }
  if (compared.kind !== "patch-changed")
    Object.assign(fields, { charge_v1: 0, preserved_from: key });
  return patched();
}
export const recordPatch = asPython(patchFields, 4);
