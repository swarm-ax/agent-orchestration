// `--repo-name` naming another repository than the one a pull request's rows are kept under: before
// it reads the receipt, Python's identity admission holds the call for the conflicting project
// labels and writes nothing. Only a ledger whose rows of the item all agree is modelled.
import { dirname } from "node:path";

import { preference } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { skillFile } from "../skill-dir.ts";
import { shellQuote } from "./pycompat.ts";
import type { Accepted } from "./receipt-lookup.ts";
import {
  action,
  deferNow,
  type DispatchEnv,
  type DispatchResult,
  handled,
  transfersSet,
} from "./result.ts";
import { matchesRepoName } from "./shorthand-scope.ts";
import {
  CONTROLS,
  declaresRepo,
  dispatchSubjectOf,
  hasParentLink,
  PULL,
  PULL_URL,
  sameIdentity,
  type Subject,
} from "./verdict-subject.ts";

const NAME = pythonRegex(String.raw`^[a-z0-9_-][a-z0-9_.-]*\Z`);
const HISTORY = new Set<unknown>(["select-receipt", "select", "dispatch-check", "review-round"]);
// Flags that change the command Python prints, or what it reads before the hold.
const UNMODELLED = ["--final-review", "--base", "--head", "--repo-dir", "--ledger", "--catalog"];

type Row = Readonly<Record<string, unknown>>;

const signal = (row: Row): boolean =>
  row.event === "gate" ||
  row.event === "usage" ||
  row.event === "quota-sample" ||
  (row.event === "friction" && row.component === "skill:agent-orchestration");

/** Whether any string of a label or identity spells the number, or could once decoded. */
function mentions(value: unknown, names: Subject["names"]): boolean {
  if (typeof value === "string") return value.includes("%") || names(value);
  if (typeof value !== "object" || value === null) return false;
  return Object.values(value).some((item) => mentions(item, names));
}

function agrees(row: Row, subject: Subject): boolean {
  return (
    HISTORY.has(row.event) &&
    row.repo === subject.repo &&
    (row.ref === subject.ref || row.ref === cleanRef(subject.ref)) &&
    sameIdentity(row.ref_identity, subject.identity) &&
    !Object.hasOwn(row, "ref_shadow") &&
    !hasParentLink(row) &&
    !CONTROLS.some((field) => Boolean(row[field])) &&
    (row.blocking ?? false) === false &&
    row.linked_issues === undefined
  );
}

/** A name that is no spelling of the receipt's repository. Python lists a configured alias among
 * the verified projects, so none may be configured. */
function unrelated(name: string, { repo, aliases }: Subject): boolean {
  return NAME.test(name) && name !== repo.toLowerCase() && (aliases?.size ?? 0) === 0;
}

function otherProjectHold(
  ref: string,
  name: string,
  flags: ReadonlyMap<string, string | boolean>,
  { row, view, assets, assetsPath }: Accepted,
  env: DispatchEnv,
): DispatchResult | undefined {
  const { repo } = row;
  const vars = env.env ?? deferNow("no environment");
  if (
    UNMODELLED.some((flag) => flags.has(flag)) ||
    (PULL.exec(ref) === null && PULL_URL.exec(ref) === null) ||
    typeof repo !== "string" ||
    view.malformed !== 0 ||
    view.real !== `${dirname(assetsPath)}/ledger.jsonl` ||
    transfersSet(preference(assets, "review.repo_transfers")) ||
    preference(assets, "review.legacy_item_refs") !== undefined ||
    !declaresRepo(repo, env)
  )
    return undefined;
  const subject = dispatchSubjectOf(ref, repo, assets, env);
  // A label `_clean_ref` cut loses the number this scan finds rows by.
  if (!unrelated(name, subject) || (cleanRef(ref)?.length ?? 64) >= 64) return undefined;
  const foreign = view.entries.some(({ row: entry }) => {
    // A plan, or an implementation that a local plan reviewed, may answer before this hold.
    if (["identity-correction", "plan", "implementation"].includes(String(entry.event)))
      return true;
    const named = [entry.ref, entry.ref_identity, entry.linked_issues].some((value) =>
      mentions(value, subject.names),
    );
    return named && !signal(entry) && !agrees(entry, subject);
  });
  if (foreign || !sameIdentity(row.ref_identity, subject.identity)) return undefined;
  const catalog = `${dirname(skillFile("catalog.yaml", vars))}/scripts/../catalog.yaml`;
  const command =
    `orch.py review-round --cap --repo-dir . --repo-name "$CANONICAL_PROJECT" ` +
    `--ref ${shellQuote(ref)} --ledger ${shellQuote(view.real)} --catalog ${shellQuote(catalog)}`;
  return handled(3, [
    `verified projects: ${shellQuote(repo)}`,
    action(`hold review; name the canonical project and run ${command}`),
  ]);
}

export { shorthandScope } from "./shorthand-scope.ts";

/**
 * `--repo-name` against the receipt: a hold when it names another project, `undefined` to go on.
 *
 * Route table (only caller: `dispatch-check.ts` via `verdict-claim.ts`; sibling `shorthandScope`
 * callers: `verdict-claim.ts` with `byName`, `commands/plans/dispatch-selection.ts` without it):
 * - Matching `--repo-name` + non-final receipt (including `exact_shorthand`): answered natively
 *   after `requireNoLocalPlan` (plus `shorthandScope`/`requireNoPlanTransfer` for shorthand).
 * - Matching `--repo-name` + `--final-review`: defers unchanged (range retry / admission order).
 * - Mismatched `--repo-name`: `otherProjectHold` for modelled PRs; defers unchanged otherwise
 *   (and always defers for `exact_shorthand`).
 * - `--full` on `exact_shorthand`, `bareNumber`, missing receipt, non-ASCII `--repo-name`:
 *   defers unchanged with zero writes.
 */
export function namedRepository(
  ref: string,
  name: string | undefined,
  flags: ReadonlyMap<string, string | boolean>,
  accepted: Accepted,
  env: DispatchEnv,
): DispatchResult | undefined {
  const { row, assets } = accepted;
  // Python adds an unresolved-input advisory, naming the items the checkout could mean.
  if (row.exact_shorthand === true && flags.has("--full")) deferNow("a shorthand receipt");
  if (name === undefined) return undefined;
  // Python never read the marker `withBareNumber` adds, so it refuses this ref.
  if (accepted.bareNumber) deferNow("a shorthand receipt");
  if (matchesRepoName(name, row.repo, assets)) {
    // Non-final receipts (including exact shorthand) already passed requireNoLocalPlan on this
    // attempt, and shorthandScope still checks ledger rows and plan transfer. A final review can
    // retry its range before the receipt verdict, so it stays deferred here.
    if (flags.has("--final-review")) deferNow("Python's identity admission");
    return undefined;
  }
  if (row.exact_shorthand === true) deferNow("a shorthand receipt");
  return (
    otherProjectHold(ref, name, flags, accepted, env) ??
    deferNow("the receipt is for another repository")
  );
}
