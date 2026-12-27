// A PR's queue status from its status snapshots (orch_landing `_status_blob_meta`, `_queue_status`,
// `_github_status`): merged, pending, removed, or not admitted with the required checks it waits
// on, read on pages that all show the first page's head, base and policy facts.
import { validPolicyBlobOid } from "./blobs.ts";
import { normalizeChecks } from "./checks.ts";
import {
  CalledProcessError,
  LandingRetry,
  PyKeyError,
  PyTypeError,
  PyValueError,
  UnknownRequiredChecks,
} from "./errors.ts";
import { commandError, forgeMessage } from "./forge-text.ts";
import type { GhContext, GhOptions } from "./gh.ts";
import { isDict, isList, type PyJson, type PyObject } from "./py-json.ts";
import {
  at,
  dictGet,
  iterate,
  nextCursor,
  pyEq,
  pyStr,
  pyTruthy,
  sameItem,
  textAbove,
} from "./py-value.ts";
import {
  ALL_SKIPPED_CHECKS_GUIDANCE,
  allSkippedRequiredChecks,
  manualCheckRoute,
} from "./required-checks.ts";
import { checkContexts, statusSnapshot } from "./snapshot.ts";

/** A status dict, in Python's key order. */
export type QueueStatus = Map<string, PyJson>;
/** `next_page(cursor)`: the snapshot read at a required check cursor. */
export type NextPage = (cursor: PyJson) => PyJson;

/** `key in pull`: a dict's keys, a list's items or a str's substrings, else `TypeError`. */
const has = (pull: PyJson, key: string): boolean => {
  if (typeof pull === "string") return pull.includes(key);
  if (isList(pull)) return pull.includes(key);
  if (!isDict(pull)) throw new PyTypeError("argument is not a container or iterable");
  return pull.has(key);
};

/** `_status_blob_meta`: the snapshot's policy and base facts under their status names. A value
 * that is not a dict has none, unless Python's `in` finds a key in it and subscripts it. */
export function statusBlobMeta(pull: PyJson): QueueStatus {
  const meta: QueueStatus = new Map();
  if (has(pull, "_policy_blob_present")) {
    meta.set("policy_blob_present", at(pull, "_policy_blob_present"));
    meta.set("policy_blob_oid", dictGet(pull, "_policy_blob_oid") ?? null);
  }
  if (has(pull, "_base_tip_oid")) meta.set("base_tip_oid", at(pull, "_base_tip_oid"));
  if (has(pull, "_linked_issues")) meta.set("linked_issues", at(pull, "_linked_issues"));
  return meta;
}

const rangeChanged = (meta: QueueStatus, admitted: boolean): QueueStatus =>
  new Map<string, PyJson>([
    ["status", admitted ? "removed" : "not admitted"],
    ["reason", "PR head or target changed"],
    ...(admitted ? [] : [["range_changed", true] as const]),
    ...meta,
  ]);

/** Whether a later page's policy facts differ from the first page's (`other_meta != blob_meta`,
 * each value compared as a dict compares it), or the first page's are bad. */
function policyMoved(other: QueueStatus, meta: QueueStatus): boolean {
  if (meta.size === 0) return false;
  if (other.size !== meta.size) return true;
  if (![...other].every(([key, value]) => meta.has(key) && sameItem(value, meta.get(key))))
    return true;
  return (
    meta.has("policy_blob_present") &&
    (!pyTruthy(other.get("policy_blob_present")) ||
      !validPolicyBlobOid(other.get("policy_blob_oid")))
  );
}

/** `_forge_message(pull.get("mergeStateStatus")) or "unknown"`; a truthy non-text raises. */
function mergeState(pull: PyJson): string {
  const state = dictGet(pull, "mergeStateStatus");
  if (pyTruthy(state) && typeof state !== "string")
    throw new PyTypeError("expected string or bytes-like object");
  return forgeMessage(typeof state === "string" ? state : null) || "unknown";
}

