// The `select` stops of a query with no usable offer and none to wait for: exit 3 when every offer
// is gated, exit 2 otherwise. A quota hold and a below-tier stage are other answers, and an item
// also records a gate, so the callers keep those. Python never reads what is due here.
import { preference } from "../core/entry.ts";
import * as models from "../reviewer-selection/entry.ts";
import { exhaustedTier, type ScanOffers } from "./exhausted-tier.ts";
import { calibrated, capabilityLine, markHandbacks } from "./history.ts";
import { coordinatorApproval } from "./ladder-coordinator.ts";
import { ledgerLines } from "./ledger-lines.ts";
import { catalogSkip, NO_USABLE_MODEL, noteLines } from "./rank.ts";
import {
  bands,
  compareOffers,
  implementerOffers,
  supersede,
  type RankCall,
} from "./reviewer-rank.ts";
import type { SelectHost } from "./select-host.ts";
import { stopCoordinator } from "./stop-coordinator.ts";
import { action, deferNow, handled, type RoutingEnv, type RoutingResult } from "./types.ts";

export const STACKED = "surface: conversation (stacked)";
const GATED = "pay-per-use/avoid, skipped";
const EMERGENCY = "emergency, skipped";

export type Asking = {
  host: SelectHost;
  env: RoutingEnv;
  harness: string;
  /** Ask the user when only some Pythons accept the coordinator's id. */
  asksUser?: boolean;
};

const poolGated = (reason: string): boolean =>
  reason === GATED ||
  reason.startsWith("unreadable groups;") ||
  reason.startsWith("unreadable policy;");
/** Notes that a pool or lock recovered, which say nothing about the offer itself. */
const recovered = (reason: string): boolean => reason.startsWith("previous ");
const belowFloor = (reason: string): boolean => reason.includes("non-emergency effort");

/** Whether the user could approve a gated offer: `_gate_cause`'s `ask`. */
function spendable({ scan, assets, shared }: ScanOffers, { now, resolve }: SelectHost): boolean {
  const asks = preference(assets, "pay_per_use") === "ask";
  const avoid = models.avoidMatch(assets, resolve);
  return scan.notes.some(([pair, reason]) => {
    if (reason === EMERGENCY) return true;
    if (!asks || reason !== GATED) return false;
    const routed = shared(pair);
    const at = routed.indexOf(":");
    const mid = routed.slice(at + 1);
    const { pool } = models.providerState(assets, routed.slice(0, at), now);
    const [found] = resolve(mid, true, true);
    return (
      models.truthy(pool.get("pay_per_use")) &&
      models.modelPolicy(pool, mid, found, undefined, avoid) !== "avoid"
    );
  });
}

/** Python sends a question to the coordinator an owned plan names, else to the user. */
function ask(
  { host, env, harness, asksUser = false }: Asking,
  question: string,
  rest: string,
  user: string,
): string {
  const target = stopCoordinator(host, env, harness, asksUser);
  return action(target === undefined ? user : coordinatorApproval(target, question, rest));
}

/** The action when nothing but gated offers remain. */
function gatedAction(offers: ScanOffers, asking: Asking): string {
  if (!spendable(offers, asking.host)) return action(NO_USABLE_MODEL);
  return ask(
    asking,
    "approve emergency or pay-per-use spend",
    "use the highest tier active grants allow, or move to the next item if none",
    "ask the user once (only emergency or pay-per-use models remain, and spending them needs approval)",
  );
}

/**
 * The lines Python's ranking of the offers below the tier takes from the ledger, or `undefined`
 * when there are none to rank. That ranking puts the score before every other preference.
 */
