// F10.18, `orch_landing_base.verify_live_range`: the range read again before an effect must still be
// the one the landing checked. A target tip that moved passes only under a merge queue without a
// merged-result check, and only when the base invariance holds (F10.5-F10.17).
import type { ForgeItem } from "../forge-item.ts";
import { canonicalLinkedIssues } from "./adapter-call.ts";
import { isBaseInvariant } from "./base-invariant.ts";
import { PyValueError } from "./errors.ts";
import type { LocalGitPorts } from "./local-git.ts";
import type { PyJson, PyObject } from "./py-json.ts";
import { at, dictGet, pyEq, pyTruthy } from "./py-value.ts";

const KEYS = ["repo", "target", "base_ref", "head", "merge_queue", "draft"];
const MOVED = "forge range changed before execution";

/** `_strict_non_base_equal(left, right)`: every range field but the base, and the linked issues. */
export function strictNonBaseEqual(left: PyJson, right: PyJson): boolean {
  if (KEYS.some((key) => !pyEq(dictGet(left, key), dictGet(right, key)))) return false;
  return sameIssues(dictGet(left, "linked_issues"), dictGet(right, "linked_issues"));
}

/** `canonical_linked_issues(left) == canonical_linked_issues(right)`. */
export function sameIssues(left: PyJson | undefined, right: PyJson | undefined): boolean {
  const [mine, theirs] = [canonicalLinkedIssues(left), canonicalLinkedIssues(right)];
  return mine.length === theirs.length && mine.every((ref, index) => ref === theirs[index]);
}

/** `verify_live_range`'s keyword arguments. */
export interface LiveRangeCheck {
  readonly reviewedBase: PyJson;
  readonly useQueue: boolean;
  readonly mergedResultCheck?: PyJson;
  readonly adapter?: PyJson;
  readonly item?: ForgeItem | undefined;
  readonly expectedPolicyBlob?: PyJson;
  /** `retry_exc`: `ValueError` unless the caller passes `LandingRetry`. */
  readonly retry?: new (message: string) => Error;
  readonly driftMessage?: string;
  readonly timeout?: number | null;
  readonly deadline?: number | null;
}

/** `verify_live_range(core, repo_dir, current, live, ...)`: `live`, or the retry error. */
export function verifyLiveRange(
  ports: LocalGitPorts,
  repoDir: string,
  current: PyObject,
  live: PyJson,
  check: LiveRangeCheck,
): PyObject {
  const Retry = check.retry ?? PyValueError;
  if (!strictNonBaseEqual(live, current)) throw new Retry(check.driftMessage ?? MOVED);
  // `live` is a dict: `.get` passed on it.
  const range = live as PyObject;
  const expected = check.expectedPolicyBlob ?? null;
  if (pyEq(at(range, "base"), at(current, "base"))) {
    const blob = range.get("policy_blob_oid") ?? null;
    if (pyTruthy(expected) && blob !== null && !pyEq(blob, expected))
      throw new Retry("target policy changed on base branch before execution");
    return range;
  }
  if (!check.useQueue || pyTruthy(check.mergedResultCheck ?? null)) throw new Retry(MOVED);
  const [ok, reason] = isBaseInvariant(
    ports,
    {
      repoDir,
      oldTip: at(current, "base"),
      newTip: at(range, "base"),
      head: at(current, "head"),
      reviewedBase: check.reviewedBase,
      expectedPolicyBlob: pyTruthy(expected) ? expected : (current.get("policy_blob_oid") ?? null),
      livePolicyBlob: range.get("policy_blob_oid") ?? null,
      item: check.item,
      adapter: check.adapter ?? null,
    },
    { timeout: check.timeout ?? null, deadline: check.deadline ?? null },
  );
  if (!ok) throw new Retry(`${reason} before execution`);
  return range;
}
