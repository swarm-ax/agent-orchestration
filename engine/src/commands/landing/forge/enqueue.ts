// The GitHub enqueue (orch_landing `_enqueue`): the required checks, linked issues and policy facts
// read at the exact head, the caller's holds, and then the `enqueuePullRequest` mutation, with
// the class and text Python raises for each outcome.
import { Defer, pySplit } from "../../review/report-text.ts";
import { validPolicyBlobOid } from "./blobs.ts";
import { adapterQueueRejected, isPendingChecksRejection } from "./classify.ts";
import {
  CalledProcessError,
  DupKeyError,
  FailedRequiredChecks,
  GraphQLRejection,
  JsonDecodeError,
  LandingRetry,
  PendingRequiredChecks,
  PyAttributeError,
  PyKeyError,
  PyOSError,
  PyTypeError,
  PyUnicodeError,
  PyValueError,
  QueueOutcomeUnknown,
  SubprocessError,
  TimeoutExpired,
  UnknownRequiredChecks,
} from "./errors.ts";
import { commandError } from "./forge-text.ts";
import { graphql, type GhContext, type GhOptions } from "./gh.ts";
import { githubStatus, type QueueStatus, type StatusOptions } from "./github-status.ts";
import { isDict, isList, PyFloat, type PyJson, type PyObject } from "./py-json.ts";
import { at, iterate, pyEq, pyStr, pyTruthy, sameItem } from "./py-value.ts";
import { allSkippedRequiredHold, manualCheckRoute } from "./required-checks.ts";

const ENQUEUE =
  "mutation($id:ID!, $head:GitObjectID!) { " +
  "enqueuePullRequest(input:{pullRequestId:$id, expectedHeadOid:$head}) { mergeQueueEntry { id enqueuedAt } } }";
export const CHANGED = "forge range changed before execution";

export interface LandingOptions
  extends GhOptions, Pick<StatusOptions, "allowAllSkippedRequiredChecks"> {
  /** `verify_base(base, blob)`: the caller's check of the live base tip and policy blob. */
  verifyBase?: ((base: PyJson, blob: PyJson) => void) | undefined;
  /** `before_mutate()`: the caller's last hold before the enqueue mutation. */
  beforeMutate?: (() => void) | undefined;
}

/** The head a required check hold names; Python keeps a head that is not a str as given. */
function headText(head: PyJson): string {
  if (typeof head !== "string") throw new Defer("Python's hold keeps this head as given");
  return head;
}

/** `tuple(left) == tuple(right)`: equal lengths, and each item the same or `==`. */
const sameTuple = (left: readonly PyJson[], right: readonly PyJson[]): boolean =>
  left.length === right.length && left.every((item, index) => sameItem(item, right[index]));

const named = (status: QueueStatus, key: string): string[] => {
  const names = status.get(key);
  return isList(names) ? names.map(pyStr) : [];
};

/** The status pre-checks: the range, the linked issues, the base tip and the policy blob. */
function checkLive(
  status: QueueStatus,
  request: PyObject,
  verifyBase: LandingOptions["verifyBase"],
): void {
  if (pyTruthy(status.get("range_changed") ?? null)) throw new LandingRetry(CHANGED);
  if (request.has("expected_linked_issues")) {
    const live = status.get("linked_issues") ?? null;
    if (live === null || !sameTuple(iterate(live), iterate(at(request, "expected_linked_issues"))))
      throw new LandingRetry("forge linked issues changed before execution");
  }
  const base = status.get("base_tip_oid") ?? null;
  if (!pyTruthy(base))
    throw new LandingRetry("target base tip could not be verified before execution");
  // Python requires the blob for a `verify_base`, a policy ref or a blob read. A policy ref always
  // reads the blob, but GitHub's answer can carry a base tip without one.
  const required = verifyBase !== undefined || status.has("policy_blob_present");
  const present = pyTruthy(status.get("policy_blob_present") ?? null);
  const blob = present ? (status.get("policy_blob_oid") ?? null) : null;
  if (required && !validPolicyBlobOid(blob))
    throw new LandingRetry("target policy blob could not be verified before execution");
  if (verifyBase !== undefined) verifyBase(base, blob);
  else if (!pyEq(base, at(request, "expected_base"))) throw new LandingRetry(CHANGED);
}

const zero = (seconds: number | PyFloat): boolean =>
  (seconds instanceof PyFloat ? seconds.value : seconds) === 0;

const refused = (cause: unknown) => `GitHub enqueuePullRequest failed: ${commandError(cause)}`;

/** The `ValueError SubprocessError KeyError TypeError` arm: unknown for a one-call land or a
 * garbled response, else a retry; any other error passes through. */
function valueError(error: unknown, oneCall: boolean): unknown {
  const keyOrType = error instanceof PyKeyError || error instanceof PyTypeError;
  if (!(error instanceof PyValueError || error instanceof SubprocessError || keyOrType))
    return error;
  const decode = error instanceof PyUnicodeError || error instanceof JsonDecodeError;
  const garbled = keyOrType || decode || error instanceof DupKeyError;
  return oneCall || garbled
    ? new QueueOutcomeUnknown(refused(error))
    : new LandingRetry(refused(error));
}

