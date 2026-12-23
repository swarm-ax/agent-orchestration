// F10.20-F10.25, `orch_landing_base.check_preflight_receipt` and `align_saved_receipt`: a saved
// receipt against the live range. A target tip that moved since a queued `land` receipt passes only
// with a valid policy blob anchor and the base invariance (F10.5-F10.17).
import type { ForgeItem } from "../forge-item.ts";
import { isBaseInvariant } from "./base-invariant.ts";
import { validPolicyBlobOid } from "./blobs.ts";
import { PyTypeError, PyValueError } from "./errors.ts";
import { sameIssues } from "./live-range.ts";
import type { LocalGitPorts } from "./local-git.ts";
import { isList } from "./py-json.ts";
import type { PyJson, PyObject } from "./py-json.ts";
import { at, dictGet, pyEq, pyTruthy } from "./py-value.ts";

/** What both receipt checks read. */
export interface SavedReceipt {
  readonly repoDir: string;
  readonly item: ForgeItem | undefined;
  /** The live range. */
  readonly current: PyObject;
  /** The receipt `--receipt` named. */
  readonly saved: PyObject;
  /** `_fresh_receipt(core, a)`. */
  readonly freshReceipt: string;
}

/** The namespace values Python reads as `a.adapter` and `a.base`. */
const arg = (a: Readonly<Record<string, unknown>>, name: string): PyJson =>
  (a[name] ?? null) as PyJson;

/** `ValueError("{text}; rerun {fresh_receipt}")`. */
const rerun = (check: SavedReceipt, text: string): PyValueError =>
  new PyValueError(`${text}; rerun ${check.freshReceipt}`);

/** The base invariance of the receipt's base tip and the live one, with a required valid anchor. */
function invariant(
  ports: LocalGitPorts,
  check: SavedReceipt,
  adapter: PyJson,
  reviewedBase: PyJson,
): void {
  const { saved, current } = check;
  const anchor = saved.get("policy_blob_oid") ?? null;
  if (!validPolicyBlobOid(anchor))
    throw rerun(check, "receipt lacks a valid policy_blob_oid anchor");
  const [ok, reason] = isBaseInvariant(
    ports,
    {
      repoDir: check.repoDir,
      oldTip: saved.get("base_tip") ?? null,
      newTip: at(current, "base"),
      head: at(current, "head"),
      reviewedBase,
      expectedPolicyBlob: anchor,
      livePolicyBlob: null,
      item: check.item,
      adapter,
    },
    { requireExpectedPolicyBlob: true },
  );
  if (!ok) throw rerun(check, reason);
}

/**
 * `check_preflight_receipt(core, a, repo_dir, item, current, coordinates, saved, fresh_receipt)`:
 * the receipt's linked issues and coordinates against the live range (F10.20-F10.23). A moved
 * base tip that keeps the invariance sets `a._queue_base_invariant` to the live one.
 */
export function checkPreflightReceipt(
  ports: LocalGitPorts,
  a: Record<string, unknown>,
  check: SavedReceipt,
  coordinates: readonly (readonly [string, PyJson])[],
): void {
  const { saved, current } = check;
  const decision = saved.get("decision") ?? null;
  if (pyEq(decision, "land")) {
    const issues = saved.get("linked_issues") ?? null;
    if (!isList(issues) || !sameIssues(issues, dictGet(current, "linked_issues")))
      throw rerun(check, "receipt linked_issues do not match live forge state");
  }
  let baseOk = pyEq(decision, "queued");
  if (
    !baseOk &&
    pyEq(decision, "land") &&
    saved.get("queue") === true &&
    !pyEq(saved.get("base_tip") ?? null, at(current, "base"))
  ) {
    invariant(ports, check, arg(a, "adapter"), saved.get("base") ?? null);
    a["_queue_base_invariant"] = at(current, "base");
    baseOk = true;
  }
  const moved = ([key, value]: readonly [string, PyJson]) =>
    (key !== "base_tip" || !baseOk) && !pyEq(saved.get(key) ?? null, value);
  if (coordinates.some(moved)) throw rerun(check, "receipt does not match the forge range or item");
}

/** The defer `checkPreflightReceipt`'s linked issue comparison can raise (an astral ref), for P10
 * to raise before its fetch; a `TypeError` stays where Python raises it, after the fetch. */
export function receiptIssuesSortable(current: PyObject, saved: PyObject): void {
  const issues = saved.get("linked_issues") ?? null;
  if (!pyEq(saved.get("decision") ?? null, "land") || !isList(issues)) return;
  try {
    sameIssues(issues, dictGet(current, "linked_issues"));
  } catch (error) {
    if (!(error instanceof PyTypeError)) throw error;
  }
}

/** `align_saved_receipt`'s keyword arguments. */
export interface AlignOptions {
  readonly useQueue: boolean;
  readonly mergedCheck: PyJson;
  readonly policyBlob: PyJson;
}

/**
 * `align_saved_receipt(core, a, repo_dir, item, current, saved, ...)`: the receipt with the live
 * base tip when the queue lets the target branch move (F10.24-F10.25), else the receipt as it is.
 */
export function alignSavedReceipt(
  ports: LocalGitPorts,
  a: Readonly<Record<string, unknown>>,
  check: SavedReceipt,
  options: AlignOptions,
): PyObject {
  const { saved, current } = check;
  if (options.useQueue && pyEq(at(saved, "decision"), "queued")) {
    const aligned = new Map(saved).set("base_tip", at(current, "base"));
    if (pyTruthy(options.policyBlob) && !aligned.has("policy_blob_oid"))
      aligned.set("policy_blob_oid", options.policyBlob);
    return aligned;
  }
  if (
    options.useQueue &&
    !pyTruthy(options.mergedCheck) &&
    pyEq(at(saved, "decision"), "land") &&
    !pyEq(saved.get("base_tip") ?? null, at(current, "base"))
  ) {
    invariant(ports, check, arg(a, "adapter"), arg(a, "base"));
    return new Map(saved).set("base_tip", at(current, "base"));
  }
  return saved;
}
