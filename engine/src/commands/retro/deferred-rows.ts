// `log --event retro --claim ID --defer-rows N,..`: the friction lines a closing retro keeps open.
import type { Flags } from "../../commands-ledger/argv.ts";
import { refuse } from "../../commands-ledger/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { stampOf, type LedgerMutationEnv } from "../ledger/common.ts";
import type { State } from "./start-state.ts";

const LINE_IDS = pythonRegex(String.raw`^[0-9]{1,12}(?:,[0-9]{1,12})*\Z`);

/** `_friction_line_ids`: the sorted, unique lines of `--defer-rows`, or Python's refusal. */
export function lineIds(flags: Flags, env: LedgerMutationEnv, raw: string): number[] {
  if (LINE_IDS.test(raw))
    return [...new Set(raw.split(",").map(Number))].sort((one, two) => one - two);
  stampOf(flags, env);
  return refuse("pass --defer-rows as comma-separated friction line numbers");
}

/** Only friction rows logged before the claim's start can stay open. */
export function inCutoff(state: State, deferred: readonly number[]): void {
  const start = state.marker?.line ?? 0;
  const scope = new Set(state.rows.flatMap(({ line }) => (line < start ? [line] : [])));
  if (!deferred.every((line) => scope.has(line)))
    refuse("defer only friction rows in the claim's cutoff");
}
