// The final review of a corrected-candidate cycle (`post_cap_fix_review: once`):
// `dispatch_correction` of orch_review_correction.py, over the replay `review-round` shares.
import { repoAliases } from "../commands/landing/identity.ts";
import { createCorrectionPorts } from "../commands/review/node-correction-ports.ts";
import * as rev from "../commands/review/node-round-adapters.ts";
import { reviewAuthorRuns } from "../commands/review/node-round-helpers.ts";
import { readRegularFile } from "../regular-file.ts";
import type { Accepted } from "./receipt-lookup.ts";
import { deferNow, type DispatchEnv, flagValue, type readArgs } from "./result.ts";
import { budgetHistory, capped } from "./verdict-holds.ts";
import type { Slot, Stop } from "./verdict-range.ts";
import type { Plan } from "./verdict-rows.ts";

export { CAP_FIELDS } from "../commands/review/node-round-adapters.ts";

/** A dispatch without a receipt has no `row`; its correction cycle is Python's. */
export type Source = Pick<Accepted, "assets" | "assetsPath"> &
  Partial<Pick<Accepted, "view" | "row">>;

type PyObject = Parameters<typeof rev.reviewRow>[0];
type PyJson = NonNullable<ReturnType<PyObject["get"]>>;

const undecided = (): never => deferNow("the correction cycle needs Python");

export type CycleCall = {
  args: ReturnType<typeof readArgs>;
  accepted: Source;
  env: DispatchEnv;
  slot: Slot;
  /** The gathered target whose policy turns the cycle on. */
  once: unknown;
  /** The receipt already has its `select` row. */
  bound: boolean;
  now: string;
};
type History = { caps: PyObject[]; rounds: PyObject[]; repo: string; ref: string };
/** A hold, the first binding of the reservation, or (`replayed`) the exact replay of it. */
export type CycleAnswer = Pick<Plan, "claim" | "stop" | "replayed">;

const hold = (text: string, locked: boolean): CycleAnswer => {
  const stop: Stop = { exitCode: 3, text, locked };
  return { stop };
};

/** `core._runs.claim`: the reservation row, bound to this turn. */
function bindRow(slot: rev.Row, parsed: PyObject | undefined, call: CycleCall): Plan["claim"] {
  const claim = new Map<string, PyJson>();
  if (parsed === undefined)
    for (const [key, value] of Object.entries(slot)) claim.set(key, value as PyJson);
  else
    for (const key of rev.CAP_FIELDS)
      if (parsed.has(key)) claim.set(key, parsed.get(key) as PyJson);
  claim.set("cycle", (rev.truthy(slot.cycle) ? slot.cycle : slot.ts) as PyJson);
  claim.set("selection", call.slot.selection);
  claim.set("worker_run", call.slot.run);
  claim.set("exact_run", true);
  claim.set("ts", call.now);
  return claim as unknown as Plan["claim"];
}

/** Whether the turn may not review: it ran a round, or wrote the change. */
function dependent(
  call: CycleCall,
  ledger: string,
  history: History,
  rounds: readonly rev.Row[],
): boolean {
  if (rounds.some((row) => rev.sameRun(row.run_id, call.slot.run))) return true;
  const { assets } = call.accepted;
  const authors = reviewAuthorRuns(
    ledger,
    history.ref,
    new Set([history.repo]),
    repoAliases(assets),
    {
      strict: true,
      roles: ["implementer", "orchestrator"],
      key: (label) => rev.capRefKey(label) ?? null,
    },
  );
  return authors.has(rev.runKey(call.slot.run) ?? undecided());
}

const SEPARATE =
  "dispatch an independent reviewer and rerun dispatch-check with a fresh --worker-run";

/** The correction ports of this call, with what Python's parser would hand them. */
function cyclePorts(call: CycleCall, repo: string, path: string) {
  const { args, accepted, env, slot, once } = call;
  return createCorrectionPorts({
    a: {
      ref: flagValue(args, "--ref"),
      assets: flagValue(args, "--assets"),
      catalog: flagValue(args, "--catalog"),
      ledger: flagValue(args, "--ledger"),
      current_harness: flagValue(args, "--harness"),
      risk: flagValue(args, "--risk"),
      cmd: "dispatch-check",
      base: slot.base,
      head: slot.head,
      selection: slot.selection,
    },
    root: env.repoRoot,
    repo,
    path,
    cwd: env.cwd,
    now: call.now,
    aliases: repoAliases(accepted.assets),
    assets: { map: accepted.assets, text: readRegularFile(accepted.assetsPath, "utf8") },
    env: env.env ?? {},
    initialTarget: { gathered: once } as rev.RoundTarget,
  });
}

type Ports = ReturnType<typeof cyclePorts>;

