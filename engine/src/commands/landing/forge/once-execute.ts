// F15.12-F15.20, `orch_landing_once._execute_one_call`: one-call landing's queue or merge, its holds
// and its pass. It works on a copy of the namespace that replaces it unless a Defer ends the call,
// and holds what it prints until it ends, so a deferred call changes and prints nothing.
import { Defer } from "../../review/report-text.ts";
import { given, optStr } from "../command.ts";
import { HOLD, hold, type LandingStop } from "../stop.ts";
import {
  LandingRetry,
  LandingSettled,
  PendingRequiredChecks,
  PyValueError,
  UnknownRequiredChecks,
} from "./errors.ts";
import { heldOutput } from "./forge-text.ts";
import { LandingLockUnusable } from "./node-locks.ts";
import { attempts } from "./once-loop.ts";
import { oneCallPlan } from "./once-plan.ts";
import {
  adviceAfterMerge,
  closeDirectMerge,
  type OneCallInput,
  type OneCallPorts,
} from "./once-ports.ts";
import { landingRetry } from "./queue-text.ts";

const isStop = (value: OneCallInput["current"] | LandingStop): value is LandingStop =>
  !(value instanceof Map);

/** `gate.passed()`, after the queue or merge printed its outcome. */
const PASSED: LandingStop = { rc: 0, action: null, recorded: null, lastReason: null, passed: true };

/** The `except ValueError` hold, after `gate.inputs = None`; one-call landing prints
 * `a._landing_recovery` as its retry. */
function valueHold(a: Record<string, unknown>, error: PyValueError): LandingStop {
  if (error instanceof UnknownRequiredChecks) a["_landing_recovery"] = error.command;
  if (!given(a, "_landing_recovery")) a["_landing_recovery"] = landingRetry(a, error);
  const reason = error instanceof PendingRequiredChecks ? "checks-pending" : "receipt-or-forge";
  const stop: LandingStop = Object.assign({}, hold(reason, HOLD + error.message), {
    withoutInputs: true as const,
  });
  const recovery = a["_landing_recovery"];
  return typeof recovery === "string" ? Object.assign({}, stop, { recovery }) : stop;
}

function execute(
  ports: OneCallPorts,
  a: Record<string, unknown>,
  input: OneCallInput,
): LandingStop {
  const plan = oneCallPlan(ports, a, input);
  const closeMergedLineage = () => {
    if (input.useQueue) return;
    const linked = input.current.get("linked_issues");
    const range = { base: optStr(a, "base"), head: plan.head, linked };
    closeDirectMerge(ports.closing, plan.item, range, ports.out);
  };
  // The retries a hold may name, made before any effect so that their defers come first.
  landingRetry(a, new LandingRetry("changed before"));
  landingRetry(a, new LandingRetry(""));
  let done: ReturnType<typeof attempts>;
  try {
    done = attempts(ports, a, input, plan);
  } catch (error) {
    if (error instanceof LandingLockUnusable)
      return Object.assign({}, hold("receipt-unwritable", HOLD + error.message), {
        withoutInputs: true as const,
      });
    if (error instanceof PyValueError) return valueHold(a, error);
    if (error instanceof LandingSettled && error.status === "merged") closeMergedLineage();
    throw error;
  }
  // A ledger recheck that held.
  if (isStop(done)) return done;
  ports.passed?.(ports.out);
  // The landing lock is released; a queued PR is closed when its merge is confirmed.
  closeMergedLineage();
  if (plan.advice !== null) {
    const planned = plan.advice;
    // The landing stands, so advice that fails is the inspect hint.
    const advice = adviceAfterMerge(() => ports.landingAdvice(a, plan.head, planned));
    if (advice !== "")
      ports.out("advisory: " + (advice.startsWith("; ") ? advice.slice(2) : advice));
  }
  ports.out(input.useQueue ? "queued" : "merged");
  return PASSED;
}

/** `_execute_one_call(core, a, current, use_queue, attestation, gate, inputs=...)`: the gate's stop.
 * A forge that already settled the landing throws `LandingSettled`, as Python's does. */
export function executeOneCall(
  ports: OneCallPorts,
  a: Record<string, unknown>,
  input: OneCallInput,
): LandingStop {
  const next: Record<string, unknown> = { ...a };
  try {
    const stop = heldOutput(ports.out, (out) => execute({ ...ports, out }, next, input));
    Object.assign(a, next);
    return stop;
  } catch (error) {
    if (!(error instanceof Defer)) Object.assign(a, next);
    throw error;
  }
}