/** The not admitted status: every page of required checks, read at the first page's range. */
function notAdmitted(
  pull: PyJson,
  request: PyObject,
  nextPage: NextPage,
  requireCommits: boolean,
  meta: QueueStatus,
  allowAllSkippedRequiredChecks: boolean,
): QueueStatus {
  const nodes: PyJson[] = [];
  const cursors: PyJson[] = [];
  const incomplete = "GitHub returned incomplete required check pagination";
  let contexts = requireCommits ? checkContexts(pull) : null;
  while (contexts !== null) {
    const page = contexts.get("pageInfo");
    if (!isDict(page) || typeof page.get("hasNextPage") !== "boolean")
      throw new PyValueError(incomplete);
    for (const node of iterate(contexts.get("nodes"))) nodes.push(node);
    if (page.get("hasNextPage") !== true) break;
    const invalid = "GitHub returned an invalid required check cursor";
    const other = nextPage(nextCursor(page.get("endCursor"), cursors, invalid));
    const [head, base] = [at(other, "headRefOid"), at(other, "baseRefName")];
    if (!sameItem(head, at(pull, "headRefOid")) || !sameItem(base, at(pull, "baseRefName")))
      return rangeChanged(meta, false);
    if (policyMoved(statusBlobMeta(other), meta))
      throw new LandingRetry(
        "forge base, policy blob, or linked issues changed while reading required checks",
      );
    if (pyTruthy(at(other, "merged")) || pyTruthy(at(other, "mergeQueueEntry")))
      return queueStatus(other, request, nextPage, requireCommits, allowAllSkippedRequiredChecks);
    contexts = checkContexts(other);
    if (contexts === null) throw new PyValueError(incomplete);
  }
  // With `requireCommits` every check carries a bool `required`, so Python's own check is moot.
  const checks = normalizeChecks(nodes, requireCommits);
  const named = (status: string) =>
    checks.filter((check) => check.required === true && check.status === status).map((c) => c.name);
  const skipped = allSkippedRequiredChecks(checks, allowAllSkippedRequiredChecks);
  const result: QueueStatus = new Map([
    ["status", "not admitted"],
    ["reason", `no queue entry (merge state ${mergeState(pull)})`],
    [
      "pending_checks",
      skipped.length > 0 ? skipped.map((s): PyJson => s) : named("pending").map((s): PyJson => s),
    ],
    ["failed_checks", named("failed").map((s): PyJson => s)],
    ...meta,
  ]);
  if (skipped.length > 0) {
    result.set("all_required_checks_skipped", true);
    result.set("checks_guidance", ALL_SKIPPED_CHECKS_GUIDANCE);
  }
  return result;
}

/** The removal reason when `events[-1]["createdAt"] > enqueued_at`, for truthy `events` (a str's
 * last character or a number takes no str subscript: `at` raises TypeError for both). */
function removedAfter(events: PyJson, admitted: string): PyJson {
  if (isDict(events)) throw new PyKeyError("-1");
  const last = isList(events) ? events.at(-1) : undefined;
  const created = at(last, "createdAt");
  if (typeof created !== "string") throw new PyTypeError("'>' not supported for these types");
  return textAbove(created, admitted) ? at(last, "reason") : null;
}

/** `_queue_status`: the status a snapshot shows for the request's head and base ref. */
export function queueStatus(
  pull: PyJson,
  request: PyObject,
  nextPage: NextPage,
  requireCommits = true,
  allowAllSkippedRequiredChecks = false,
): QueueStatus {
  const meta = statusBlobMeta(pull);
  if (
    !pyEq(at(pull, "headRefOid"), at(request, "expected_head")) ||
    !pyEq(at(pull, "baseRefName"), at(request, "expected_base_ref"))
  )
    return rangeChanged(meta, pyTruthy(at(request, "admitted")));
  if (pyTruthy(at(pull, "merged")))
    return new Map([["status", "merged"], ["sha", at(at(pull, "mergeCommit"), "oid")], ...meta]);
  const entry = at(pull, "mergeQueueEntry");
  if (pyTruthy(entry))
    return new Map([
      ["status", "pending"],
      ["enqueued_at", dictGet(entry, "enqueuedAt") ?? null],
      ...meta,
    ]);
  if (!pyTruthy(at(request, "admitted")))
    return notAdmitted(
      pull,
      request,
      nextPage,
      requireCommits,
      meta,
      allowAllSkippedRequiredChecks,
    );
  const events = at(at(pull, "timelineItems"), "nodes");
  const admitted = request.get("enqueued_at");
  const reason =
    pyTruthy(events) && typeof admitted === "string" ? removedAfter(events, admitted) : null;
  return new Map([
    ["status", "removed"],
    ["reason", pyTruthy(reason) ? reason : "no queue entry and GitHub supplied no reason"],
    ...meta,
  ]);
}

export interface StatusOptions extends GhOptions {
  allowAllSkippedRequiredChecks?: boolean | undefined;
  /** On a `ValueError` or failed gh run, read the status without checks and name the error. */
  allowStatusFallback?: boolean;
  policyRef?: string | null | undefined;
}

/** `_github_status`: the queue status of `host/slug#number` for a request. */
export function githubStatus(
  ctx: GhContext,
  host: string,
  slug: string,
  number: string,
  request: PyObject,
  options: StatusOptions = {},
): QueueStatus {
  const { timeout, deadline, policyRef } = options;
  const read = { timeout, deadline, policyRef };
  const snapshot = (cursor: PyJson = null) =>
    statusSnapshot(ctx, host, slug, number, { ...read, cursor });
  try {
    return queueStatus(snapshot(), request, snapshot, true, options.allowAllSkippedRequiredChecks);
  } catch (error) {
    const fallback = error instanceof PyValueError || error instanceof CalledProcessError;
    if (!fallback || options.allowStatusFallback !== true) throw error;
    const pull = statusSnapshot(ctx, host, slug, number, { ...read, includeChecks: false });
    const result = queueStatus(pull, request, snapshot, false);
    result.set("checks_error", commandError(error));
    if (error instanceof UnknownRequiredChecks) {
      const head = pyStr(at(request, "expected_head"));
      result.set("checks_guidance", manualCheckRoute(host, slug, number, head)[1]);
    }
    return result;
  }
}
