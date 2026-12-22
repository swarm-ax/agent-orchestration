// What the F11 queue receipts call that other #617 slices port: the forge call (B6e), the live
// range checks of `orch_landing_base` (B6f2), the effect guard (B7) and the checkout lookup.
import type { ForgeItem } from "../forge-item.ts";
import type { ForgeCallOptions } from "./adapter-call.ts";
import type { PathContext } from "./markers.ts";
import type { PyJson, PyObject } from "./py-json.ts";
import type { Out } from "./queue-text.ts";
import type { Locks, StateFiles } from "./state-files.ts";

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

/** The queue receipts' collaborators; the identity observers are no-ops until B7. */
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
  /** `orch_identity_admission.validate_effect(live=live)`. */
  readonly validateEffect: (live: PyObject) => void;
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
