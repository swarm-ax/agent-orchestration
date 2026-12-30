// F11, `orch_landing_queue_receipt`: queue a reviewed range through GitHub (an attempt marker beside
// the ledger) or an executable adapter (an attempt file beside the receipt), recover an attempt
// whose outcome was lost, and record the confirmed admission in the receipt.
import { Defer } from "../../review/report-text.ts";
import type { LandArgs } from "../command.ts";
import { parseForgeItem } from "../forge-item.ts";
import {
  LandingInvariant,
  LandingRetry,
  PyOSError,
  PyValueError,
  QueueOutcomeUnknown,
  UnknownRequiredChecks,
  unread,
} from "./errors.ts";
import {
  attemptPath,
  clearAttemptMarker,
  COMMIT_SHA,
  expandUser,
  githubMarkerPath,
  queueLockPath,
  readAttemptMarker,
  readReceipt,
  reportedQueueStatus,
  saveQueuedReceipt,
  writeAttemptMarker,
} from "./markers.ts";
import { isDict, type PyJson, type PyObject } from "./py-json.ts";
import { at, pyTruthy, sameItem } from "./py-value.ts";
import type { QueueOptions, QueuePorts } from "./queue-ports.ts";
import { forgeQueueCheck, manualQueue, manualQueueCheck, statusCommand } from "./queue-text.ts";
import { checkAdapterPending } from "./required-checks.ts";

/** `save_queued_receipt` for this receipt and decision. */
type Save = (enqueuedAt: PyJson | undefined, mergeCommit?: PyJson) => boolean;

/** A value Python formats or parses as text; the reader checked these fields. */
function text(value: unknown, what: string): string {
  if (typeof value !== "string") throw new LandingInvariant(`a ${what} that is not text`);
  return value;
}

const nonempty = (value: string | null | undefined): value is string =>
  value !== undefined && value !== null && value !== "";

const queueRange = (current: PyObject) => ({
  head: text(at(current, "head"), "head"),
  base_ref: text(at(current, "base_ref"), "base ref"),
});

const manualCheck = (a: LandArgs, current: PyObject): string =>
  manualQueueCheck(a, queueRange(current));

/** A Defer from the queue call once its marker is written: the outcome is unknown on a fixed
 * detail, the marker stays (G3). */
function pastMarker(ports: QueuePorts, error: unknown, call: string): unknown {
  if (!(error instanceof Defer)) return error;
  ports.declared?.(error.message);
  return new QueueOutcomeUnknown(unread(call));
}

/** `result.get(key)` on the forge's reply, which counts only as a dict. */
const field = (result: PyJson, key: string): PyJson | undefined =>
  isDict(result) ? result.get(key) : undefined;

/** `core._landing_forge_call(a, "status", current)`; a `ValueError` is no answer. */
function status(ports: QueuePorts, current: PyObject): PyJson {
  try {
    return ports.forge("status", current);
  } catch (error) {
    if (!(error instanceof PyValueError)) throw error;
    return null;
  }
}

/** `_recover_queue_status`: the adapter's status, else the operator's confirmation (true). */
export function recoverQueueStatus(
  ports: QueuePorts,
  a: LandArgs,
  current: PyObject,
  confirmation: string | null,
): [string, boolean] {
  const reported = reportedQueueStatus(current, status(ports, current));
  if (reported !== null) return [reported, false];
  if (nonempty(confirmation)) return [confirmation.replaceAll("-", " "), true];
  throw new PyValueError(
    `queue outcome unknown for the reviewed range; ${manualCheck(a, current)}`,
  );
}

/** The marker branch of `queue_with_github`: the adapter's status settles a previous attempt for
 * this head, or its outcome is unknown. A pending marker is cleared once the receipt is saved. */
function settleMarker(
  ports: QueuePorts,
  a: LandArgs,
  current: PyObject,
  [marker, state]: readonly [string, "pending" | "admitted"],
  save: Save,
): string {
  const result = status(ports, new Map(current).set("decision", "land"));
  const clear = (saved: boolean) => {
    if (saved && state === "pending") clearAttemptMarker(ports.files, marker);
  };
  if (field(result, "status") === "pending" && field(result, "range_changed") !== true) {
    clear(save(field(result, "enqueued_at")));
    return "queued";
  }
  const sha = field(result, "status") === "merged" ? field(result, "sha") : undefined;
  if (typeof sha === "string" && COMMIT_SHA.test(sha)) {
    clear(save(undefined, sha));
    return "merged";
  }
  const detail =
    state === "admitted"
      ? "previous attempt already admitted this head"
      : "a previous attempt for this head did not finish";
  throw new PyValueError(
    `queue outcome unknown: ${detail}; run ${statusCommand(a)}; if unavailable, ${manualCheck(a, current)}`,
  );
}

