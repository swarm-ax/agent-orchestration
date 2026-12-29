// What land-check reads from outside its decision core. B6 implements `LandingAdapter` over the forge;
// tests use fakes. Nothing behind these ports may decide a hold by itself.
import type { YamlValue } from "../../core/yaml.ts";
import type { Now } from "../../reviewer-selection/quota.ts";
import type { LandArgs } from "./command.ts";
import type { ForgeItem } from "./forge-item.ts";
import type { Aliases } from "./identity.ts";
import type { LandingStop } from "./stop.ts";

export type Json =
  | null
  | boolean
  | number
  | string
  | readonly Json[]
  | { readonly [key: string]: Json };
export type JsonObject = { readonly [key: string]: Json };

/**
 * Reads the JSON file at a path as Python's `json.load(open(os.path.expanduser(path), encoding="utf-8"))`
 * does. It throws `PyOSError` when the file cannot be read and `PyValueError` (or `JSON.parse`'s
 * `SyntaxError`) when it cannot be parsed, bytes that are not UTF-8 and a BOM included; callers catch
 * only these (`isReadError`), as Python's `except (OSError, ValueError)` does, and let any other error
 * through. It throws `Defer` when it cannot answer as Python would: a `~name` path needs the
 * password database, and the text may hold what `JSON.parse` reads unlike `json.loads`: `NaN` or an
 * infinity, a repeated key, an integer past 2**53, an integral number written with a fraction or an
 * exponent (a float to Python), or nesting deep enough for Python's RecursionError. `pyJsonLoads`
 * (`forge/py-json.ts`) reads the text as Python does.
 */
export type ReadJson = (path: string) => unknown;

/** A validated live range (`_landing_forge_call(a, "read")` after its shape checks). */
export type ForgeRange = {
  readonly repo: string;
  readonly target: string;
  readonly base: string;
  readonly base_ref: string;
  readonly head: string;
  /** Any JSON value: the live range check admits every draft value, and Python compares them with `==`. */
  readonly draft?: Json;
  readonly checks?: Json;
  readonly merge_queue?: boolean;
  readonly linked_issues?: readonly string[];
  readonly body?: string;
};

/** `LandingPreflight`'s item and live range: present only with `--adapter` or `--forge-state`. */
export type Prepared = { readonly item: ForgeItem; readonly state: ForgeRange };

/** D5: a merged PR under the keys of the review round land-check accepted at its head. */
export type MergedClosing = {
  readonly repo: string;
  readonly prRef: string;
  readonly base: string;
  readonly head: string;
  /** The receipt's canonical `linked_issues`. */
  readonly linkedIssues: readonly string[];
};

/** D5: records a merged PR's lineage; the note to print when it does not, and it never throws. */
export interface LineageRecorder {
  record(closing: MergedClosing): string | undefined;
}

/** The forge behind `--adapter`; B6 adds the effects (enqueue, merge) and their receipts. */
export interface LandingAdapter {
  /** The live range; with an attestation the trusted adapter verifies it. Throws `LandingError`. */
  read(target: string, attestation?: JsonObject): ForgeRange;
  /** `github_queue`: whether `branch` admits through a merge queue, null when detection fails. */
  queue(item: ForgeItem, branch: string): boolean | null;
  /** The `gh api graphql` command that retries the queue detection by hand. */
  queueRecovery(item: ForgeItem, branch: string): string;
}

/** `orch_identity_shadow_router` as land-check consults it; its observers are no-ops: Python
 * retires that layer. */
export interface IdentityRouter {
  /** `admission_hold(repo=...)`: the hold text; null or empty admits. */
  admissionHold(repo: string | null): string | null;
  /** `ensure_bundle()`: the snapshot's resolved project and whether an item is a `label_conflict`. */
  bundle(): { readonly resolvedProject: string | null; readonly labelConflict: boolean } | null;
}

/** An owner item of `preferences.review.legacy_item_refs` and its validated association row. */
export type LegacyOwner = {
  readonly item: ForgeItem;
  readonly row: { readonly repo: string; readonly ref: string };
};

/** The checkout, ledger and policy reads of `_landing_policy_body`; each mirrors the named Python call. */
export interface PolicyFacts {
  readonly router: IdentityRouter;
  /** `get_now(--now)`. */
  now(): Now;
  checkoutRef(ref: string): string;
  /** `_project_options(repo_dir).get("Repo-name")`; null when absent or unreadable. */
  projectRepoName(): string | null;
  /** `git rev-parse --is-inside-work-tree` exited 0 and printed `true`. */
  isWorkTree(): boolean;
  /** `_log_repo(None, aliases, repo_dir)`. */
  logRepo(aliases: Aliases): string | null;
  /** `checkout_identity(..., include_inferred=True)`: the declared names and the inferred ones. */
  checkoutIdentity(
    baseTip: string | null,
    aliases: Aliases,
  ): { readonly names: readonly string[]; readonly inferred: readonly string[] };
  /** The repository keys `ref_rows` adds for `ref`; null when the ledger is unreadable. */
  ledgerRepos(ref: string, strict: boolean, signal: string): readonly string[] | null;
  /** `_review_options(assets, policy)`, or `_review_options({}, {})` with `defaults`. */
  reviewOptions(defaults: boolean): JsonObject;
  /** `_legacy_item_refs(value)`: the owners in order, null when it rejects the value. */
  legacyItemRefs(value: YamlValue): readonly LegacyOwner[] | null;
  /** `_landing_high_risk`; throws `LandingError`. */
  highRisk(): boolean;
}

