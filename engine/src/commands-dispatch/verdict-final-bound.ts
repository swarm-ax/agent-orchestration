// The answers of a final review whose decision was already claimed: the replay of the same turn and
// the holds of a used slot.
import type { PyObject } from "../commands/landing/forge/py-json.ts";
import { ordinaryBudget } from "../commands/review/outcome.ts";
import { truthy, type Row } from "../commands/review/projection.ts";
import { capAction } from "../commands/review/report-lines.ts";
import { runKey, sameRun } from "../commands/review/resolutions.ts";
import { deferNow, type DispatchEnv, type readArgs } from "./result.ts";
import { budgetHistory, type BudgetOptions } from "./verdict-holds.ts";
import { callOptions } from "./verdict-implementer-range.ts";
import type { Slot, Stop } from "./verdict-range.ts";

const BOUND = "the final review is bound";
const USED = "a round used the final review or the turn";

function usedTurn(): Stop {
  return {
    exitCode: 3,
    text: "dispatch a fresh reviewer turn and rerun dispatch-check --final-review with its --worker-run",
    locked: true,
  };
}

export function finalRounds(
  rounds: readonly PyObject[],
  subject: { repo: string; ref: string },
  budget: BudgetOptions,
): readonly Row[] {
  const history = budgetHistory(rounds, subject);
  // Validate the rounds regardless of the cap decision.
  ordinaryBudget(history, budget);
  return history;
}

export function unclaimedSlot(
  rounds: readonly Row[],
  run: string,
  shadowed: boolean,
): Stop | undefined {
  if (rounds.some((row) => truthy(row.cap_decision))) deferNow(USED);
  if (!rounds.some((row) => sameRun(row.run_id, run))) return undefined;
  return shadowed ? deferNow(USED) : usedTurn();
}

/** Python folds an encoded turn onto its decoded form over the rounds and the `review-cap` rows
 * together, unless every spelling is exact; a mix is its answer. It reads the `run_id` of a round
 * and the `worker_run` of a cap, so both fields count here. A cap that names no turn takes no part. */
export function requireExactTurns(
  rounds: readonly PyObject[],
  caps: readonly PyObject[],
  run: string,
): void {
  const turns = (row: PyObject) => [row.get("run_id"), row.get("worker_run")];
  const named = caps.filter((row) => turns(row).some((turn) => (turn ?? null) !== null));
  const rows = [...rounds, ...named];
  const encoded = [run, ...rows.flatMap(turns)].some(
    (turn) => typeof turn === "string" && turn.includes("%"),
  );
  if (encoded && rows.some((row) => row.get("exact_run") !== true)) deferNow("an encoded run ID");
}

/** What a decision without the correction cycle says of a used slot: a stop, or `undefined` for
 * the exact replay of its claim. `replay`: the receipt already has its `select` row. */
export function claimedSlot(
  last: PyObject,
  rounds: readonly Row[],
  { args, slot, env }: { args: ReturnType<typeof readArgs>; slot: Slot; env: DispatchEnv },
  repo: string,
  replay: boolean,
): Stop | undefined {
  const [run, selection] = [last.get("worker_run"), last.get("selection")];
  if (run === undefined && selection === undefined) {
    if (rounds.some((row) => truthy(row.cap_decision) || sameRun(row.run_id, slot.run)))
      deferNow(USED);
    const text =
      "receipt already bound; rerun select with a fresh --run-id for a different worker turn";
    return replay ? { exitCode: 1, text, locked: true } : deferNow(BOUND);
  }
  if (
    typeof run !== "string" ||
    runKey(run) === undefined ||
    (selection !== undefined &&
      selection !== null &&
      (typeof selection !== "string" || runKey(selection) === undefined))
  )
    return deferNow(BOUND);
  const used = (locked: boolean): Stop => {
    const checkout = args.flags.has("--repo-dir") ? env.repoRoot : undefined;
    const policy = { on_cap: "final-review" };
    const text = capAction(callOptions(args), last.get("ref"), repo, policy, checkout);
    return { exitCode: 3, text, locked };
  };
  const spent = rounds.filter((row) => truthy(row.cap_decision));
  if (spent.length > 0) {
    const own = spent.every(
      (row) => sameRun(row.run_id, run) && row.base === slot.base && row.head === slot.head,
    );
    return own ? used(false) : deferNow(USED);
  }
  if (run !== slot.run) return used(true);
  if (rounds.some((row) => sameRun(row.run_id, run))) return usedTurn();
  const chosen = slot.selection || null;
  if (selection !== undefined && selection !== chosen) {
    const pick = selection === null ? "omit --selection" : `--selection=${selection}`;
    const text = `rerun dispatch-check --final-review with ${pick} and --worker-run=${run}`;
    return { exitCode: 1, text, locked: true };
  }
  return args.flags.has("--selection") ? undefined : deferNow(BOUND);
}