/** `verify_base` of `queue_with_github`, when a reviewed base and checkout are known: the live
 * base and policy blob must keep the reviewed range. */
function baseCheck(
  ports: QueuePorts,
  a: LandArgs,
  current: PyObject,
  options: QueueOptions,
): ((base: PyJson, blob: PyJson) => void) | undefined {
  const { reviewedBase = null, repoDir = null } = options;
  if (pyTruthy(options.mergedResultCheck) || !pyTruthy(reviewedBase) || !nonempty(repoDir))
    return undefined;
  const item = parseForgeItem(text(at(current, "target"), "target"));
  return (base, blob) => {
    const [ok, reason] = ports.isBaseInvariant({
      repoDir,
      oldTip: at(current, "base"),
      newTip: base,
      head: at(current, "head"),
      reviewedBase,
      expectedPolicyBlob: options.expectedPolicyBlob ?? null,
      livePolicyBlob: blob,
      item,
      adapter: (a["adapter"] ?? null) as PyJson,
    });
    if (!ok) throw new LandingRetry(`${reason} before execution`);
  };
}

const postQueueFiles = (ports: QueuePorts): QueuePorts["files"] => ({
  readJson: (p) => ports.files.readJson(p),
  atomicText: (p, b) => {
    try {
      ports.files.atomicText(p, b);
    } catch (e) {
      if (!(e instanceof Defer)) throw e;
      ports.declared?.(e.message);
      throw new PyOSError(e.message);
    }
  },
  unlink: (p) => ports.files.unlink(p),
  exists: (p) => ports.files.exists(p),
  realpath: (p) => ports.files.realpath(p),
  abspath: (p) => ports.files.abspath(p),
  makedirs: (p) => ports.files.makedirs(p),
});

/** `queue_with_github`: "queued" or "merged". A pending marker beside the ledger spans the
 * enqueue mutation, so a lost response is recovered on the next run. */
export function queueWithGithub(
  ports: QueuePorts,
  a: LandArgs,
  current: PyObject,
  live: PyObject,
  decision: PyObject,
  attestation: PyJson,
  land: unknown,
  options: QueueOptions = {},
): string {
  const { files, context, out } = ports;
  const save = (enqueuedAt?: PyJson, mergeCommit?: PyJson, safe = false): boolean =>
    saveQueuedReceipt(
      safe ? postQueueFiles(ports) : files,
      out,
      text(a["receipt"], "receipt"),
      decision,
      enqueuedAt,
      mergeCommit,
      context.env,
    );
  const marker = githubMarkerPath(files, a, current, context);
  const state = readAttemptMarker(files, marker)?.get("state");
  if (state === "pending" || state === "admitted")
    return settleMarker(ports, a, current, [marker, state], save);
  const regime = options.regime ?? "auto";
  const pending = checkAdapterPending(live, regime);
  const verifyBase = baseCheck(ports, a, current, options);
  const mark = { written: false };
  const markPending = () => {
    options.beforeMutate?.();
    const range = ["target", "base_ref", "head"].map((key): [string, PyJson] => [
      key,
      at(current, key),
    ]);
    writeAttemptMarker(
      files,
      marker,
      new Map([["state", "pending"], ...range, ["operation", "queue"]]),
    );
    mark.written = true;
  };
  let enqueuedAt: PyJson;
  try {
    enqueuedAt = ports.forge("queue", live, {
      attestation,
      mergeQueueChecks: regime,
      pendingChecks: pending,
      verifyBase,
      beforeMutate: markPending,
    });
  } catch (caught) {
    const error = mark.written ? pastMarker(ports, caught, "GitHub enqueuePullRequest") : caught;
    if (error instanceof UnknownRequiredChecks)
      manualQueue(text(a["ref"], "ref"), text(at(current, "head"), "head"), land, out);
    else if (error instanceof QueueOutcomeUnknown)
      throw new PyValueError(
        `${error.message}; queue outcome unknown; run ${statusCommand(a)}; if unavailable, ${manualCheck(a, current)}`,
      );
    else if (error instanceof PyValueError && mark.written) clearAttemptMarker(files, marker);
    throw error;
  }
  if (save(enqueuedAt, undefined, true)) clearAttemptMarker(files, marker);
  return "queued";
}

/** The live range `queue_with_executable` reads under the attempt lock, checked by
 * `verify_live_range` and the effect guard. */
