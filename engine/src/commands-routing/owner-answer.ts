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
const RANGE = pythonRegex(
  String.raw`(?:#|/(?:pull|issues)/)([0-9]+)\)?\s*[-\u2013\u2014]\s*#?([0-9]+)`,
);

// Python drops a range of `board.forge_batch_size` numbers or more.
function ranged(text: string, number: number, limit: number): boolean {
  let rest = text;
  for (let found = RANGE.exec(rest); found !== null; found = RANGE.exec(rest)) {
    const [first, last] = [Number(found[1]), Number(found[2])];
    if (first <= number && number <= last && last - first < limit) return true;
    rest = rest.slice(found.index + found[0].length);
  }
  return false;
}

function mayBeOpen(
  path: string,
  text: string,
  folded: StatePrefixes,
  spelled: (text: string) => boolean,
): boolean {
  const plan = scanPlan(realpathSync.native(path));
  if (plan.base.bytes.toString("utf8") !== text) return true;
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
  host: Pick<SelectHost, "assets" | "plansDir" | "journal">,
  ref: string,
  selected?: string,
): void {
  const configured = preference(host.assets, "board.state_prefixes");
  const prefixes = configured === undefined ? defaultStatePrefixes : validPrefixes(configured);
  if (prefixes === undefined) deferNow("state prefixes need Python");
  const folded = fold(prefixes);
  const wanted = ref.trim();
  const number = NUMBERED.exec(wanted)?.[1];
  const named = spells(number ?? "");
  const batch = preference(host.assets, "board.forge_batch_size");
  const limit = batch === undefined ? 100 : Number.POSITIVE_INFINITY;
  const spelled = (text: string): boolean =>
    number === undefined
      ? text.toLowerCase().includes(wanted.toLowerCase())
      : named.test(text) || ranged(text, Number(number), limit);
  const plans = planTexts(host.plansDir, host.journal);
  if (selected !== undefined && !plans.some((plan) => plan.path === selected))
    deferNow("plan outside the scanned folder");
  for (const { path, text } of plans) {
    // Only a table row can be the decision: prose names refs and ranges too.
    if (!text.split("\n").some((line) => line.includes("|") && spelled(line))) continue;
    let open: boolean;
    try {
      open = mayBeOpen(path, text, folded, spelled);
    } catch {
      return deferNow("a plan that names this ref needs Python");
    }
    if (open) deferNow("an owner decision may be open for this ref");
  }
}
