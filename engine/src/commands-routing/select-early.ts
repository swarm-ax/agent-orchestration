// What a reviewer `select` decides before it reads the ledger whole, which is most of what a
// deferred call would otherwise pay for. It only defers, on what the holds would defer on anyway.
import { ledgerLines } from "../commands/ledger/reader.ts";
import { parseJson } from "../commands/selection/io.ts";
import type { Row } from "../outcomes/entry.ts";
import { requireNoOwnerDecision } from "./owner-answer.ts";
import { type HeldCall, type HeldItem, heldItem } from "./select-holds.ts";
import { loadSelectHost, type SelectHost } from "./select-host.ts";
import { movesFrom, PLAN_MOVES } from "./select-subject.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

/** Whether a line quoting `tip` is a plan based on it. A ledger or a line it cannot read is `false`:
 * the holds then decide over every row. */
function quotesPlanBase(ledger: string, tip: string): boolean {
  try {
    for (const { text: line } of ledgerLines(ledger, { refs: [tip] })) {
      const row = parseJson(line);
      if (row === undefined) return false;
      if (row !== null && typeof row === "object" && movesFrom(row as Row, tip)) return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function loadHeldHost(
  call: HeldCall,
  env: RoutingEnv,
): { host: SelectHost; at: HeldItem | undefined } {
  let at: HeldItem | undefined;
  const host = loadSelectHost(env, call.repoDir ?? "", (early, ledger) => {
    requireNoOwnerDecision(early, call.ref);
    at = heldItem(call, early, env);
    if (at.tip !== undefined && quotesPlanBase(ledger, at.tip)) deferNow(PLAN_MOVES);
  });
  return { host, at };
}
