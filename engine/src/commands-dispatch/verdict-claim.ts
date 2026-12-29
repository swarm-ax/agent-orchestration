// The ref forms Python reads through its claim rules, as `dispatch-check` meets them on a receipt:
// `owner/repo#N` and an issue URL name the item a fetch remote proves, `PR-N` names none. Only a
// ledger where no other spelling of the number could count is modelled.
import { repoAliases } from "../commands/landing/identity.ts";
import { PR_DASH, resolveScopeInput } from "../commands/review/scope-ref.ts";
import { preference } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import type { Accepted } from "./receipt-lookup.ts";
import {
  action,
  deferNow,
  type DispatchEnv,
  type DispatchResult,
  handled,
  withoutPython,
} from "./result.ts";
import { matchesRepoName, shorthandScope } from "./shorthand-scope.ts";
import { unprovenForeignPull } from "./verdict-foreign.ts";
import {
  canonicalRepo,
  numbered,
  sameIdentity,
  suffixedSubject,
  type Subject,
} from "./verdict-subject.ts";

// The spellings of a proven claim. `github.com/o/r#N` and a pull URL have their own reader.
const CLAIMED = pythonRegex(
  String.raw`^(?:[a-z0-9-]+/[a-z0-9_.-]+#|https://github\.com/[a-z0-9-]+/[a-z0-9_.-]+/issues/)([1-9][0-9]{0,8})\Z`,
);
const GIT_SUFFIX = pythonRegex(String.raw`\.git(?:#|/issues/)`);

type Row = Readonly<Record<string, unknown>>;

/** A label `_clean_ref` may have cut: rows without an identity then lose the number Python still
 * reads them by. */
const cut = (ref: string): boolean => (cleanRef(ref)?.length ?? 64) >= 64;

/** What no claim form is modelled beside: related legacy labels, and rows another item's history
 * was corrected onto. */
function unsettled({ assets, view }: Accepted): boolean {
  return (
    preference(assets, "review.legacy_item_refs") !== undefined ||
    view.malformed !== 0 ||
    (!withoutPython() && view.entries.some(({ row }) => row.event === "identity-correction"))
  );
}

/** The subject of a receipt whose `owner/repo#N` or issue URL a remote proves. Every row that
 * spells the number must be of this exact ref and identity, or the call defers. */
function claimSubject(
  ref: string,
  repo: string,
  accepted: Accepted,
  env: DispatchEnv,
): Subject | undefined {
  const number = CLAIMED.exec(ref)?.[1];
  if (number === undefined || cut(ref) || GIT_SUFFIX.test(ref) || env.env === undefined)
    return undefined;
  const aliases = repoAliases(accepted.assets);
  if (!canonicalRepo(repo, aliases) || unsettled(accepted)) return undefined;
  const found = resolveScopeInput(repo, ref, { cwd: env.cwd, env: env.env });
  if (found === undefined || !found.verified || found.identity.authority !== "github.com")
    return undefined;
  const { identity } = found;
  if (!sameIdentity(accepted.row.ref_identity, identity)) return undefined;
  return {
    ref,
    repo,
    aliases,
    identity,
    conservative: true,
    names: numbered(number),
    elsewhere: () => undefined,
  };
}

/** The subject of a ref that names more than a plain label: a suffixed item, or a proven claim. */
export function statedSubject(
  ref: string,
  repo: string,
  accepted: Accepted,
  env: DispatchEnv,
  unclaimable: boolean,
): Subject | undefined {
  return (
    suffixedSubject(ref, repo, accepted, env) ??
    (unclaimable ? undefined : claimSubject(ref, repo, accepted, env))
  );
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(strings);
}

/** Python never matches a `PR-N` receipt to its own ref, so it refuses before it reads the
 * observation. Modelled where no other row could hold the call first. */
function claimRefusal(
  ref: string,
  accepted: Accepted,
  flags: ReadonlyMap<string, string | boolean>,
): DispatchResult | undefined {
  const { row, view } = accepted;
  const { repo, run_id: run } = row;
  if (
    !PR_DASH.test(ref) ||
    cut(ref) ||
    ["--full", "--final-review", "--repo-name"].some((name) => flags.has(name)) ||
    typeof repo !== "string" ||
    !canonicalRepo(repo, repoAliases(accepted.assets)) ||
    row.ref !== cleanRef(ref) ||
    row.exact_shorthand === true ||
    row.ref_shadow !== undefined ||
    (row.base ?? null) !== null ||
    (row.head ?? null) !== null ||
    accepted.selectCount !== 0 ||
    unsettled(accepted) ||
    !sameIdentity(row.ref_identity, {
      version: 1,
      kind: "local",
      namespace: repo,
      local_id: ref,
      external: "unverified",
    })
  )
    return undefined;
  const names = numbered(ref.slice(3));
  const related = view.entries.some(({ row: other }: { row: Row }) => {
    if (other.event === "select-receipt" && other.run_id === run && other.ref === row.ref)
      return false;
    const labels = [...strings(other.ref), ...strings(other.ref_identity)];
    return labels.some((label) => label.includes("%") || names(label));
  });
  return related ? undefined : handled(1, [action("pass the same --ref used for select")]);
}

/** `--repo-name` on a receipt: only the repository the receipt names is modelled. */
export function requireRepoName(repoName: string | undefined, accepted: Accepted): void {
  if (repoName === undefined) return;
  if (accepted.row.exact_shorthand === true) deferNow("a shorthand receipt");
  if (!matchesRepoName(repoName, accepted.row.repo, accepted.assets))
    deferNow("the receipt is for another repository");
}

function refusedRef(
  ref: string,
  found: Accepted,
  checkout: DispatchEnv,
  repoDir: boolean,
): DispatchResult | undefined {
  // `--repo-dir` names the checkout whose remotes would prove the ref.
  const proving = repoDir ? { ...checkout, cwd: checkout.repoRoot } : checkout;
  const unproven = unprovenForeignPull(ref, found, proving);
  if (unproven !== undefined) return unproven;
  const scoped = shorthandScope(ref, found, checkout, repoDir);
  if (scoped.status === "defer") deferNow(scoped.reason);
  return scoped.status === "refuse" ? handled(1, [action(scoped.message)]) : undefined;
}

/** The claim and ref refusals Python gives a receipt outside a final review. */
export function plainRefusal(
  ref: string,
  accepted: Accepted,
  flags: ReadonlyMap<string, string | boolean>,
  checkout: DispatchEnv,
): DispatchResult | undefined {
  return (
    claimRefusal(ref, accepted, flags) ??
    refusedRef(ref, accepted, checkout, flags.has("--repo-dir"))
  );
}
