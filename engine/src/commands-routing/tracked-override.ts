import { preference, strip } from "../core/entry.ts";
import * as models from "../reviewer-selection/entry.ts";
import { capNotes, dispatchRef } from "./rank.ts";
import { rankReviewer, overrideOffers, rungOf, type RankCall } from "./reviewer-rank.ts";
import { scores } from "./reviewer-view.ts";
import { hasConditionalApproval } from "./select-fast-tier.ts";
import type { SelectHost } from "./select-host.ts";
import type { SelectOverride } from "./select-options.ts";
import { rankTracked, type TrackedPick } from "./tracked-rank.ts";
import { action, deferNow, finish, handled } from "./types.ts";

export { rankTracked };
export type { SelectOverride };

function matchOverrideOffer(available: readonly string[], override: SelectOverride): string {
  const providerKey = override.provider.toLowerCase();
  let matched: string | undefined;
  for (const pair of available) {
    const cut = pair.indexOf(":");
    const advertised = cut < 0 ? "" : pair.slice(0, cut);
    const raw = cut < 0 ? "" : strip(pair.slice(cut + 1));
    if (advertised.toLowerCase() !== providerKey || raw !== override.model) continue;
    if (advertised === override.provider || matched === undefined) matched = pair;
  }
  return matched ?? deferNow("override target needs Python");
}

/** Tracked `--override P:M@E --reason TEXT`: runs baseline, validates target, else defers. */
export function rankOverride(
  call: RankCall,
  override: SelectOverride,
  host: SelectHost,
  harness: string,
): TrackedPick {
  // Only canonical pool IDs are proven here; scoped aliases can be invisible without a harness.
  const pools = host.assets.get("providers");
  if (
    !Array.isArray(pools) ||
    !pools.some((pool) => pool instanceof Map && pool.get("id") === override.provider)
  )
    deferNow("override target needs Python");
  const { implementer, complexity, risk } = call;
  const reviewing = implementer !== "";
  // _override_selection replaces the pick's lines. _eval_select then appends the
  // ranking context's skipped grants in first-seen order, after the override advisory.
  const input = { ...call, overrideBaseline: true };
  const baseline = reviewing ? rankReviewer(input, host) : rankTracked(input, host, harness);
  const grants = baseline.notes;
  if (grants.some((line) => !line.startsWith("note: grant for ") || !line.includes(" skipped: ")))
    deferNow("override notes need Python");
  const pair = matchOverrideOffer(call.available, override);
  const { scan, shared, poolId, floor, assets } = overrideOffers(
    { available: [pair], implementer, complexity, risk, capsCounted: call.capsCounted === true },
    host,
  );
  if (scan.rows.length !== 1 || scan.notes.length > 0 || scan.granted.size > 0)
    deferNow("override target needs Python");
  const [row] = scan.rows;
  if (row === undefined) deferNow("override target needs Python");
  const routed = shared(pair);
  const account = routed.slice(0, routed.indexOf(":"));
  const offeredModel = pair.slice(pair.indexOf(":") + 1);
  const pool = models.providerState(assets, account, host.now).pool;
  const group = models.modelGroup(pool, offeredModel, row.model);
  const avoid = models.avoidMatch(assets, host.resolve);
  if (
    models.modelPolicy(pool, offeredModel, row.model, group, avoid) === "avoid" ||
    (pool.get("pay_per_use") === true && preference(assets, "pay_per_use") === "never")
  )
    deferNow("override target needs Python");
  const rated = row.rated.find(([effort]) => effort === override.effort);
  if (rated === undefined || rated[1] < floor) {
    if (baseline.stage === undefined && baseline.reserveBaseline === true)
      deferNow("reserve override refusal needs Python");
    // Python names the approval it misses, then the grants that do not apply.
    if (hasConditionalApproval(host.assets))
      deferNow("override refusal under a grant needs Python");
    finish(
      handled(1, [
        "error: override target is not eligible",
        action("choose an eligible override and rerun select"),
      ]),
    );
  }
  const overridden = { ...row, effort: override.effort };
  const rung = rungOf(overridden);
  const scoreBreakdown = scores([[rung, rated[1]]], host.plansDir);
  return {
    stage: undefined,
    poolId: poolId(row.provider),
    rung,
    serviceTier: "default",
    candidates: [rung],
    scoreBreakdown,
    provisional: false,
    quotaReasonMask: baseline.quotaReasonMask,
    notes: [`advisory: override recorded (${rung})`, ...capNotes(grants)],
    ...(baseline.hasCooldown === undefined ? {} : { hasCooldown: baseline.hasCooldown }),
    followup: undefined,
    overrideMetadata: {
      overrideReason: override.reason,
      ...(override.implicit ? {} : { preOverridePick: baseline.rung }),
    },
    action:
      "dispatch " +
      dispatchRef(overridden) +
      " now" +
      (reviewing ? "" : "; choose the reviewer when its step starts"),
  };
}
