import * as models from "../reviewer-selection/entry.ts";
import { rankUntracked, rankUntrackedLadder } from "./capped-rank.ts";
import type { Ladder } from "./ladder-rank.ts";
import { ledgerLines } from "./ledger-lines.ts";
import { noOfferStop, untrackedQuotaHold, type Asking } from "./quota-hold.ts";
import {
  dispatchRef,
  NO_USABLE_MODEL,
  noteLines,
  REPORT_CONTRACT,
  type Selection,
} from "./rank.ts";
import { implementerOffers, rankReviewer, sameFamily, type RankCall } from "./reviewer-rank.ts";
import { fastTiers, hasConditionalFastApproval } from "./select-fast-tier.ts";
import {
  loadSelectHost,
  saveArchiveCache,
  unreadableOffer,
  type SelectHost,
} from "./select-host.ts";
import {
  action,
  deferNow,
  finish,
  handled,
  type RoutingEnv,
  type RoutingResult,
  type SelectContext,
} from "./types.ts";

/** On this host there are no low pools to omit or exhausted pools to wait for. */
function requireFailOnLowInert(host: SelectHost): void {
  const pools = host.assets.get("providers") ?? [];
  if (
    host.rows.length !== 0 ||
    [...host.assets.keys()].some((key) => !["version", "providers", "updated"].includes(key)) ||
    !Array.isArray(pools) ||
    pools.some(
      (pool) =>
        !(pool instanceof Map) ||
        pool.get("status") !== "ok" ||
        [...pool.keys()].some((key) => key !== "id" && key !== "status"),
    )
  )
    deferNow("flag needs argparse");
}

function untracked(
  env: RoutingEnv,
  harness: string,
  failOnLow: boolean,
  run: (host: SelectHost) => RoutingResult,
): RoutingResult {
  if (env.repoRoot === "") deferNow("checkout root");
  try {
    const host = loadSelectHost(env, "", undefined, {
      untracked: { harness, selectParity: true, lockFree: true },
    });
    if (host.pendingDefer !== undefined) deferNow(host.pendingDefer);
    if (env.queryFiles && host.pending.length) deferNow("query would write an archive cache");
    if (failOnLow) requireFailOnLowInert(host);
    const result = run(host);
    if (!host.journal.verify()) deferNow("the host changed meanwhile");
    saveArchiveCache(host.pending, env.env);
    return result;
  } catch (error) {
    if (error instanceof models.Defer) return deferNow(error.message);
    if (error instanceof Error && "code" in error) return deferNow("state Python cannot read");
    throw error;
  }
}

function requirePlainHost(host: SelectHost): void {
  const pools = host.assets.get("providers");
  if (
    host.rows.length ||
    host.unranked.length ||
    host.pending.length ||
    [...host.assets.keys()].some((key) => !["version", "providers"].includes(key)) ||
    !Array.isArray(pools) ||
    pools.some(
      (pool) =>
        !(pool instanceof Map) ||
        [...pool.keys()].some((key) => !["id", "status", "groups", "policy"].includes(key)) ||
        (pool.has("status") && pool.get("status") !== "ok") ||
        ((pool.has("groups") || pool.has("policy")) && !unreadableOffer(pool)),
    )
  )
    deferNow("full selection needs plain providers");
}

// On a plain host with one usable route to one model, the worker's preview
// must use that same rung. An explicit reviewer must be independent of the author.
function fullSelection(given: Selection, call: RankCall, host: SelectHost): RoutingResult {
  requirePlainHost(host);
  const { scan, rt, floor } = implementerOffers(call, host);
  const row = scan.rows[0];
  if (
    !row ||
    scan.rows.length !== 1 ||
    row.emergency ||
    row.model.get("coordinator") === true ||
    scan.notes.length + 1 !== given.pairs.length ||
    scan.notes.some(
      ([, why]) => !why.startsWith("unreadable groups;") && !why.startsWith("unreadable policy;"),
    ) ||
    given.discovery.some(
      (pair) => pair.slice(pair.indexOf(":") + 1) !== row.pair.slice(row.pair.indexOf(":") + 1),
    )
  )
    return deferNow("full selection needs one usable model");
  const score = row.rated.find(([effort]) => effort === row.effort)?.[1];
  if (score === undefined || Number.isInteger(score))
    return deferNow("score spelling needs Python");
  const candidate = `${row.provider} / ${row.id} @ ${row.effort} (score ${score}, policy normal)`;
  const notes = scan.notes.map(([pair, why]) => `  note: ${pair}: ${why}`);
  // The plain host excludes usable groups and quota readings. An unconfigured
  // route has no pool data, so Python emits no missing-pace diagnostic.
  if (models.providerState(host.assets, row.provider, host.now).pool.size > 0) {
    // Reviewers report skips first. For workers each other offer has one note.
    const at = given.role === "reviewer" ? notes.length : given.pairs.indexOf(row.pair);
    notes.splice(at, 0, `  note: ${row.pair}: pace unavailable`);
  }
  const tier = `${rt} (>= ${floor})`;
  if (given.role === "reviewer") {
    const pick = rankReviewer(call, host);
    if (pick.stage !== 1 || pick.pair !== row.pair || pick.notes.length)
      return deferNow("full reviewer needs an independent pick");
    return handled(0, [
      ...REPORT_CONTRACT,
      `tier ${tier}; reviewer tier ${tier}`,
      "implementer: previous implementation",
      ...notes,
      `reviewer (${rt}, different family): ${candidate}`,
      action(pick.action),
    ]);
  }
  return handled(0, [
    `tier ${tier}`,
    `implementer: ${candidate}`,
    `reviewer (${rt}, same-model, fresh context): ${candidate}`,
    ...sameFamily(3, true, rt),
    ...notes,
    action(`dispatch ${dispatchRef(row)} now; choose the reviewer when its step starts`),
  ]);
}

