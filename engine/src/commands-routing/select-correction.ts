import { budgetHistory } from "../commands-dispatch/verdict-holds.ts";
import type { Target } from "../commands/landing/ports.ts";
import { numberedRounds } from "../commands/review/outcome.ts";
import { truthy } from "../commands/review/projection.ts";
import { isCommitSha } from "../commands/review/refs.ts";
import { runKey } from "../commands/review/resolutions.ts";
import { correctionBudget, unsupported, type CorrectionInput } from "./select-correction-policy.ts";
import type { SelectCorrection } from "./select-holds.ts";
import { deferNow } from "./types.ts";

/** Enter the legacy cap path only if Python would skip correction replay. */
export function selectCorrection(
  target: Target,
  input: CorrectionInput,
): SelectCorrection | undefined {
  const budget = correctionBudget(target, input);
  if (!budget) return undefined;
  const { max_rounds, round_counting } = budget;
  const { range, host } = input;
  const pinned =
    target.fresh &&
    !target.moved &&
    target.tip === range.base &&
    range.base !== range.head &&
    isCommitSha(range.head);
  return (rounds, subject) => {
    if (rounds.some((row) => row.has("cap_decision") || row.has("cap_cycle"))) return unsupported();
    const history = budgetHistory(rounds, subject);
    const counts = numberedRounds(history, { round_counting });
    const spend = history.find((_, i) => (counts[i] ?? 0) >= max_rounds);
    if (!spend) return undefined;
    if (!pinned) return unsupported();
    const run = runKey(spend.run_id);
    if (run === undefined || ![spend.base, spend.head, spend.implementer].every(truthy)) {
      if (!host.journal.verify()) deferNow("review inputs changed during select");
      return "restore the ordinary review that exhausted max_rounds with its full range and implementer, then retry";
    }
    return unsupported();
  };
}
