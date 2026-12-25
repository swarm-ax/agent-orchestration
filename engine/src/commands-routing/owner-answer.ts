// `_selection_owner_answer`: with a known answer to an open decision on the ref, Python prints it and
// records nothing. The answer is not ported, so a row that could be that decision defers.
import { realpathSync } from "node:fs";

import { planTexts, spells } from "../commands-dispatch/pause-check.ts";
import { scanPlan } from "../commands/plans/plan-file.ts";
import { validPrefixes } from "../commands/plans/state-prefixes.ts";
import { isClosed, itemsLayout, OWNER, stateKind } from "../commands/plans/table.ts";
import { preference } from "../core/assets.ts";
import { pythonRegex } from "../parity/regex.ts";
import { defaultStatePrefixes, fold, type StatePrefixes } from "../plan-catalog/states.ts";
import type { SelectHost } from "./select-host.ts";
import { deferNow } from "./types.ts";

// The number a ref names: `#N`, `owner/repo#N`, or an issue or pull request link.
const NUMBERED = pythonRegex(String.raw`(?:#|/(?:pull|issues)/)0*([1-9][0-9]*)/?\Z`);

// `#5-#9` and a link's `/5-9`: Python reads every number of the range.
const RANGE = pythonRegex(String.raw`(?:#|/(?:pull|issues)/)[0-9]+\)?\s*[-\u2013\u2014]\s*#?[0-9]`);

function mayBeOpen(
  path: string,
  folded: StatePrefixes,
  spelled: (text: string) => boolean,
): boolean {
  const plan = scanPlan(realpathSync.native(path));
  if (isClosed(plan)) return false;
  return (itemsLayout(plan)?.rows ?? []).some((row) => {
    if (!spelled(plan.plain[row.line] ?? "")) return false;
    const owner = OWNER.exec(row.owner);
    return (
      (owner !== null && owner[1] === undefined) || stateKind(row.state, folded) === "needs-owner"
    );
  });
}

export function requireNoOwnerDecision(
  host: Pick<SelectHost, "assets" | "plansDir">,
  ref: string,
): void {
  const configured = preference(host.assets, "board.state_prefixes");
  const prefixes = configured === undefined ? defaultStatePrefixes : validPrefixes(configured);
  if (prefixes === undefined) deferNow("state prefixes need Python");
  const folded = fold(prefixes);
  const wanted = ref.trim();
  const number = NUMBERED.exec(wanted)?.[1];
  const named = spells(number ?? "");
  const spelled = (text: string): boolean =>
    number === undefined
      ? text.toLowerCase().includes(wanted.toLowerCase())
      : named.test(text) || RANGE.test(text);
  for (const { path, text } of planTexts(host.plansDir)) {
    if (!spelled(text)) continue;
    let open: boolean;
    try {
      open = mayBeOpen(path, folded, spelled);
    } catch {
      return deferNow("a plan that names this ref needs Python");
    }
    if (open) deferNow("an owner decision may be open for this ref");
  }
}
