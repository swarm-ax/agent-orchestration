// F10.5-F10.17, `orch_landing_base.is_base_invariant`: whether the target branch moved from the
// reviewed tip M1 to M2 without changing the policy files, rewriting history, containing the PR
// head or moving its merge base, so a merge queue entry stays reviewed.
import { reviewCommit, uniqueMergeBase } from "../../review/refs.ts";
import { Defer } from "../../review/report-text.ts";
import { validPolicyBlobOid } from "./blobs.ts";
import {
  DeadlineExpired,
  ensureCommitsLocal,
  localGit,
  remainingDeadline,
  runLocalGit,
} from "./local-git.ts";
import type { LocalGitPorts } from "./local-git.ts";
import { policyBlobOidLocal } from "./policy-blob.ts";
import type { PyJson } from "./py-json.ts";
import { pyEq, pyTruthy } from "./py-value.ts";
import type { BaseCheck } from "./queue-ports.ts";

const POLICY_CHANGED = "target policy changed on base branch";

/** The keyword arguments the receipt checks and the one-call flow add to `BaseCheck`. */
export interface InvariantOptions {
  readonly requireExpectedPolicyBlob?: boolean;
  readonly timeout?: number | null;
  readonly deadline?: number | null;
}

/** `_landing_merge_base(core, root, tip, head, deadline=deadline)`: the unique merge base. */
export function landingMergeBase(
  ports: LocalGitPorts,
  root: string,
  tip: string,
  head: string,
  deadline: number | null = null,
): string | null {
  const timeout = deadline === null ? null : Math.max(0, deadline - ports.clock());
  return uniqueMergeBase(localGit(ports, root, timeout), tip, head) ?? null;
}

/** `.lower()` of the four range commits; a commit that is not text has no `lower` in Python. */
function lowered(values: readonly PyJson[]): string[] {
  return values.map((value) => {
    if (typeof value !== "string") throw new Defer("a range commit that is not text");
    return value.toLowerCase();
  });
}

/** The ancestry steps under the deadline: a reason, or null when the merge base decides. */
function ancestry(
  ports: LocalGitPorts,
  repoDir: string,
  [oldTip, newTip, head]: readonly [string, string, string],
  deadline: number | null,
): string | null {
  const ancestor = (left: string, right: string) => {
    const timeout = remainingDeadline(ports, deadline);
    return runLocalGit(
      ports,
      repoDir,
      ["--no-replace-objects", "merge-base", "--is-ancestor", left, right],
      timeout,
    ).code;
  };
  try {
    if (ancestor(oldTip, newTip) !== 0) return "target branch was force-pushed";
    if (ancestor(head, newTip) === 0) return "PR head is already contained in target branch";
  } catch (error) {
    if (error instanceof DeadlineExpired) return "wait-checks budget expired";
    throw error;
  }
  return null;
}

/** F10.5-F10.7: the anchors, checked before any git read. */
function anchorReason(range: readonly PyJson[], expected: PyJson, require: boolean): string | null {
  if (!range.every((value) => pyTruthy(value))) return "forge range changed";
  if (require && !validPolicyBlobOid(expected))
    return "receipt lacks a valid policy_blob_oid anchor";
  if (expected !== null && !validPolicyBlobOid(expected)) return "invalid policy_blob_oid anchor";
  return null;
}

/** F10.13-F10.15: both tips' committed policy against the anchor and the live blob. */
function policyReason(
  ports: LocalGitPorts,
  check: BaseCheck,
  [oldTip, newTip]: readonly [string, string],
  deadline: number | null,
): string | null {
  const { repoDir, expectedPolicyBlob: expected, livePolicyBlob: live } = check;
  const oldBlob = policyBlobOidLocal(ports, repoDir, oldTip, deadline);
  const newBlob = policyBlobOidLocal(ports, repoDir, newTip, deadline);
  if (oldBlob === null || newBlob === null) return "target policy blob could not be verified";
  if (pyTruthy(expected) && oldBlob !== expected)
    return "receipt policy_blob_oid does not match original base tip";
  if (oldBlob !== newBlob || (live !== null && !pyEq(live, oldBlob))) return POLICY_CHANGED;
  return null;
}

/**
 * `is_base_invariant(core, repo_dir, old_tip=..., new_tip=..., head=..., reviewed_base=...,
 * expected_policy_blob=..., live_policy_blob=..., item=..., adapter=..., **options)`: `[true, ""]`
 * (Python's `(True, None)`) or `[false, reason]`.
 */
export function isBaseInvariant(
  ports: LocalGitPorts,
  check: BaseCheck,
  options: InvariantOptions = {},
): readonly [boolean, string] {
  const { repoDir, expectedPolicyBlob: expected, livePolicyBlob: live } = check;
  const { timeout = null, deadline = null } = options;
  const range = [check.oldTip, check.newTip, check.head, check.reviewedBase];
  const anchor = anchorReason(range, expected, options.requireExpectedPolicyBlob === true);
  if (anchor !== null) return [false, anchor];
  const [oldTip = "", newTip = "", head = "", reviewed = ""] = lowered(range);
  if (pyTruthy(expected) && live !== null && !pyEq(live, expected)) return [false, POLICY_CHANGED];
  const commits = [oldTip, newTip, head] as const;
  ensureCommitsLocal(ports, repoDir, check.item, [oldTip, newTip, head], {
    prHead: head,
    adapter: check.adapter,
    timeout,
    deadline,
  });
  const git = localGit(ports, repoDir);
  if (!commits.every((sha) => reviewCommit(git, sha) !== undefined))
    return [false, "moved target commit could not be fetched"];
  const policy = policyReason(ports, check, [oldTip, newTip], deadline);
  if (policy !== null) return [false, policy];
  if (oldTip === newTip) return [true, ""];
  const reason = ancestry(ports, repoDir, commits, deadline);
  if (reason !== null) return [false, reason];
  // `resolve_review_base(core, repo_dir, head, target_tip=new_tip, deadline=deadline).base`.
  const base = landingMergeBase(ports, repoDir, newTip, head, deadline);
  return base === reviewed ? [true, ""] : [false, "merge-base changed on target branch"];
}
