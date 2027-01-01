// What `_finish_landing` (F14) takes: the preflight `_prepare_landing` returns, the inputs the
// landing decision fingerprints, and the collaborators other #617 slices port. The identity
// observers are no-ops: Python retires that layer.
import type { LandArgs, ForgeItem, Json, JsonObject, LandingStop } from "../entry.ts";
import type { Admission } from "./admission-ports.ts";
import type { LocalGitPorts } from "./local-git.ts";
import type { OneCallPorts } from "./once-ports.ts";
import type { PyJson, PyObject } from "./py-json.ts";
import type { QueueOptions, QueuePorts } from "./queue-ports.ts";
import type { ClosingPorts } from "./receipt-closing.ts";
import type { AdvicePlan } from "./worktree-advice.ts";

export type { PyJson, PyObject };

/** `LandingPreflight(item, current, coordinates, saved)`. */
export interface LandingPreflight {
  readonly item: ForgeItem;
  /** The live range the preflight read. */
  readonly current: PyObject;
  /** The decision's range fields, in `_prepare_landing`'s order. */
  readonly coordinates: readonly (readonly [string, PyJson])[];
  /** The `--receipt` receipt, or null. */
  readonly saved: PyObject | null;
}

/** `_finish_landing`'s other arguments. */
export interface FinishInput {
  /** The ledger repository the decision names. */
  readonly repo: string | null;
  /** `_landing_inputs`: the policy the decision fingerprints. */
  readonly inputs: JsonObject;
  readonly evidence: JsonObject;
  /** The action that passed, `land now...`. */
  readonly action: string;
  readonly attestation: JsonObject | null;
  /** Where `a._admission_path` keeps a one-call landing's admitted range. */
  readonly admission: Admission;
}

/** The finish's collaborators. */
export interface FinishPorts {
  readonly closing?: ClosingPorts;
  readonly queue: QueuePorts;
  readonly git: LocalGitPorts;
  readonly publish?: (path: string, receipt: string, validateEffect: () => void) => void;
  /** One-call landing's execution (`executeOneCall`). */
  readonly oneCall: OneCallPorts;
  /** `orch_landing.github_closing_issues(target, expected_head=..., expected_base_ref=...)`. */
  closingIssues(target: string, head: PyJson, baseRef: PyJson): readonly PyJson[];
  /** `recheck_ledger_before_execution(core, a, ledger)`: the hold it ends with, or null. */
  recheck(a: LandArgs, ledger: string): LandingStop | null;
  /** `advicePlan`: what `orch_worktrees.landing_advice` reads, before any effect. */
  advicePlan(a: LandArgs): AdvicePlan;
  /** `orch_worktrees.landing_advice(a, head)` from its plan. It runs after the merge, so it must
   * never defer. */
  landingAdvice(a: LandArgs, head: string, plan: AdvicePlan): string;
  /** `queue_receipt.queue_with_github(core, a, current, live, decision, attestation, land, ...)`. */
  queueGithub(
    ports: QueuePorts,
    a: LandArgs,
    current: PyObject,
    live: PyObject,
    decision: PyObject,
    attestation: PyJson,
    land: unknown,
    options: QueueOptions,
  ): string;
  /** `queue_receipt.queue_with_executable(core, a, current, live, saved, decision, ...)`; the live
   * range fed only the identity observer. */
  queueExecutable(
    ports: QueuePorts,
    a: LandArgs,
    current: PyObject,
    saved: PyJson,
    decision: PyObject,
    attestation: PyJson,
    options: QueueOptions,
  ): string;
}

/** What the finish computes before its `try`. */
export interface FinishPlan {
  readonly repoDir: string;
  /** `inputs.get("enqueue") is True`. */
  readonly useQueue: boolean;
  readonly policyBlob: string | null;
  /** The landing decision; a queued receipt sets its `decision` to "queued". */
  readonly decision: Map<string, PyJson>;
  /** `action.removeprefix("land now")`. */
  readonly suffix: string;
  readonly mergedCheck: PyJson;
  /** `inputs.get("merge_queue_checks") or "auto"`. */
  readonly regime: PyJson;
  /** `inputs["land"]`, undefined when the policy has none. */
  readonly land: Json | undefined;
  readonly attestation: PyJson;
  /** What a `--receipt` merge's worktree advice reads; null off the merge. */
  readonly advice: AdvicePlan | null;
}

/** `_fresh_receipt(core, a)` and `_status_command(core, a)`. */
export interface FinishCommands {
  readonly fresh: string;
  readonly status: string;
}
