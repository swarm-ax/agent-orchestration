import { budgetHistory } from "../commands-dispatch/verdict-holds.ts";
import { PyValueError } from "../commands/landing/forge/errors.ts";
import type { Target } from "../commands/landing/ports.ts";
import { numberedRounds } from "../commands/review/outcome.ts";
import { truthy } from "../commands/review/projection.ts";
import { isCommitSha } from "../commands/review/refs.ts";
import { runKey } from "../commands/review/resolutions.ts";
import { correctionBudget, unsupported, type Replay } from "./select-correction-policy.ts";
import type { SelectCorrection } from "./select-holds.ts";
import { replay } from "./select-replay.ts";

export function selectCorrection(target: Target, input: Replay): SelectCorrection | undefined {
  const budget = correctionBudget(target, input);
  if (!budget) return undefined;
  const { max_rounds, round_counting } = budget;
  const { range } = input;
  return (rounds, subject, caps, ledger) => {
    if (rounds.some((row) => row.has("cap_decision") || row.has("cap_cycle"))) return unsupported();
    const history = budgetHistory(rounds, subject, ledger);
    const counts = numberedRounds(history, { round_counting });
    const spend = history.find((_, i) => (counts[i] ?? 0) >= max_rounds);
    if (!spend) return undefined;
    if (
      !target.fresh ||
      target.moved ||
      target.tip !== range.base ||
      range.base === range.head ||
      !isCommitSha(range.head)
    )
      return unsupported();
    const run = runKey(spend.run_id);
    if (run === undefined || ![spend.base, spend.head, spend.implementer].every(truthy))
      return "restore the ordinary review that exhausted max_rounds with its full range and implementer, then retry";
    try {
      return replay(input, spend, run, caps, subject.repo);
    } catch (error) {
      if (error instanceof PyValueError) return error.message;
      throw error;
    }
  };
}
