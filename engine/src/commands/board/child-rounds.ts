// `remember_round`, `numbered_rounds` and `_review_outcome` over the review rows of one item.
import type { YamlMap } from "../../core/yaml.ts";
import { pyJsonLoads, isDict } from "../landing/forge/py-json.ts";
import { numberedRounds, reviewOutcome, type ReviewOptions } from "../review/outcome.ts";
import type { Row } from "../review/projection.ts";
import { reviewRowShape, runKey } from "../review/resolutions.ts";
import { reviewOptions } from "../review/round-options.ts";
import { projectOptions } from "../review/round-policy.ts";
import { reviewRow } from "../review/row-types.ts";
import { deferNow } from "../selection/types.ts";

export type Rounds = Map<string, Row>;

const RANGED = ["scope", "old_base", "old_head"];

export function rememberRound(rounds: Rounds, pos: number, line: string): void {
  const value = pyJsonLoads(line);
  const row = isDict(value) ? reviewRow(value) : deferNow("ledger row needs Python");
  if (RANGED.some((key) => Object.hasOwn(row, key)) && !reviewRowShape(row))
    deferNow("a malformed review round needs Python");
  rounds.set(runKey(row.run_id) ?? `#${pos}`, row);
}

/** Whether an item's rounds reached the cap, or one of them asks for a redesign. */
export function reviewCaps(
  assets: { map: YamlMap; text: string },
  root: string,
): (rounds: Rounds) => { atCap: boolean; redesign: boolean } {
  let options: ReviewOptions | undefined;
  return (rounds) => {
    if (options === undefined) {
      const found = reviewOptions(
        { map: assets.map, text: assets.text, harness: null },
        projectOptions(root, false),
      );
      options = {
        max_rounds: found.max_rounds,
        stop_on_regression: found.stop_on_regression,
        after_cap_blocking: found.after_cap_blocking,
        block_followups_before_cap: found.block_followups_before_cap === true,
        round_counting: found.round_counting ?? "patch",
        block_other_in_delta: found.block_other_in_delta,
      };
    }
    const rules = options;
    const rows = [...rounds.values()];
    const numbers = numberedRounds(rows, { round_counting: rules.round_counting ?? "patch" });
    const outcomes = rows.map((row, at) => reviewOutcome(row, numbers[at] ?? 0, rules));
    return {
      atCap: (numbers.at(-1) ?? 0) >= rules.max_rounds,
      redesign: outcomes.includes("redesign"),
    };
  };
}
