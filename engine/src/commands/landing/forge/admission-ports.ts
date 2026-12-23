// What one-call landing's admission (`orch_landing_once`, F15.1-F15.11 and F15.21) calls that other
// #617 slices port: the forge call (B6e), GitHub's landing state (B6b), the closing references, the
// effect guard (B7), the review fix command (X1, a local port until it lands) and the state files.
import type { LandArgs } from "../command.ts";
import type { ForgeCallOptions } from "./adapter-call.ts";
import type { LandingState, LandingStateOptions } from "./landing-state.ts";
import type { PathContext } from "./markers.ts";
import type { PyJson, PyObject } from "./py-json.ts";
import type { Out } from "./queue-text.ts";
import type { StateFiles } from "./state-files.ts";

export interface AdmissionPorts {
  /** The admission file's `_read_json` and `_atomic_text`, and `_validate_adapter`'s realpath. */
  readonly files: StateFiles;
  readonly context: PathContext;
  readonly out: Out;
  /** `core._landing_preflight._landing_forge_call(core, a, operation, current, **options)`. */
  readonly forge: (
    a: LandArgs,
    operation: string,
    current: PyObject | null,
    options?: ForgeCallOptions,
  ) => PyJson;
  /** `core._default_repo_dir(directory)`. */
  readonly repoDir: (directory: string) => string;
  /** `orch_identity_admission.validate_effect(core, live=live)`. */
  readonly validateEffect: (live: PyObject) => void;
  /** `orch_landing.github_landing_state(target, retry_removed=..., deadline=..., ...)`. */
  readonly landingState: (target: string, options: LandingStateOptions) => LandingState;
  /** `orch_landing.github_closing_issues(target, expected_head=..., expected_base_ref=...)`. */
  readonly closingIssues: (target: string, head: PyJson, baseRef: PyJson) => readonly PyJson[];
  /** `core._review_fix_command(a, repo_dir, repo, ref, base, head)`. */
  readonly reviewFix: (
    a: LandArgs,
    repoDir: string,
    repo: unknown,
    ref: unknown,
    base: unknown,
    head: unknown,
  ) => string;
}

/** Where one-call landing keeps its admission: `a._admission_path` is `admissionPath(raw,
 * ledgerRealpath)`, keyed by the target `_landing_inputs` saw, and `receipt_preflight` reads it. */
export interface Admission {
  readonly ledgerRealpath: string;
  readonly raw: LandArgs;
}

/** The deadline and reviewed range `_github_landing_state` and `_adapter_admission` take. */
export interface AdmissionOptions {
  readonly reviewed?: PyObject | null;
  readonly timeout?: number | undefined;
  readonly deadline?: number | undefined;
}

/** What `confirm_reviewed_status` reads of the preflight, the policy and the review approval. */
export interface ReviewedStatus {
  /** `preflight.prepared.state`. */
  readonly current: PyObject;
  readonly repoDir: string;
  readonly required: PyJson;
  readonly repo: unknown;
  readonly ref: unknown;
  /** `approval.qualifying`: the qualifying review round, or a falsy value. */
  readonly qualifying: PyJson;
  /** `approval.ready`: the ready review rows. */
  readonly ready: readonly PyJson[];
}
