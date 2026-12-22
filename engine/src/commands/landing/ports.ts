// What land-check reads from outside its decision core. B6 implements `LandingAdapter` over the forge;
// tests use fakes. Nothing behind these ports may decide a hold by itself.
import type { ForgeItem } from "./forge-item.ts";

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