/** `orch_gate_target.Target` (X2): what Git says about the target branch; `policy` is `json.loads(effective)`. */
export type Target = {
  readonly receiptLocalTip?: string | null;
  readonly remote: string | null;
  readonly head: string | null;
  readonly base: string | null;
  readonly branch: string | null;
  readonly tip: string | null;
  readonly fresh: boolean;
  readonly policy: JsonObject;
  readonly error: string;
  readonly warnings: readonly string[];
  readonly reason: string;
  readonly fix: string;
  readonly setup: string;
  readonly kind: string;
  readonly moved: boolean;
  readonly adapter: boolean;
  readonly resolve: string;
  readonly ask: string;
  /** `json.loads(cap_policy)`. */
  readonly capPolicy: JsonObject;
  readonly skillHold: string | null;
  readonly rangeError: string;
  readonly timedOut: boolean;
};

/** `_load_repo_policy(root, check_fs=False, decode_errors="strict", base_tip=tip)` and its `diagnostics`. */
export type TipPolicy = {
  readonly errors: readonly string[];
  /** The `invalid_fields` set. */
  readonly invalidFields: readonly string[];
  /** `source_rel`; null when the key is absent. */
  readonly sourceRel: string | null;
  /** The raw bullet values. */
  readonly fields: Readonly<Record<string, string>>;
  /** JSON values; like `ReadJson`, the reader defers on a value `JSON.parse` would read otherwise. */
  readonly parsed: JsonObject;
  /** `diagnostics(core, root, loaded)`: the compatibility warnings and the skill hold. */
  readonly warnings: readonly string[];
  readonly skillHold: string | null;
};

/** What the X2 fact reader reads besides Git; each mirrors the named Python call. */
export type TargetPorts = {
  /**
   * The stdout of `git ls-remote --symref -- R HEAD` (network, 5 s, no prompt); null when it fails or
   * its output is not UTF-8 (Python's `except (OSError, SubprocessError, UnicodeError)`).
   */
  readonly lsRemote: (remote: string) => string | null;
  /** The tip's policy; null for the reader's ValueError (a missing tree or file). Throws `LandingTimeout`. */
  readonly tipPolicy: (tip: string) => TipPolicy | null;
  /** `_read_json(os.path.expanduser(path))`, the `--forge-state` file. */
  readonly readState: ReadJson;
  /** `_checkout_forge_remotes(root, repo, "\n".join(names))`: the remotes whose fetch URL names `repo`. */
  readonly forgeRemotes: (repo: string, names: readonly string[]) => readonly string[];
};

/** `orch_gate_target` as land-check uses it (X2 implements it). */
export interface TargetReader {
  /** `gather(a, repo_dir, view, state=...)`: never throws but `LandingTimeout`. */
  gather(a: LandArgs, state: ForgeRange | null): Target;
  /** `admit`: a hold, or undefined to admit; its ValueErrors are `LandingError`s; it prints its own lines. */
  admit(a: LandArgs, target: Target, replay: LandArgs): LandingStop | undefined;
}

/** The reads of `_landing_inputs` and `_prepare_landing`; each mirrors the named Python call. */
export interface PreflightFacts {
  readonly target: TargetReader;
  /** `reconcile_merged_github_receipt` (B6): a stop, or null to continue. */
  reconcileMergedReceipt(a: LandArgs): LandingStop | null;
  /** The rest of `_prepare_landing` after P9 (B6): the namespace with the live range and the preflight. */
  prepare(
    a: LandArgs,
    oneCall: boolean,
    saved: JsonObject | null,
  ): { readonly a: LandArgs; readonly prepared: Prepared };
  /** `_report_landing_forge_ci(state, gate.path)` (B6): advisory lines only. */
  reportForgeCi(state: ForgeRange): void;
  /** `orch_landing_once.missing_target`: the recovery for a one-call landing without `--target`. */
  missingTarget(a: LandArgs): string;
  /** `os.path.realpath(os.path.expanduser(path))`. */
  realpath(path: string): string;
  /** `report_compatibility(repo_dir, gate=True)`: the warnings it prints and the hold it returns. */
  checkoutCompatibility(): { readonly warnings: readonly string[]; readonly hold: string | null };
  /** `_review_options(view, policy)`. */
  reviewOptions(policy: JsonObject): JsonObject;
  /** `_load_repo_policy(repo_dir, check_fs=False, decode_errors="strict", base_tip=tip)["parsed"]`. */
  identityPolicy(tip: string | null): JsonObject;
}

/** `gate.defer_reminder(producer, prefix)`: the gate driver prints what `produce` returns once it decides. */
export type Reminder = {
  readonly prefix: string;
  readonly produce: () => string | readonly string[] | null;
};

/** `_merged_result_check` (B6 runs it); it prints its own `merged-result:` and warning lines. */
export interface MergedResultCheck {
  /** Whether the configured check passed on the merged tree of `tip` and `head`. */
  run(input: {
    readonly root: string;
    readonly tip: string;
    readonly head: string;
    readonly command: readonly string[];
    readonly env: readonly string[];
    readonly deadline: number | null;
  }): boolean;
}