function verifiedLive(
  ports: QueuePorts,
  a: LandArgs,
  current: PyObject,
  item: ReturnType<typeof parseForgeItem>,
  options: QueueOptions,
): PyObject {
  const read = ports.forge("read", null);
  const repo = () => (pyTruthy(a["repo"] as PyJson) ? text(a["repo"], "repo") : ".");
  const live = ports.verifyLiveRange(
    nonempty(options.repoDir) ? options.repoDir : ports.repoDir(repo()),
    current,
    read,
    {
      reviewedBase: pyTruthy(options.reviewedBase)
        ? (options.reviewedBase ?? null)
        : ((a["base"] ?? null) as PyJson),
      mergedResultCheck: options.mergedResultCheck ?? null,
      adapter: (a["adapter"] ?? null) as PyJson,
      item,
      expectedPolicyBlob: options.expectedPolicyBlob ?? null,
    },
  );
  ports.validateEffect(live);
  return live;
}

/** The live read and its pending checks. Python removes a `removed` attempt before that read; the
 * port removes it once the read and its checks end without a Defer, so a Defer leaves the attempt
 * to Python's rerun. */
function checkedLive(
  ports: QueuePorts,
  a: LandArgs,
  current: PyObject,
  item: ReturnType<typeof parseForgeItem>,
  options: QueueOptions,
  removed: string | null,
): [PyObject, string[]] {
  let checked: [PyObject, string[]];
  try {
    const live = verifiedLive(ports, a, current, item, options);
    checked = [live, checkAdapterPending(live, options.regime ?? "auto")];
  } catch (error) {
    if (removed !== null && !(error instanceof Defer)) ports.files.unlink(removed);
    throw error;
  }
  if (removed !== null) ports.files.unlink(removed);
  return checked;
}

/** `queue_with_executable`, under the attempt's lock: "queued; ..." or "merged; ..." and the
 * follow-up. The live read Python passes in fed only the identity observer. */
export function queueWithExecutable(
  ports: QueuePorts,
  a: LandArgs,
  current: PyObject,
  saved: PyJson,
  decision: PyObject,
  attestation: PyJson,
  options: QueueOptions = {},
): string {
  const { files, context, out } = ports;
  const receipt = text(a["receipt"], "receipt");
  const real = files.realpath(expandUser(receipt, context.env));
  const attempt = attemptPath(files, receipt, current, context.env);
  const command = statusCommand(a);
  const confirmation = typeof a["queue_confirmation"] === "string" ? a["queue_confirmation"] : "";
  const item = parseForgeItem(text(at(current, "target"), "target"));
  const save = (safe = false) =>
    saveQueuedReceipt(
      safe ? postQueueFiles(ports) : files,
      out,
      receipt,
      decision,
      undefined,
      undefined,
      context.env,
    );
  return ports.locks.lock(queueLockPath(attempt), () => {
    const latest = readReceipt(files, real);
    // Python reads `current["base"]` for the observer's view of a receipt that is a dict.
    if (isDict(latest)) at(current, "base");
    if (!isDict(latest) || !sameItem(latest, saved))
      throw new LandingRetry("landing receipt changed before execution");
    let followup = "run the status command above";
    let removed: string | null = null;
    if (files.exists(attempt)) {
      const [state, manual] = recoverQueueStatus(ports, a, current, confirmation);
      if (manual) followup = forgeQueueCheck(a, queueRange(current));
      if (state === "pending" || state === "merged") {
        if (save()) files.unlink(attempt);
        return `${state === "merged" ? "merged" : "queued"}; ${followup}`;
      }
      if (state === "removed") removed = attempt;
    } else if (confirmation !== "")
      throw new LandingRetry("no unresolved queue attempt for this receipt and head");
    const [live, pending] = checkedLive(ports, a, current, item, options, removed);
    options.beforeMutate?.();
    // Record the attempt before calling an adapter that can write and then lose its response.
    files.atomicText(attempt, "queue\n");
    try {
      ports.forge("queue", live, { attestation, recoverQueue: true, pendingChecks: pending });
    } catch (caught) {
      const error = pastMarker(ports, caught, "forge adapter queue");
      if (error instanceof QueueOutcomeUnknown)
        throw new PyValueError(
          `${error.message}; queue outcome unknown; run ${command}; if adapter status is unavailable, ${manualCheck(a, current)}`,
        );
      if (error instanceof LandingRetry) files.unlink(attempt);
      throw error;
    }
    if (save(true)) files.unlink(attempt);
    return `queued; ${followup}`;
  });
}