function belowTier(call: RankCall, host: SelectHost, harness: string, granted: Set<string>) {
  const { scan, assets } = implementerOffers({ ...call, belowTier: true }, host);
  for (const line of scan.granted) granted.add(line);
  const { rows } = scan;
  if (rows.length === 0) return undefined;
  const { catalog, resolve, now } = host;
  const { complexity, risk } = call;
  const evidence = { rows: host.rows, assets, catalog, resolve, now: now.ms, complexity, risk };
  const lines = markHandbacks(rows, evidence);
  supersede(catalog, rows);
  for (const row of rows) row.key[0] = -(row.key[11] ?? 0);
  rows.sort(compareOffers);
  bands(rows, assets);
  const order = calibrated(rows, evidence, rows, true);
  const providers = rows.map((row) => row.provider);
  const winner = order.rows[0]?.provider ?? "";
  const advisory = capabilityLine(evidence, providers, winner, harness);
  return [...lines, ...order.lines, ...(advisory === undefined ? [] : [advisory])];
}

export type NoOffer = {
  offers: ScanOffers;
  /** The tier asked for and its floor. */
  tier: string;
  floor: number;
  /** The offers and level to rank again below the tier, which only an implementer does. */
  below?: RankCall;
  /** Lines before the notes. */
  first?: readonly string[];
};

/** `undefined` leaves the answer to the caller: an exhausted offer would meet the tier. */
export function noOfferStop(given: NoOffer, asking: Asking): RoutingResult | undefined {
  const { offers, tier, floor, below, first = [] } = given;
  const { host, harness } = asking;
  const { notes, granted } = offers.scan;
  const lines =
    below !== undefined && notes.some(([, reason]) => belowFloor(reason))
      ? belowTier(below, host, harness, granted)
      : undefined;
  // This scan also names the grants it skips, so it runs whether or not an offer is exhausted.
  const available = notes.map(([pair]) => pair).filter((pair, at, all) => all.indexOf(pair) === at);
  if (exhaustedTier(offers, host, available, tier, floor) !== undefined) return undefined;
  if (granted.size > 10) deferNow("a capped note list");
  const reasons = notes.map(([, reason]) => reason).filter((reason) => !recovered(reason));
  const gated =
    reasons.length > 0 && reasons.every((reason) => poolGated(reason) || reason === EMERGENCY);
  const research = notes.some((note) => note.join(": ").includes("research-unrated"));
  return handled(gated ? 3 : 2, [
    ...first,
    ...(lines ?? []),
    ...noteLines(notes),
    ...granted,
    ...ledgerLines(host, true),
    gated
      ? gatedAction(offers, asking)
      : ask(
          asking,
          "resolve the tier mismatch",
          "move to the next item",
          "no tier match: " +
            (research ? "run references/research-unrated.md or ask the user" : "ask the user"),
        ),
  ]);
}

/** Offers outside the catalog, beside gated ones at most: this stop never read the plans before. */
function uncatalogued({ notes, granted }: ScanOffers["scan"], { assets }: SelectHost): boolean {
  if (granted.size > 0) return false;
  const absent = catalogSkip(undefined, false);
  const gated = notes.some(([, reason]) => reason === GATED);
  if (gated && preference(assets, "pay_per_use") === "ask") return false;
  return notes.every(([, reason]) => reason === GATED || reason === absent);
}

/**
 * The stop of a call that names a surface or a UI preference. With neither it names a plan item,
 * whose stop records a gate. A UI or family preference reorders the offers below the tier, which
 * only their ledger lines show.
 */
export function formStop(
  given: NoOffer,
  asking: Asking,
  surface: string,
  ui: boolean,
): RoutingResult | undefined {
  const { rows, notes } = given.offers.scan;
  if (rows.length > 0 || !(surface || ui)) return undefined;
  const asks: Asking = { ...asking, asksUser: uncatalogued(given.offers.scan, asking.host) };
  if (surface) return noOfferStop({ ...given, first: [STACKED] }, asks);
  const reordered = asking.host.rows.length > 0 && notes.some(([, reason]) => belowFloor(reason));
  return reordered ? undefined : noOfferStop(given, asks);
}
