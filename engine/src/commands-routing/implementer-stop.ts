// The `select` stops of an implementer call with no usable offer and none to wait for: exit 3 when
// every pool is gated, exit 2 when a model needs research. Python never reads what is due here.
import { preference } from "../core/entry.ts";
import { ledgerLines } from "./ledger-lines.ts";
import { catalogSkip, NO_USABLE_MODEL, noteLines, type Scan } from "./rank.ts";
import type { SelectHost } from "./select-host.ts";
import { action, handled, type RoutingResult } from "./types.ts";

export const STACKED = "surface: conversation (stacked)";
const GATED = "pay-per-use/avoid, skipped";

/**
 * `undefined` leaves the answer to Python: a hold, a lower tier or a question to the user. A call
 * with neither `surface` nor `ui` names a plan item, whose stops are Python's.
 */
export function implementerStop(
  { rows, notes }: Scan,
  host: SelectHost & { passed: () => void },
  surface: string,
  ui: boolean,
): RoutingResult | undefined {
  if (rows.length > 0 || notes.length === 0 || !(surface || ui)) return undefined;
  const absent = catalogSkip(undefined, false);
  const gated = notes.some(([, reason]) => reason === GATED);
  if (notes.some(([, reason]) => reason !== GATED && reason !== absent)) return undefined;
  if (gated && preference(host.assets, "pay_per_use") === "ask") return undefined;
  const research = notes.some(([, reason]) => reason === absent);
  const lines = [...noteLines(notes), ...ledgerLines(host, true)];
  host.passed();
  return handled(research ? 2 : 3, [
    ...(surface ? [STACKED] : []),
    ...lines,
    action(
      research
        ? "no tier match: run references/research-unrated.md or ask the user"
        : NO_USABLE_MODEL,
    ),
  ]);
}
