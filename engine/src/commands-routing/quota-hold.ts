// The hold of a `select` whose every offer that meets the tier is exhausted. A below-tier stage, a
// degraded reviewer or a stop for the user has none, and the caller defers to Python.
import process from "node:process";

import { fmtOff } from "../commands/assets/exhaust-reset.ts";
import { preference } from "../core/entry.ts";
import { exhaustedTier, type Exhausted, type Offers } from "./exhausted-tier.ts";
export { noOfferStop } from "./implementer-stop.ts";
import { ledgerLines } from "./ledger-lines.ts";
import { noteLines } from "./rank.ts";
import type { RankCall } from "./reviewer-rank.ts";
import type { SelectHost } from "./select-host.ts";
export type { Asking } from "./stop-coordinator.ts";
import { action, deferNow, handled, type RoutingEnv, type RoutingResult } from "./types.ts";

export type QuotaHold = {
  notes: string[];
  /** The skipped grants and `selection_notes`, which follow the follow-up line. */
  tail: string[];
  needs: string;
  after: string | undefined;
  until: string;
};

const RESUME_MARGIN_MS = 120_000;
export const FOLLOWUP = {
  none: "no follow-up was recorded (no --ref): add one with followups --add --kind resume",
  recorded: "follow-up recorded: schedule its wakeup",
  in_place: "follow-up in place: schedule its wakeup",
};

/** What to wait for; `undefined` leaves the answer to Python. */
export function quotaHold(offers: Offers, call: RankCall, host: SelectHost): QuotaHold | undefined {
  const { author, rt, floor, scan, hasCooldown, assets } = offers;
  if (hasCooldown) return undefined;
  const reviewing = author !== undefined;
  const at = (tier: string, least: number): Exhausted | undefined =>
    exhaustedTier(offers, host, call.available, tier, least);
  let found: Exhausted | undefined;
  let notes: string[] = [];
  const waits = reviewing && call.risk === "high";
  if (waits) {
    if (preference(assets, "below_tier") !== undefined) return undefined;
    found = at(rt, floor);
  }
  if (found === undefined) {
    // A rated effort below the floor can still be staged, or review with a lower independence.
    if (scan.notes.some(([, why]) => why.includes("non-emergency effort"))) return undefined;
    found = waits ? undefined : at(rt, floor);
    if (found === undefined && reviewing) {
      const any = at("any", 0);
      found = any && { ...any, needs: "any" };
    }
    notes = noteLines(scan.notes);
  }
  if (found === undefined) return undefined;
  if (scan.granted.size > 10) deferNow("a capped note list");
  const after =
    found.reset === undefined
      ? undefined
      : fmtOff(found.reset.ms + RESUME_MARGIN_MS, found.reset.off);
  return {
    notes,
    tail: [...scan.granted, ...ledgerLines(host, call.untracked === true)],
    needs: found.needs,
    after,
    until: `hold ${reviewing ? "the review " : ""}until ${after ?? "the earliest reset (time unknown)"}`,
  };
}

/**
 * Without an item Python writes nothing. A scalar `followups: 7` stays the advisory of an untracked
 * call and the hold exits 4; Python prints the same lines, then crashes with exit 1 on its lookup
 * of a recorded follow-up, before it can print the action.
 */
export function untrackedQuotaHold(
  offers: Offers,
  call: RankCall,
  host: SelectHost,
  env: RoutingEnv,
): RoutingResult | undefined {
  const hold = quotaHold(offers, { ...call, untracked: true }, host);
  if (hold === undefined) return undefined;
  if (env.env.TZ !== process.env.TZ) deferNow("the time zone needs Python");
  if (!host.journal.verify()) deferNow("the host changed meanwhile");
  const next = action(`${hold.until}; ${FOLLOWUP.none}`);
  return handled(4, [...hold.notes, ...hold.tail, next]);
}
