// What the F11 queue receipts and the F12/F13 status reads call that other #617 slices port: the
// forge call (B6e), the live range checks of `orch_landing_base` (B6f2), the effect guard (B7), the
// checkout's forge remotes, the worktree advice (worktree-advice.ts) and the checkout lookup.
import type { LandArgs } from "../command.ts";
import type { ForgeItem } from "../forge-item.ts";
import type { ForgeCallOptions } from "./adapter-call.ts";
import type { PathContext } from "./markers.ts";
import type { PyJson, PyObject } from "./py-json.ts";
import type { Out } from "./queue-text.ts";
import type { ClosingPorts } from "./receipt-closing.ts";
import type { Locks, StateFiles } from "./state-files.ts";
import type { AdvicePlan } from "./worktree-advice.ts";

/** What `orch_landing_base.is_base_invariant` is asked before the enqueue mutation. */
export interface BaseCheck {
  readonly repoDir: string;
  readonly oldTip: PyJson;
  readonly newTip: PyJson;
  readonly head: PyJson;
  readonly reviewedBase: PyJson;
  readonly expectedPolicyBlob: PyJson;
  readonly livePolicyBlob: PyJson;
  readonly item: ForgeItem | undefined;
  readonly adapter: PyJson;
}

/** What `verify_live_range(..., use_queue=True, retry_exc=LandingRetry)` is asked. */
export interface RangeCheck {
  readonly reviewedBase: PyJson;
  readonly mergedResultCheck: PyJson;
  readonly adapter: PyJson;
  readonly item: ForgeItem | undefined;
  readonly expectedPolicyBlob: PyJson;
}

/** The queue receipts' collaborators; the identity observers are no-ops: Python retires them. */
export interface QueuePorts {
  readonly files: StateFiles;
  readonly locks: Locks;
  readonly context: PathContext;
  readonly out: Out;
  /** `core._landing_forge_call(a, operation, current, **options)`. */
  readonly forge: (
    operation: string,
    current: PyObject | null,
    options?: ForgeCallOptions,
  ) => PyJson;
  /** `core._default_repo_dir(directory)`. */
  readonly repoDir: (directory: string) => string;
  readonly isBaseInvariant: (check: BaseCheck) => readonly [boolean, string];
  readonly verifyLiveRange: (
    repoDir: string,
    current: PyObject,
    live: PyJson,
    check: RangeCheck,
  ) => PyObject;
  /** `orch_identity_admission.validate_effect(live=live)`; null is the call without `live`. */
  readonly validateEffect: (live: PyObject | null) => void;
  /** Records why the port held where it could not decide past an effect. */
  readonly declared?: (reason: string) => void;
}

/** The keyword arguments both queue functions take. */
export interface QueueOptions {
  readonly regime?: string;
  readonly mergedResultCheck?: PyJson;
  readonly reviewedBase?: PyJson;
  readonly repoDir?: string | null;
  readonly expectedPolicyBlob?: PyJson;
  readonly beforeMutate?: (() => void) | undefined;
}

/** `queue_status` and `reconcile_merged_github_receipt`; the identity observers are no-ops: Python
 * retires them. */
export interface StatusPorts {
  readonly files: StateFiles;
  readonly locks: Locks;
  readonly context: PathContext;
  readonly out: Out;
  /** `core._landing_forge_call(a, "status", current)`, for the namespace as the caller changed it. */
  readonly forge: (a: LandArgs, current: PyObject) => PyJson;
  /** `core._default_repo_dir(directory)`. */
  readonly repoDir: (directory: string) => string;
  /** `core._checkout_has_forge_repo(root, repo)`. */
  readonly hasForgeRepo: (root: string, repo: string) => boolean;
  /** `advicePlan`: what `orch_worktrees.landing_advice` reads, before the status call. */
  readonly advicePlan: (a: LandArgs) => AdvicePlan;
  /** `orch_worktrees.landing_advice(a, head)` from its plan; it never defers. */
  readonly landingAdvice: (a: LandArgs, head: string, plan: AdvicePlan) => string;
  /** D5: the review ledger and the lineage recorder. */
  readonly closing: ClosingPorts;
}
