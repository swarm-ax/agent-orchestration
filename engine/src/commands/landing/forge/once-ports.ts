// What one-call landing's execution (`orch_landing_once._execute_one_call`, F15.12-F15.20) takes:
// the admission's ports (B6i1), the landing lock and its clock, local git for the live range
// checks, the ledger recheck (recheck.ts) and the worktree advice (worktree-advice.ts).
import type { LandArgs } from "../command.ts";
import type { JsonObject } from "../ports.ts";
import type { LandingStop } from "../stop.ts";
import type { Admission, AdmissionPorts } from "./admission-ports.ts";
import type { LocalGitPorts } from "./local-git.ts";
import type { PyObject } from "./py-json.ts";
import type { ClosingPorts } from "./receipt-closing.ts";
import type { Locks, SleepClock } from "./state-files.ts";
import type { AdvicePlan } from "./worktree-advice.ts";

export interface OneCallPorts extends AdmissionPorts {
  /** Records the lineage of a direct merge; absent records none. */
  readonly closing?: ClosingPorts;
  /** The target's landing lock. */
  readonly locks: Locks;
  /** Told why the call held where it could not decide past its first effect, as Python would
   * have; nothing in production. */
  readonly declared?: (reason: string) => void;
  /** `time.monotonic()` and `time.sleep()`, the clock of the --wait-checks deadline. */
  readonly clock: SleepClock;
  readonly git: LocalGitPorts;
  /** `recheck_ledger_before_execution(core, a, ledger, deadline=...)`: its hold, or null. */
  readonly recheck: (
    a: LandArgs,
    ledger: string,
    deadline: number | undefined,
  ) => LandingStop | null;
  /** Prints what `LandingReport.passed` adds when the gate passes: before the worktree advice and
   * the outcome. It runs after the queue or merge, so it must never defer. */
  readonly passed?: (out: (line: string) => void) => void;
  /** `advicePlan`: what `orch_worktrees.landing_advice` reads, before any effect. */
  readonly advicePlan: (a: LandArgs) => AdvicePlan;
  /** `orch_worktrees.landing_advice(core, a, head)` from its plan. It runs after the merge, so it
   * must never defer. */
  readonly landingAdvice: (a: LandArgs, head: string, plan: AdvicePlan) => string;
}

/** `_execute_one_call(core, a, current, use_queue, attestation, gate, inputs=...)`'s values. */
export interface OneCallInput {
  /** The live range the preflight read. */
  readonly current: PyObject;
  /** `inputs.get("enqueue") is True`. */
  readonly useQueue: boolean;
  readonly attestation: JsonObject | null;
  /** `_landing_inputs`: the policy. */
  readonly inputs: JsonObject;
  /** Where `a._admission_path` keeps the admitted range. */
  readonly admission: Admission;
}
export { adviceAfterMerge, closeDirectMerge } from "./receipt-closing.ts";
