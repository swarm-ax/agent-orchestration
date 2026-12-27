// F14, `_finish_landing`: after the preflight, a `--write-receipt` run saves the landing decision,
// and a `--receipt` run checks the saved one, then confirms, queues or merges. Its OSError and
// ValueError holds drop the gate's input digest. One-call landing runs `executeOneCall`
// (once-execute.ts).
import { landCheckCommand, named, oneCall, type LandArgs } from "../command.ts";
import { HOLD, hold, stop, type LandingStop } from "../stop.ts";
import { LandingRetry, PendingRequiredChecks, PyOSError, PyValueError } from "./errors.ts";
import { executeQueueOrMerge } from "./finish-execute.ts";
import { finishPlan } from "./finish-plan.ts";
import type { FinishInput, FinishPorts, LandingPreflight } from "./finish-ports.ts";
import { checkSavedReceipt, writeReceipt } from "./finish-receipt.ts";
import { LandingLockUnusable } from "./node-locks.ts";
import { executeOneCall } from "./once-execute.ts";
import { freshReceipt, landingRetry, statusCommand } from "./queue-text.ts";

/** `gate.passed()` and `core._action(action)`. */
const passed = (action: string): LandingStop =>
  Object.assign({}, stop(action, 0), { passed: true as const });

/** The `except OSError` and `except ValueError` holds, after `gate.inputs = None`. */
function landingHold(a: LandArgs, error: unknown): LandingStop {
  if (error instanceof PyOSError) {
    const unusable = error instanceof LandingLockUnusable;
    const text = unusable ? error.message : "make the landing receipt path writable";
    return Object.assign({}, hold("receipt-unwritable", HOLD + text), {
      withoutInputs: true as const,
    });
  }
  if (!(error instanceof PyValueError)) throw error;
  const retry = landingRetry(a, error);
  const reason = error instanceof PendingRequiredChecks ? "checks-pending" : "receipt-or-forge";
  const action = HOLD + error.message + (retry === null ? "" : "; retry with " + retry);
  return Object.assign({}, hold(reason, action), { withoutInputs: true as const });
}

/** `_finish_landing(core, a, prepared, repo, inputs, evidence, action, adapter_attestation, gate)`. */
export function finishLanding(
  ports: FinishPorts,
  a: LandArgs,
  preflight: LandingPreflight,
  input: FinishInput,
): LandingStop {
  if (oneCall(a)) {
    const { inputs, attestation, admission } = input;
    const useQueue = inputs["enqueue"] === true;
    const once = { current: preflight.current, useQueue, attestation, inputs, admission };
    return executeOneCall(ports.oneCall, a, once);
  }
  const plan = finishPlan(ports, a, preflight, input);
  // Every command a step or a hold names, made first so that their defers come before any effect:
  // a hold after a queue mutation names the retry command too.
  const commands = { fresh: freshReceipt(a), status: statusCommand(a) };
  const confirm = landCheckCommand(a);
  landingRetry(a, new LandingRetry(""));
  try {
    if (!plan.useQueue && named(a, "queue_confirmation"))
      throw new PyValueError("queue confirmation requires a merge queue; run " + confirm);
    const { saved } = preflight;
    if (saved === null) return passed(writeReceipt(ports, a, preflight, plan));
    checkSavedReceipt(ports, a, preflight, saved, plan, commands);
    const done = executeQueueOrMerge(ports, a, preflight, saved, plan, commands);
    return typeof done === "string" ? passed(done) : done;
  } catch (error) {
    return landingHold(a, error);
  }
}
