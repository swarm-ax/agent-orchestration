// What `_execute_one_call` sets up before its loop and its attempts share: the range, the policy's
// queue settings, the deadline, the attempt marker, and `check_deadline` and `mark_admitted`.
import type { LandingStop } from "../stop.ts";
import type { Admission } from "./admission-ports.ts";
import { LandingSettled, saveAdmission } from "./admission.ts";
import { PendingRequiredChecks, QueueOutcomeUnknown } from "./errors.ts";
import { clearAttemptMarker, readAttemptMarker, writeAttemptMarker } from "./markers.ts";
import type { OneCallPlan } from "./once-plan.ts";
import type { OneCallPorts } from "./once-ports.ts";
import type { PyJson, PyObject } from "./py-json.ts";
import { pyEq, pyTruthy } from "./py-value.ts";

/** The plan, and what the loop adds before its first attempt. */
export interface OneCallRun extends OneCallPlan {
  readonly ports: OneCallPorts;
  /** The namespace the call works on. */
  readonly a: Record<string, unknown>;
  readonly admission: Admission;
  readonly current: PyObject;
  readonly useQueue: boolean;
  readonly expectedBlob: string | null;
  readonly operation: "queue" | "merge";
  readonly markerPath: string;
  /** A `time.monotonic()` reading, or undefined without --wait-checks. */
  readonly deadline: number | undefined;
  /** `last_pending`: the pending check names the last hold saw. */
  readonly lastPending: string[];
  /** Whether the call has slept, cleared or written a marker, past which nothing defers, and
   * whether this attempt wrote its marker for the queue or merge. */
  readonly stage: { effected: boolean; mutating: boolean };
}

/** `ledger recheck hold`: the recheck held just before GitHub's mutation. */
export class RecheckHold extends Error {
  readonly stop: LandingStop;
  constructor(stop: LandingStop) {
    super("ledger recheck hold");
    this.stop = stop;
  }
}

export const DRIFT = "forge range or linked issues changed before execution";
/** What Python says of a pending marker an earlier attempt left. */
export const UNFINISHED =
  "queue outcome unknown: a previous attempt for this head did not finish; verify queue status before retrying";

/** `check_deadline()`. */
export function checkDeadline(run: OneCallRun): void {
  const { deadline } = run;
  if (deadline !== undefined && deadline <= run.ports.clock.monotonic())
    throw new PendingRequiredChecks(run.head, pendingNames(run));
}

/** `last_pending or ["required checks"]`. */
export const pendingNames = (run: OneCallRun): string[] =>
  run.lastPending.length > 0 ? [...run.lastPending] : ["required checks"];

/** The attempt marker `mark_admitted` and `write_pending` write. */
export function writeMarker(run: OneCallRun, state: string, retryRemoved: PyJson): void {
  run.stage.effected = run.stage.mutating = true;
  const record = new Map<string, PyJson>([
    ["state", state],
    ["target", run.target],
    ["base_ref", run.baseRef],
    ["head", run.head],
    ["operation", run.operation],
    ["retry_removed", retryRemoved],
  ]);
  writeAttemptMarker(run.ports.files, run.markerPath, record);
}

/** `mark_admitted()`. */
export const markAdmitted = (run: OneCallRun): void =>
  writeMarker(run, "admitted", (run.a["retry_removed"] ?? null) as PyJson);

/** `work()`, marking the attempt admitted when the forge already settled it. */
export function settled<T>(run: OneCallRun, work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof LandingSettled) markAdmitted(run);
    throw error;
  }
}

/** What the attempt marker says of an earlier attempt for this range; `beforeClear` runs the
 * checks that may defer before a fresh retry removes the marker. */
export function earlierAttempt(
  run: OneCallRun,
  retryRemoved: PyJson,
  beforeClear: () => void,
): void {
  const { ports, a } = run;
  const marker = readAttemptMarker(ports.files, run.markerPath);
  if (marker === null) return;
  const confirmed = (a["_confirmed_retry_removed"] ?? null) as PyJson;
  const fresh =
    pyTruthy(retryRemoved) &&
    pyEq(confirmed, retryRemoved) &&
    !pyEq(marker.get("retry_removed") ?? null, retryRemoved);
  const state = marker.get("state") ?? null;
  if (fresh) {
    beforeClear();
    run.stage.effected = true;
    clearAttemptMarker(ports.files, run.markerPath);
  } else if (pyEq(state, "admitted")) {
    saveAdmission({ ...ports }, run.admission, run.current);
    throw new LandingSettled(run.useQueue ? "queued" : "merged");
  } else if (pyEq(state, "pending")) throw new QueueOutcomeUnknown(UNFINISHED);
}
