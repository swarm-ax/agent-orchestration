// The answers of a final review whose decision was already claimed: the replay of the same turn and
// the holds of a used slot.
import type { PyObject } from "../commands/landing/forge/py-json.ts";
import { truthy, type Row } from "../commands/review/projection.ts";
import { capAction } from "../commands/review/report-lines.ts";
import { runKey, sameRun } from "../commands/review/resolutions.ts";
import { deferNow, type DispatchEnv, type readArgs } from "./result.ts";
import { callOptions } from "./verdict-implementer-range.ts";
import type { Slot, Stop } from "./verdict-range.ts";

const BOUND = "the final review is bound";
const USED = "a round used the final review or the turn";

/** Python may fold an encoded turn onto its decoded form, over the rounds and the `review-cap` rows
 * together, unless every spelling is exact. A cap row that names no turn takes no part. */
export function requireExactTurns(
  rounds: readonly PyObject[],
  caps: readonly PyObject[],
  run: string,
): void {
  const turn = (row: PyObject): unknown => row.get("worker_run") ?? row.get("run_id");
  const rows = [...rounds, ...caps.filter((row) => typeof turn(row) === "string")];
  const encoded = [run, ...rows.map(turn)].some(
    (value) => typeof value === "string" && value.includes("%"),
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
    typeof selection !== "string" ||
    last.get("exact_run") !== true ||
    runKey(run) === undefined ||
    runKey(selection) === undefined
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
  if (rounds.some((row) => sameRun(row.run_id, run))) deferNow(USED);
  if (selection !== slot.selection) {
    const text = `rerun dispatch-check --final-review with --selection=${selection} and --worker-run=${run}`;
    return { exitCode: 1, text, locked: true };
  }
  return replay ? undefined : deferNow(BOUND);
}
