// The ledger key a `log --ref` row is filed under and the identity it is stamped with.
import { text, type Flags } from "../../commands-ledger/argv.ts";
import { forgeRepoIdentity, parseForgeItem } from "../landing/forge-item.ts";
import { deferNow } from "../shared/result.ts";
import {
  inheritedIdentity,
  portedRef,
  priorAttempts,
  plainLabel,
  refIdentity,
  unverified,
  type Attempt,
} from "./attempt.ts";
import { sealParts, type LedgerMutationEnv } from "./common.ts";
import {
  cleanLabel,
  fetchedRepositories,
  forgeIdentity,
  forgeRef,
  type ForgeRef,
} from "./forge-ref.ts";
import type { Where } from "./log-repo.ts";
import { rowLine } from "./note.ts";

export type { Attempt, Row, Seen } from "./attempt.ts";
export { safeRef } from "./attempt.ts";
export { forgeRef } from "./forge-ref.ts";

/** `HANDBACK_OUTCOMES`. */
const HANDBACK: readonly unknown[] = ["incomplete", "blocked-design"];

/** The forge item a `complete` or `friction` names; any other `--ref` not ported defers. */
export function refForm(flags: Flags, event: string, ref: string): ForgeRef | undefined {
  const revertNamed = event === "revert" && flags.has("--repo");
  const forge =
    event === "complete" || event === "friction" || revertNamed ? forgeRef(ref) : undefined;
  const blank = event === "friction" && ref.trim() === "";
  // A revert keeps the narrow set.
  const label = (event !== "revert" || revertNamed) && plainLabel(ref, cleanLabel(ref));
  if (flags.has("--ref") && forge === undefined && !portedRef(ref) && !label && !blank)
    deferNow("--ref needs Python");
  return forge;
}

/**
 * The ledger key of the row, and the identity Python stamps: its own, or the one it derives for a
 * select stored under `ref` with none.
 */
export type Item = { ref: string; own: object; inherited: (ref: string) => object };

/** A numbered or safe ref is its own clean label; a plain label is filed under another spelling. */
function plainItem(repo: string, ref: string, flags: Flags): { item: Item; keys: Keys } {
  const label = portedRef(ref) ? ref : cleanLabel(ref);
  const named = text(flags, "--repo") !== "";
  return {
    item: {
      ref: label,
      own: refIdentity(repo, ref),
      inherited: (stored) => inheritedIdentity(repo, stored),
    },
    keys: { label, exact: named ? ref : label, legacy: label },
  };
}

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
  checkout: Where,
  input: Where,
  flags: Flags,
): { item: Item; keys: Keys } {
  const fetched = fetchedRepositories(checkout);
  const kept = parseForgeItem(forge.ref);
  const label =
    kept !== undefined && fetched.has(forgeRepoIdentity(kept.repo))
      ? forge.ref
      : cleanLabel(forge.ref);
  const named = text(flags, "--repo") !== "";
  const explicit = flags.has("--repo-dir");
  return {
    item: {
      ref: label,
      own: forgeIdentity(
        forge,
        explicit ? fetchedRepositories(input) : fetched,
        named && !explicit,
      ),
      // `inherited_ref` of a forge label proves nothing.
      inherited: () => unverified(""),
    },
    keys: { label, exact: named ? forge.ref : label, legacy: cleanLabel(label) },
  };
}

/** The key and identities of the row's `--ref`, before the ledger is read. */
export function itemOf(
  forge: ForgeRef | undefined,
  checkout: Where,
  input: Where,
  flags: Flags,
  repo: string,
  ref: string,
): { item: Item; keys: Keys } {
  return forge === undefined
    ? plainItem(repo, ref, flags)
    : forgeItem(forge, checkout, input, flags);
}

type FailureSignal = { signature: string; line: (host: string) => string };

/** The skill friction row Python appends in the same write as the failed attempt. */
export function failureSignal(
  flags: Flags,
  env: LedgerMutationEnv,
  ts: string,
  repo: string,
  ref: string,
): FailureSignal | undefined {
  const stage = text(flags, "--failure-stage");
  if (stage === "") return undefined;
  const signature = `failure:${stage}:${text(flags, "--failure-class") || "unknown"}`;
  const seal = sealParts(env);
  return {
    signature,
    line: (host) =>
      rowLine({
        event: "friction",
        signature,
        source: "log",
        ts,
        repo: repo || "unknown",
        ref: ref === "" ? "log" : cleanLabel(ref) || "item",
        category: "unknown",
        severity: "P3",
        component: "skill:agent-orchestration",
        note: signature,
        host_id: host,
        idempotency_key: seal.key,
        skill_version: seal.version,
      }),
  };
}