/** What `_enqueue` raises for a failed enqueue mutation; anything else passes through. */
function enqueueError(error: unknown, oneCall: boolean, wait: () => Error, pending: string[]) {
  if (error instanceof QueueOutcomeUnknown)
    return new QueueOutcomeUnknown(`GitHub enqueuePullRequest failed: ${error.message}`);
  if (error instanceof GraphQLRejection)
    return error.single &&
      isPendingChecksRejection(
        error,
        pending.map((s): unknown => s),
      )
      ? wait()
      : new LandingRetry(refused(error));
  if (error instanceof CalledProcessError) {
    if (
      isPendingChecksRejection(
        error,
        pending.map((s): unknown => s),
      )
    )
      return wait();
    const unknown = oneCall && !adapterQueueRejected(error);
    return unknown ? new QueueOutcomeUnknown(refused(error)) : new LandingRetry(refused(error));
  }
  if (error instanceof TimeoutExpired)
    return zero(error.timeout) ? wait() : new QueueOutcomeUnknown(refused(error));
  if (error instanceof PyOSError) return new LandingRetry(refused(error));
  return valueError(error, oneCall);
}

/** The holds and the enqueue mutation after the status pre-checks. */
function enqueueAt(
  ctx: GhContext,
  host: string,
  request: PyObject,
  nodeId: PyJson,
  status: QueueStatus,
  options: LandingOptions,
): PyJson {
  if (status.get("status") === "pending") return status.get("enqueued_at") ?? null;
  if (status.get("status") === "merged")
    throw new LandingRetry("GitHub already reports the PR merged");
  const head = at(request, "expected_head");
  const given = request.get("merge_queue_checks") ?? null;
  const regime = pyTruthy(given) ? given : "auto";
  const [pending, failed] = [named(status, "pending_checks"), named(status, "failed_checks")];
  if (pyEq(regime, "before-enqueue") && failed.length > 0)
    throw new FailedRequiredChecks(headText(head), failed);
  if (!pyEq(regime, "in-queue") && pending.length > 0)
    throw new PendingRequiredChecks(headText(head), pending);
  options.beforeMutate?.();
  const wait = () =>
    new PendingRequiredChecks(headText(head), pending.length > 0 ? pending : ["required checks"]);
  const { timeout, deadline } = options;
  if (deadline !== undefined && deadline <= ctx.clock.monotonic()) throw wait();
  let entry: PyJson;
  try {
    const variables = [["id", nodeId] as const, ["head", head] as const];
    const data = graphql(ctx, host, ENQUEUE, variables, { timeout, deadline, exposeErrors: true });
    entry = at(at(data, "enqueuePullRequest"), "mergeQueueEntry");
  } catch (error) {
    throw enqueueError(error, pyTruthy(request.get("one_call") ?? null), wait, pending);
  }
  const id = isDict(entry) ? entry.get("id") : null;
  if (!isDict(entry) || typeof id !== "string" || pySplit(id).length === 0)
    throw new QueueOutcomeUnknown("GitHub enqueuePullRequest returned no queue entry");
  return entry.get("enqueuedAt") ?? null;
}

/** `_enqueue`: the required checks and policy facts at the exact head, then the mutation. */
export function enqueue(
  ctx: GhContext,
  [host, slug, number]: readonly [string, string, string],
  request: PyObject,
  nodeId: PyJson,
  branch: string,
  options: LandingOptions,
): PyJson {
  let status: QueueStatus;
  try {
    // `expected_base_ref` equals the live branch here, so Python's policy ref is that text.
    const unadmitted = new Map(request).set("admitted", false);
    const { timeout, deadline, allowAllSkippedRequiredChecks } = options;
    const read = { timeout, deadline, policyRef: branch, allowAllSkippedRequiredChecks };
    status = githubStatus(ctx, host, slug, number, unadmitted, read);
  } catch (error) {
    if (error instanceof UnknownRequiredChecks) {
      const head = pyStr(at(request, "expected_head"));
      const [command, guidance] = manualCheckRoute(host, slug, number, head);
      throw new UnknownRequiredChecks(`${error.message}; ${guidance}`, command);
    }
    const access = error instanceof PyOSError || error instanceof SubprocessError;
    const garbled = error instanceof PyKeyError || error instanceof PyTypeError;
    const value = error instanceof PyValueError || error instanceof PyAttributeError;
    if (!(access || garbled || value)) throw error;
    const reason = commandError(error);
    throw new LandingRetry(`GitHub enqueue pre-check failed (read required checks): ${reason}`);
  }
  checkLive(status, request, options.verifyBase);
  if (status.get("all_required_checks_skipped") === true)
    throw allSkippedRequiredHold(
      headText(at(request, "expected_head")),
      named(status, "pending_checks"),
    );
  return enqueueAt(ctx, host, request, nodeId, status, options);
}
