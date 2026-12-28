// The holds of a reviewer dispatch: a pending `dispatch-check`, and the review cap of `dispatch_hold`
// (orch_review_cap.py) with the `max_rounds` and `round_counting` of `_review_options`.
import { existsSync, readFileSync, realpathSync } from "node:fs";

import { pyJsonLoads, type PyJson, type PyObject } from "../commands/landing/forge/py-json.ts";
import { gateLabel, gateRepoLabel, validEntry } from "../commands/ledger/gate-rows.ts";
import { ordinaryBudget } from "../commands/review/outcome.ts";
import { reviewRows, type RoundsInput } from "../commands/review/review-rows.ts";
import { readPolicy } from "../commands/selection/io.ts";
import { dispatchPolicyField, parseField } from "../commands/selection/policy-fields.ts";
import { loadPolicy, preference, type PolicyRead, type YamlMap } from "../core/entry.ts";
import { deferNow, type DispatchEnv } from "./result.ts";
import type { Subject } from "./verdict-subject.ts";

const positive = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : undefined;

export type BudgetOptions = ReturnType<typeof budgetOptions>;

/** Select supplies its own journal reader and uses the selection grammar. */
export function budgetOptions(
  assets: YamlMap,
  env: DispatchEnv,
  project = true,
  read?: PolicyRead,
): { max_rounds: number; round_counting: "patch" | "review"; on_cap: unknown } {
  const field = read === undefined ? dispatchPolicyField : parseField;
  const check = (key: string, value: string) => field(key, value, env.repoRoot).errors;
  const policy =
    read === undefined
      ? readPolicy(env.repoRoot, check, false)
      : loadPolicy(env.repoRoot, read, check);
  if (policy.errors.length > 0) deferNow("repository policy needs Python");
  const written = policy.fields.get("Review-options");
  const review: unknown = written === undefined || !project ? {} : JSON.parse(written);
  const own = (key: string): unknown => Object.getOwnPropertyDescriptor(review, key)?.value;
  const rounds = own("max_rounds") ?? preference(assets, "review.max_rounds") ?? 3;
  const counting = own("round_counting") ?? preference(assets, "review.round_counting") ?? "patch";
  if (counting !== "patch" && counting !== "review") return deferNow("round counting");
  const onCap = own("on_cap") ?? preference(assets, "review.on_cap") ?? "final-review";
  const max = positive(rounds) ?? deferNow("round cap");
  return { max_rounds: max, round_counting: counting, on_cap: onCap };
}

/** The ledger rows that prove adjudicated rounds. */
export type History = RoundsInput["history"];

/** Whether these rounds of one ref use up its review cap. */
export function capped(
  rounds: readonly PyObject[],
  subject: { repo: string; ref: string },
  options: BudgetOptions,
  history?: History,
): boolean {
  return ordinaryBudget(budgetHistory(rounds, subject, history), options).capped;
}

/**
 * Reconcile repeated runs before locating the receipt that exhausted the budget. Only reviewer
 * `select` gives `history`; for any other caller an adjudicated round defers.
 */
export function budgetHistory(
  rounds: readonly PyObject[],
  { repo, ref }: { repo: string; ref: string },
  history?: History,
): readonly import("../commands/review/projection.ts").Row[] {
  // `history` groups the rounds of one pull request under one key; this pass keys them as written.
  if (new Set(rounds.map((row) => row.get("ref"))).size > 1) deferNow("two spellings of the ref");
  const found = reviewRows([...rounds.entries()], {
    repo,
    ref,
    event: "review-round",
    names: new Set([repo]),
    aliases: new Map(),
    history,
    // Every row is of this pull request already, under either spelling of its ref.
    shadowMatch: () => true,
  });
  if (found.kind !== "rows") return deferNow("a malformed review round");
  return found.rows;
}

/** Defers unless Python would let one more reviewer dispatch after these rounds of one ref. */
export function requireUnderCap(
  rounds: readonly PyObject[],
  subject: { repo: string; ref: string },
  options: BudgetOptions,
): void {
  if (capped(rounds, subject, options)) deferNow("the pull request is at its review cap");
}

export function hasGateIndex(ledger: string): boolean {
  return existsSync(`${ledger}.gates.json`);
}

/** A `dispatch-check` hold this pass would resolve, or an index Python would report, is Python's. */
export function requireNoHold(ledger: string, subject: Pick<Subject, "repo" | "ref">): void {
  const index = `${realpathSync.native(ledger)}.gates.json`;
  if (!existsSync(index)) return;
  const held: unknown = pyJsonLoads(readFileSync(index, "utf8"));
  if (
    !(held instanceof Map) ||
    [...held].some(([key, entry]) => !validEntry(String(key), entry as PyJson))
  )
    return deferNow("gate index needs Python");
  const key = `dispatch-check:${gateRepoLabel(subject.repo)}/${gateLabel(subject.ref)}`;
  if (held.has(key)) deferNow("a held dispatch-check awaits resolution");
}
