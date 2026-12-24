// The ledger key a `log --ref` row is filed under and the identity it is stamped with.
import { text, type Flags } from "../../commands-ledger/argv.ts";
import { forgeRepoIdentity, parseForgeItem } from "../landing/forge-item.ts";
import { deferNow } from "../shared/result.ts";
import {
  inheritedIdentity,
  portedRef,
  priorAttempts,
  refIdentity,
  unverified,
  type Attempt,
} from "./attempt.ts";
import type { LedgerMutationEnv } from "./common.ts";
import {
  cleanLabel,
  fetchedRepositories,
  forgeIdentity,
  forgeRef,
  type ForgeRef,
} from "./forge-ref.ts";

export type { Attempt, Row, Seen } from "./attempt.ts";

/** `HANDBACK_OUTCOMES`. */
const HANDBACK: readonly unknown[] = ["incomplete", "blocked-design"];

/** The forge item a `complete` or `friction` names; any other `--ref` not ported defers. */
export function refForm(flags: Flags, event: string, ref: string): ForgeRef | undefined {
  const forge = event === "complete" || event === "friction" ? forgeRef(ref) : undefined;
  const blank = event === "friction" && ref.trim() === "";
  if (flags.has("--ref") && forge === undefined && !portedRef(ref) && !blank)
    deferNow("--ref needs Python");
  return forge;
}

/** The ledger key of the row, and the identity Python stamps: its own, or its select's. */
export type Item = { ref: string; own: object; inherited: object };

const plainItem = (repo: string, ref: string): Item => ({
  ref,
  own: refIdentity(repo, ref),
  inherited: inheritedIdentity(repo, ref),
});

/** The ledger keys `_log_attempt_inputs` tries: the label, `--ref` as typed (with `--repo`), the legacy one. */
export type Keys = { label: string; exact: string; legacy: string };

export function attemptFor(
  real: string,
  repo: string,
  { label, exact, legacy }: Keys,
  role: string,
  repoKey: (name: string) => string,
): { ref: string; attempt: Attempt } {
  const read = priorAttempts(real, repo, [label, exact, legacy], role, repoKey);
  const typed = read(exact);
  if (exact !== label && typed.select !== undefined) return { ref: exact, attempt: typed };
  const attempt = read(label);
  if (attempt.select !== undefined || legacy === label) return { ref: label, attempt };
  const prior = read(legacy);
  const done = prior.complete?.row;
  const open = done === undefined || !done.has("outcome") || HANDBACK.includes(done.get("outcome"));
  return prior.select !== undefined && open
    ? { ref: legacy, attempt: prior }
    : { ref: label, attempt };
}

/**
 * A forge `--ref`: a complete keeps `HOST/PATH#N` as typed when a fetch remote names that
 * repository (`_review_checkout_ref`), and every other label is cleaned.
 */
function forgeItem(
  forge: ForgeRef,
  env: LedgerMutationEnv,
  flags: Flags,
): { item: Item; keys: Keys } {
  const fetched = fetchedRepositories(env);
  const kept = parseForgeItem(forge.ref);
  const label =
    kept !== undefined && fetched.has(forgeRepoIdentity(kept.repo))
      ? forge.ref
      : cleanLabel(forge.ref);
  const named = text(flags, "--repo") !== "";
  return {
    item: {
      ref: label,
      own: forgeIdentity(forge, fetched, named),
      // `inherited_ref` of a forge label proves nothing.
      inherited: unverified(""),
    },
    keys: { label, exact: named ? forge.ref : label, legacy: cleanLabel(label) },
  };
}

/** The key and identities of the row's `--ref`, before the ledger is read. */
export function itemOf(
  forge: ForgeRef | undefined,
  env: LedgerMutationEnv,
  flags: Flags,
  repo: string,
  ref: string,
): { item: Item; keys: Keys } {
  return forge === undefined
    ? { item: plainItem(repo, ref), keys: { label: ref, exact: ref, legacy: ref } }
    : forgeItem(forge, env, flags);
}
