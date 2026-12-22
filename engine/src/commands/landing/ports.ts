// What land-check reads from outside its decision core. B6 implements `LandingAdapter` over the forge;
// tests use fakes. Nothing behind these ports may decide a hold by itself.
import type { YamlValue } from "../../core/yaml.ts";
import type { ForgeItem } from "./forge-item.ts";
import type { Aliases } from "./identity.ts";

export type Json =
  | null
  | boolean
  | number
  | string
  | readonly Json[]
  | { readonly [key: string]: Json };
export type JsonObject = { readonly [key: string]: Json };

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

/** The forge behind `--adapter`; B6 adds the effects (enqueue, merge) and their receipts. */
export interface LandingAdapter {
  /** The live range; with an attestation the trusted adapter verifies it. Throws `LandingError`. */
  read(target: string, attestation?: JsonObject): ForgeRange;
  /** `github_queue`: whether `branch` admits through a merge queue, null when detection fails. */
  queue(item: ForgeItem, branch: string): boolean | null;
  /** The `gh api graphql` command that retries the queue detection by hand. */
  queueRecovery(item: ForgeItem, branch: string): string;
}

/** `orch_identity_shadow_router` as land-check consults it; its observers are no-ops until B7. */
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
  now(): Date;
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
  ledgerRepos(ref: string, strict: boolean): readonly string[] | null;
  /** `_review_options(assets, policy)`, or `_review_options({}, {})` with `defaults`. */
  reviewOptions(defaults: boolean): JsonObject;
  /** `_legacy_item_refs(value)`: the owners in order, null when it rejects the value. */
  legacyItemRefs(value: YamlValue): readonly LegacyOwner[] | null;
  /** `_landing_high_risk`; throws `LandingError`. */
  highRisk(): boolean;
}