/** Ends a query on a stop; `undefined` leaves the answer to Python. */
function finishStop(stop: RoutingResult | undefined, { host, env }: Asking): void {
  if (stop === undefined) return;
  if (!host.journal.verify()) deferNow("the host changed meanwhile");
  saveArchiveCache(host.pending, env.env);
  finish(stop);
}

export function selectRanked(
  given: Selection,
  env: RoutingEnv,
  context: SelectContext,
  failOnLow = false,
  full = false,
): RoutingResult {
  const { harness } = context;
  return untracked(env, harness, failOnLow, (host) => {
    const asked = { ...given, available: given.pairs };
    const asking = { host, env, harness };
    const onEmpty: RankCall["onEmpty"] = (offers) => {
      const { notes } = offers.scan;
      if (
        given.role === "reviewer" &&
        notes.length === asked.pairs.length &&
        notes.every(
          ([, reason]) =>
            reason.startsWith("unreadable groups;") || reason.startsWith("unreadable policy;"),
        )
      ) {
        if (!host.journal.verify()) deferNow("the host changed meanwhile");
        finish(
          handled(3, [...noteLines(notes), ...ledgerLines(host, true), action(NO_USABLE_MODEL)]),
        );
      }
      const hold = untrackedQuotaHold(offers, asked, host, env);
      if (hold !== undefined) finish(hold);
      if (given.role === "reviewer") return;
      const { rt: tier, floor } = offers;
      // A stop dispatches nothing, so no instance limit changes it.
      const below: RankCall = { ...call, capsCounted: true };
      finishStop(noOfferStop({ offers, tier, floor, below }, asking), asking);
    };
    const call: RankCall = {
      ...asked,
      untracked: true,
      onEmpty,
      unreadableOffer,
      serviceTier: fastTiers(host.assets, host.catalog, host.now, {
        complexity: asked.complexity,
        risk: asked.risk,
        role: asked.role,
      }),
    };
    if (full) return fullSelection(given, call, host);
    const pick = rankUntracked(call, given.role, host, context, env);
    const reviewer = given.role === "reviewer";
    return handled(0, [
      ...(reviewer && given.explicit && !pick.queued ? REPORT_CONTRACT : []),
      ...pick.notes,
      ...ledgerLines(host, reviewer || pick.queued),
      action(pick.action),
    ]);
  });
}

export function selectLadder(
  given: Ladder,
  env: RoutingEnv,
  context: SelectContext,
  failOnLow = false,
): RoutingResult {
  const { harness } = context;
  return untracked(env, harness, failOnLow, (host) => {
    const serviceTier = fastTiers(host.assets, host.catalog, host.now, {
      complexity: given.fastTierComplexity ?? "",
      risk: given.risk,
      role: "orchestrator",
    });
    const ignored = hasConditionalFastApproval(host.assets)
      ? given.ignored.filter((flag) => flag !== "--complexity" && flag !== "--risk")
      : given.ignored;
    const asking = { host, env, harness };
    const { notes, action: act } = rankUntrackedLadder({ ...given, ignored }, host, context, env, {
      serviceTier,
      unreadableOffer,
      onEmpty: (offers) => {
        const first = ignored.length
          ? [`note: ignored for --role orchestrator: ${ignored.join(", ")}`]
          : [];
        const { rt: tier, floor } = offers;
        finishStop(noOfferStop({ offers, tier, floor, first }, asking), asking);
      },
    });
    return handled(0, [...notes, ...ledgerLines(host, true), action(act)]);
  });
}

export { directStaleNote } from "./ledger-lines.ts";

export { selectOrchestratorRef, SELF_REF } from "./select-orchestrator.ts";

export { selectQuery } from "./select-query.ts";
