// #617 P4a: the ref review-round records, `_review_checkout_ref` (orch_forge), whose `input_remote`
// asks the checkout's fetch remotes for the forge item's repository.
import { splitLines, strip } from "../../core/yaml.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { parseForgeItem } from "../landing/forge-item.ts";
import { checkoutForgeRemotes } from "../landing/forge/remotes.ts";
import type { Git } from "./refs.ts";

/** `_checkout_has_forge_repo(root, repo)`: a fetch remote of the checkout names `repo`, whose
 *  `_forge_repo_identity` `checkoutForgeRemotes` takes. */
export function hasForgeRemote(git: Git, repo: string): boolean {
  const listing = git(["remote"]);
  if (listing.code !== 0) return false;
  return splitLines(listing.text).some(
    (name) => checkoutForgeRemotes(git, repo, [name]).length > 0,
  );
}

/** `_review_checkout_ref(core, root, ref)` over the checkout's `git`. */
export function reviewCheckoutRef(git: Git, ref: string): string {
  const label = strip(ref);
  const item = parseForgeItem(label);
  if (item !== undefined && hasForgeRemote(git, item.repo)) return label;
  // A dotted first segment can be a historical namespace. Only forge refs verified by Git are kept.
  // _clean_ref uses "item" even for a blank label. Ledger joins treat blanks as missing.
  return cleanRef(label) ?? "item";
}