/** The options of a pull request at its cap with the cycle on; anything else is Python's. */
function cappedOptions(ports: Ports, history: History): rev.Row | undefined {
  const options = ports.correctionPolicy({});
  if (typeof options === "string") return undecided();
  if (!rev.correctionEnabled(options)) return undefined;
  const budget = {
    max_rounds: options.max_rounds as number,
    round_counting: options.round_counting as "patch" | "review",
    on_cap: options.on_cap,
  };
  const subject = { repo: history.repo, ref: history.ref };
  return capped(history.rounds, subject, budget) ? options : undefined;
}

type Seen = {
  call: CycleCall;
  history: History;
  snapshots: rev.Row[];
  rounds: readonly rev.Row[];
  cycle: rev.CorrectionCycle;
  pending: (locked: boolean) => CycleAnswer;
};

/** The answer once a final or closing verdict is recorded. */
function decided({ call, rounds, cycle, pending }: Seen): CycleAnswer | undefined {
  const closed = rounds.findLast((row) => row.cap_decision === "close-and-redesign");
  const final = closed ?? cycle.final;
  if (!rev.truthy(final.cap_decision)) return undefined;
  if (final.head !== call.slot.head && final.cap_decision === "land") return undecided();
  return pending(false);
}

/** `dispatch_correction`'s holds of a reserved slot. */
function refused(seen: Seen, receipt: rev.Row, ledger: string): CycleAnswer | undefined {
  const { call, history, rounds, cycle, pending } = seen;
  const { slot } = call;
  const reserved = cycle.slot;
  const worker = reserved.worker_run;
  if (rev.truthy(worker)) {
    if (cycle.changed || reserved.selection !== slot.selection) return pending(false);
    if (!rev.sameRun(worker, slot.run)) return pending(true);
  }
  if (slot.selection === "") return undecided();
  const same = ["cycle", "base", "head"].every((key) => receipt[key] === reserved[key]);
  if (!same || (call.bound && !rev.truthy(worker))) return pending(true);
  return dependent(call, ledger, history, rounds) ? hold(SEPARATE, true) : undefined;
}

/** The replay or the first binding of the reserved slot. */
function bindSlot({ call, history, snapshots, cycle }: Seen): CycleAnswer {
  const { slot } = call;
  const reserved = cycle.slot;
  // `claim` refuses a `--base` other than the reserved one with its own text.
  if (reserved.base !== slot.base || reserved.head !== slot.head) return undecided();
  if (rev.truthy(reserved.worker_run)) return { replayed: true };
  // The reservation transitions refuse a turn or selection that another reservation holds.
  const taken = snapshots.some(
    (row) =>
      rev.truthy(row.worker_run) &&
      (rev.sameRun(row.worker_run, slot.run) || row.selection === slot.selection),
  );
  if (taken)
    return hold(
      "rerun select --final-review and dispatch-check with fresh selection and worker IDs",
      true,
    );
  return { claim: bindRow(reserved, history.caps[snapshots.indexOf(reserved)], call) };
}

/** Python's `dispatch_hold` under `once`, for a pull request at its cap whose decision, if any,
 * is the final review. A verdict that landed another head is the update path, which is Python's. */
export function correctedCycle(call: CycleCall, history: History): CycleAnswer {
  const { repo, ref } = history;
  const { row: receipt, view } = call.accepted;
  if (receipt === undefined || view === undefined || receipt.role !== "reviewer")
    return undecided();
  const snapshots = history.caps.map((row) => rev.reviewRow(row));
  const close = snapshots.find((row) => row.decision === "close-and-redesign");
  const versioned = snapshots.findLast((row) => Object.hasOwn(row, "cap_v1"));
  const decision = close ?? versioned ?? snapshots.at(-1);
  if (decision !== undefined && decision.decision !== "final-review") return undecided();
  const ports = cyclePorts(call, repo, view.real);
  const options = cappedOptions(ports, history);
  if (options === undefined)
    return rev.truthy(decision?.cap_v1) ? hold(rev.CORRECTION_DISABLED, false) : undecided();
  // `review-round --resolves` repeats a round: the spend is counted over one row a turn.
  const rounds = budgetHistory(history.rounds, { repo, ref });
  let cycle: rev.CorrectionCycle;
  try {
    const before = { rounds, snapshots, decision: decision ?? {}, final: {} };
    cycle = ports.replayCycle(ref, before, options);
  } catch (error) {
    if (error instanceof rev.PyValueError) return hold(error.message, false);
    throw error;
  }
  // A row without its `dirty` flag never matches, so `validate` answers with the pending step.
  const pending = (locked: boolean): CycleAnswer =>
    hold(ports.validateCycle({ ref, repo }, cycle, options) ?? undecided(), locked);
  const seen = { call, history, snapshots, rounds, cycle, pending };
  return decided(seen) ?? refused(seen, receipt, view.real) ?? bindSlot(seen);
}
