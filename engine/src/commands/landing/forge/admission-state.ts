// F15.1 and F15.6-F15.10, `orch_landing_once._github_landing_state` and `_adapter_admission`: what
// the forge says of a one-call landing before and after its review. They are range-read's
// `oneCallState` and `adapterAdmission`; the identity router's calls are no-ops until B7.
import { isAscii, pyStrip } from "../../../commands-dispatch/pycompat.ts";
import { isCommitSha } from "../../review/refs.ts";
import { Defer } from "../../review/report-text.ts";
import { receiptPreflight } from "../args.ts";
import type { LandArgs } from "../command.ts";
import type { Admission, AdmissionOptions, AdmissionPorts } from "./admission-ports.ts";
import { confirmAdmission, removedFromQueue, reviewFixAt } from "./admission.ts";
import { PyValueError } from "./errors.ts";
import { isDict, type PyJson, type PyObject } from "./py-json.ts";
import { pyEq, pyTruthy, sameItem } from "./py-value.ts";

const CHECK =
  "check the adapter status operation for this target; it must report not admitted, pending, merged or removed";

/** `receipt_preflight(core, a, *options)` for `a` as it stands. */
const preflight = (a: LandArgs, admission: Admission, options: readonly string[]): string =>
  receiptPreflight(a, admission.ledgerRealpath, options, admission.raw);

/** `(head, branch) == (range["head"], range["base_ref"])`, as `dict.get` reads the range. */
const onRange = (head: PyJson, branch: PyJson, range: PyObject): boolean =>
  pyEq(head, range.get("head") ?? null) && pyEq(branch, range.get("base_ref") ?? null);

/** `_github_landing_state(core, a, reviewed=..., timeout=..., deadline=...)`: GitHub's head, base
 * branch and closing references; a queued or merged PR settles or observes, a removed or closed
 * one fails. */
export function githubOneCallState(
  ports: AdmissionPorts,
  a: Record<string, unknown>,
  admission: Admission,
  options: AdmissionOptions = {},
): readonly [string, PyJson, readonly string[] | PyObject] {
  const target = a["target"];
  if (typeof target !== "string") throw new Defer("a GitHub target that is not text");
  const reviewed = options.reviewed ?? null;
  const retryRemoved = (a["retry_removed"] ?? null) as PyJson;
  const confirmed: PyJson[] = [];
  const [head, branch, status, issues] = ports.landingState(target, {
    retryRemoved,
    timeout: options.timeout,
    deadline: options.deadline,
    ...(pyTruthy(retryRemoved) ? { onRetryRemoved: (id: PyJson) => confirmed.push(id) } : {}),
  });
  const seen = confirmed.length === 1 && pyEq(confirmed[0] ?? null, retryRemoved);
  if (pyTruthy(retryRemoved) && status === "open" && seen)
    if (reviewed === null || onRange(head, branch, reviewed))
      a["_confirmed_retry_removed"] = retryRemoved;
  githubStatus(ports, a, admission, [head, branch, status, issues], reviewed);
  return [head, branch, issues];
}

/** What `_github_landing_state` does with GitHub's `status` once the retry is confirmed. */
function githubStatus(
  ports: AdmissionPorts,
  a: Record<string, unknown>,
  admission: Admission,
  [head, branch, status, issues]: readonly [string, PyJson, string, readonly string[] | PyObject],
  reviewed: PyObject | null,
): void {
  if (status === "queued" || status === "merged") {
    if (reviewed !== null) {
      if (!("_linked_issues" in a)) throw new Defer("Python raises AttributeError without issues");
      if (!sameItem(issues, a["_linked_issues"] as PyJson))
        throw new PyValueError("forge linked issues changed while checking the reviewed range");
    }
    confirmAdmission(ports, a, admission, status, head, branch, reviewed);
  }
  if (status === "removed") {
    if (!isDict(issues)) throw new Defer("a removal event that is not a dict");
    const reason = issues.get("reason") ?? null;
    const why = pyTruthy(reason) ? reason : "GitHub supplied no reason";
    removedFromQueue(a, why, issues.get("id") ?? null);
  }
  if (status === "closed")
    throw new PyValueError("the pull request is closed; reopen it before landing");
}

/** `text.strip()` is not empty. An ASCII character that is not a space decides it; otherwise
 * Python's Unicode whitespace decides non-ASCII text. */
function nonblank(text: string): boolean {
  let ascii = "";
  for (const char of text) if (isAscii(char)) ascii += char;
  if (pyStrip(ascii) !== "") return true;
  if (isAscii(text)) return false;
  throw new Defer("Python's str.strip decides text of non-ASCII spaces");
}

/** The adapter's `status` operation; its failure recovers by checking the receipt again. */
function adapterStatus(
  ports: AdmissionPorts,
  a: Record<string, unknown>,
  admission: Admission,
  state: PyObject,
  options: AdmissionOptions,
): PyJson {
  try {
    return ports.forge(a, "status", state, {
      timeout: options.timeout,
      deadline: options.deadline,
    });
  } catch (error) {
    if (error instanceof PyValueError) a["_landing_recovery"] = preflight(a, admission, []);
    throw error;
  }
}

/** `_adapter_admission`'s pending or merged `result`: its range must be the live range `state`. */
function adapterSettled(
  ports: AdmissionPorts,
  a: Record<string, unknown>,
  admission: Admission,
  [result, state, settled]: readonly [PyObject, PyObject, string],
  reviewed: PyObject | null,
): void {
  const [head, branch] = [result.get("head") ?? null, result.get("base_ref") ?? null];
  if (
    typeof head !== "string" ||
    !isCommitSha(head) ||
    typeof branch !== "string" ||
    !nonblank(branch)
  ) {
    a["_landing_recovery"] = preflight(a, admission, ["--plan"]);
    throw new PyValueError(
      "make the forge adapter report the queued or merged head and base_ref in status",
    );
  }
  const live = state.get("head");
  if (live === undefined || !state.has("base_ref"))
    throw new Defer("Python raises KeyError for a live range without head or base_ref");
  if (!onRange(head, branch, state)) {
    a["_landing_recovery"] = reviewFixAt(ports, a, live);
    throw new PyValueError(`forge status head ${head} on ${branch} differs from the live PR range`);
  }
  confirmAdmission(ports, a, admission, settled, head, branch, reviewed);
}

/** `_adapter_admission(core, a, state, reviewed=..., timeout=..., deadline=...)`: the executable
 * adapter's status of the live range `state`. */
export function adapterAdmission(
  ports: AdmissionPorts,
  a: Record<string, unknown>,
  admission: Admission,
  state: PyObject,
  options: AdmissionOptions = {},
): void {
  const result = adapterStatus(ports, a, admission, state, options);
  const status = isDict(result) ? (result.get("status") ?? null) : null;
  if (isDict(result) && (status === "pending" || status === "merged")) {
    const settled = status === "pending" ? "queued" : status;
    adapterSettled(ports, a, admission, [result, state, settled], options.reviewed ?? null);
    return;
  }
  const reason = isDict(result) ? result.get("reason") : undefined;
  if (isDict(result) && status === "removed" && typeof reason === "string" && nonblank(reason)) {
    const id = result.get("removal_id") ?? null;
    if (pyTruthy(id) && pyEq(id, (a["retry_removed"] ?? null) as PyJson)) {
      a["_confirmed_retry_removed"] = id;
      return;
    }
    removedFromQueue(a, reason, id);
  }
  if (status !== "not admitted") {
    a["_landing_recovery"] = preflight(a, admission, []);
    throw new PyValueError(CHECK);
  }
}
