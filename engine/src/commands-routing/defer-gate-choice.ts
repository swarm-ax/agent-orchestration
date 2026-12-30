import { detectHarness } from "../commands/assets/followups-actions.ts";
import * as models from "../reviewer-selection/entry.ts";
import { requireCoordinatorQuiet } from "./defer-gate-digest.ts";
import type { DeferCall, DeferHost } from "./defer-gate.ts";
import { cooled } from "./history.ts";
import { buildLadder, TIERS } from "./ladder.ts";
import { dispatchRef, rank, type Context } from "./rank.ts";
import { rankReviewer } from "./reviewer-rank.ts";
import { rankImplementer } from "./tracked-rank.ts";
import { action, deferNow, finish, handled, type RoutingEnv } from "./types.ts";

type Decision = { lines: string[]; act: string; queued?: boolean };

function implementerDecision(call: DeferCall, host: DeferHost, env: RoutingEnv): Decision {
  const decide = (available: readonly string[]) =>
    rankImplementer(
      { available, complexity: call.complexity, risk: call.risk, implementer: "" },
      host,
      detectHarness(env.env) ?? "",
    );
  const all =
    decide(call.pairs) ??
    finish(
      handled(1, [
        action(
          "no eligible offer could be selected; check the available models and catalog, then retry or ask the user",
        ),
      ]),
    );
  // Python compares the offered spelling against canonical cap keys.
  if (
    call.capped.size > 0 &&
    call.pairs.some((pair) => {
      const provider = pair.split(":")[0] ?? "";
      return models.norm(provider) !== models.norm(all.poolId(provider));
    })
  )
    deferNow("pool caps need Python");
  const busy = call.capped.get(models.norm(all.poolId(all.row.provider)));
  const free =
    busy === undefined
      ? all
      : decide(
          call.pairs.filter(
            (pair) => !call.capped.has(models.norm(all.poolId(pair.split(":")[0] ?? ""))),
          ),
        );
  if (free !== undefined)
    return {
      lines: free.notes,
      act: `dispatch ${dispatchRef(free.row)} now; do not defer ${call.ref}`,
    };
  return {
    lines: all.notes,
    act: `queue ${call.ref} for the next batch (pool ${all.row.provider} at cap ${busy}/${call.poolCap}); treat as a batch cap, not a quota wait`,
    queued: true,
  };
}

function orchestratorDecision(call: DeferCall, host: DeferHost, env: RoutingEnv): Decision {
  const { catalog } = host;
  const original = host.assetsMap ?? new Map();
  requireCoordinatorQuiet(host.plansDir, env);
  const { poolId } = models.viewed(original, host.rows);
  const assets = cooled(original, host.rows, host.resolve, host.now);
  models.checkView(assets);
  const floors = models.tierFloors(assets);
  const tier = TIERS[Number(call.coordination)] ?? deferNow("coordination");
  const floor = Number(floors.get(tier));
  const ctx: Context = {
    assets,
    floor,
    paced: floor >= Number(floors.get("T3")),
    resolve: host.resolve,
    now: host.now,
    emergency: models.emergencyEfforts(catalog),
    avoid: models.avoidMatch(assets, host.resolve),
    ladderCap: "high",
  };
  const scan = rank(ctx, call.pairs);
  if (call.capped.size === 0) return buildLadder(call.coordination, floor, scan, env, [], call.ref);
  if (
    call.pairs.some((pair) => {
      const provider = pair.split(":")[0] ?? "";
      return models.norm(provider) !== models.norm(poolId(provider));
    })
  )
    deferNow("pool caps need Python");
  // rank() zeroes key[9] (next reset), so defer if any pair of offers ties before that tie-break.
  const hasResetTie = (rows: typeof scan.rows): boolean => {
    const seen = new Set<string>();
    for (const row of rows) {
      const prefix = row.key.slice(0, 9).join(",");
      if (seen.has(prefix)) return true;
      seen.add(prefix);
    }
    return false;
  };
  if (hasResetTie(scan.rows)) deferNow("pool caps need Python");
  const start =
    scan.rows[0] ??
    finish(
      handled(1, [
        action(
          "no eligible offer could be selected; check the available models and catalog, then retry or ask the user",
        ),
      ]),
    );
  const busy = call.capped.get(models.norm(poolId(start.provider)));
  if (busy === undefined) return buildLadder(call.coordination, floor, scan, env, [], call.ref);
  const freePairs = call.pairs.filter(
    (pair) => !call.capped.has(models.norm(poolId(pair.split(":")[0] ?? ""))),
  );
  const freeScan = freePairs.length > 0 ? rank(ctx, freePairs) : undefined;
  if (freeScan !== undefined && freeScan.rows.length > 0) {
    if (hasResetTie(freeScan.rows)) deferNow("pool caps need Python");
    return buildLadder(call.coordination, floor, freeScan, env, [], call.ref);
  }
  const all = buildLadder(call.coordination, floor, scan, env, [], call.ref);
  return {
    lines: all.lines,
    act: `queue ${call.ref} for the next batch (pool ${start.provider} at cap ${busy}/${call.poolCap}); treat as a batch cap, not a quota wait`,
    queued: true,
  };
}

export function decideDefer(call: DeferCall, host: DeferHost, env: RoutingEnv): Decision {
  const original = host.assetsMap ?? new Map();
  if (call.effective === "reviewer" && call.capped.size > 0) deferNow("pool caps need Python");
  if (call.effective === "reviewer") {
    const p = rankReviewer(
      {
        available: call.pairs,
        implementer: call.implementer,
        complexity: call.complexity,
        risk: call.risk,
      },
      { ...host, assets: original },
    );
    const at = p.action.indexOf(" now");
    if (at < 0) deferNow("unexpected reviewer action");
    return {
      lines: p.notes,
      act: `${p.action.slice(0, at + 4)}; do not defer ${call.ref}${p.action.slice(at + 4)}`,
    };
  }
  if (call.effective === "orchestrator") return orchestratorDecision(call, host, env);
  return implementerDecision(call, host, env);
}
