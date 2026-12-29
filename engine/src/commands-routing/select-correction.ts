import { budgetHistory } from "../commands-dispatch/verdict-holds.ts";
import { PyValueError } from "../commands/landing/forge/errors.ts";
import type { Target } from "../commands/landing/ports.ts";
import { isCommitSha, numberedRounds, runKey, truthy } from "../commands/review/entry.ts";
import { correctionBudget, unsupported, type Replay } from "./select-correction-policy.ts";
import type { SelectCorrection } from "./select-holds.ts";
import { correctionCoordinatesHold } from "./select-replay-git.ts";
import { replay } from "./select-replay.ts";

export function selectCorrection(target: Target, input: Replay): SelectCorrection | undefined {
  const budget = correctionBudget(target, input);
  if (!budget) return undefined;
  const { max_rounds, round_counting } = budget;
  const { range } = input;
  return (rounds, subject, caps, ledger) => {
    const history = budgetHistory(rounds, subject, ledger);
    const counts = numberedRounds(history, { round_counting });
    const spend = history.find(
      (row, i) => !truthy(row.cap_decision) && (counts[i] ?? 0) >= max_rounds,
    );
    if (!spend) return undefined;
    if (
      !target.fresh ||
      target.moved ||
      target.tip === null ||
      range.base === range.head ||
      !isCommitSha(range.head)
    )
      return unsupported();
    const hold = correctionCoordinatesHold(input, target.tip, subject);
    if (hold !== undefined) return hold;
    const run = runKey(spend.run_id);
    if (run === undefined || ![spend.base, spend.head, spend.implementer].every(truthy))
      return "restore the ordinary review that exhausted max_rounds with its full range and implementer, then retry";
    try {
      return replay(input, spend, run, caps, subject.repo, budget, history);
    } catch (error) {
      if (error instanceof PyValueError) return error.message;
      throw error;
    }
  };
}
