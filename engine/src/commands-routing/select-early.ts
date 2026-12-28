// What a reviewer `select` decides before it reads the ledger whole, which is most of what a
// deferred call would otherwise pay for. It only defers, on what the holds would defer on anyway.
import type { SelectInputs } from "./select-journal.ts";
export type { SelectInputs };

import type { YamlMap, YamlValue } from "../core/yaml.ts";
import { HARNESS_ID, PROVIDER_ID } from "../host/text.ts";
import { requireNoOwnerDecision } from "./owner-answer.ts";
import { type HeldCall, type HeldItem, heldItem, selectHold } from "./select-holds.ts";
import { checkSelectionPlan } from "./selection-plan.ts";
export { selectHold };
export { prepareRange } from "./select-range.ts";
export type { ReviewRange } from "./argv.ts";
import { loadSelectHost, type SelectHost } from "./select-host.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

/** Project harness-scoped provider aliases to a flat list for check validation, without mutating. */
function projectTrackedAliases(assets: YamlMap): YamlMap {
  const pools = assets.get("providers");
  if (!Array.isArray(pools)) return assets;
  return new Map(assets).set(
    "providers",
    pools.map((pool) => {
      if (!(pool instanceof Map)) return pool;
      const aliases = pool.get("aliases");
      if (!(aliases instanceof Map)) return pool;
      const all: YamlValue[] = [];
      for (const scope of aliases.keys()) {
        const names = aliases.get(scope);
        const list = typeof names === "string" ? [names] : names;
        if (!HARNESS_ID.test(scope) || !Array.isArray(list))
          deferNow("provider aliases by harness");
        for (const name of list) {
          if (typeof name !== "string" || !PROVIDER_ID.test(name))
            deferNow("invalid provider alias");
          all.push(name);
        }
      }
      const copy = new Map(pool);
      if (all.length > 0) copy.set("aliases", all);
      else copy.delete("aliases");
      return copy;
    }),
  );
}

/** Narrow harness-scoped provider aliases on `assets` to the active harness (empty removes them). */
function scopeTrackedAliases(assets: YamlMap, harness: string): YamlMap {
  const pools = assets.get("providers");
  if (!Array.isArray(pools)) return assets;
  return new Map(assets).set(
    "providers",
    pools.map((pool) => {
      if (!(pool instanceof Map)) return pool;
      const aliases = pool.get("aliases");
      if (!(aliases instanceof Map)) return pool;
      const copy = new Map(pool);
      const active = harness !== "" ? aliases.get(harness) : undefined;
      const list = typeof active === "string" ? [active] : active;
      if (Array.isArray(list) && list.length > 0) copy.set("aliases", list);
      else copy.delete("aliases");
      return copy;
    }),
  );
}

export function loadHeldHost(
  call: HeldCall & { inputs: SelectInputs; plan?: string | undefined },
  env: RoutingEnv,
): { host: SelectHost; at: HeldItem | undefined } {
  let at: HeldItem | undefined;
  const harness = call.context?.harness ?? "";
  const host = loadSelectHost(
    env,
    call.repoDir ?? "",
    (early) => {
      if (call.plan !== undefined) checkSelectionPlan(early, env, call.plan, call.ref);
      else requireNoOwnerDecision(early, call.ref);
      at = heldItem(call, early, env);
    },
    {
      inputs: call.inputs,
      tracked: {
        project: projectTrackedAliases,
        scope: (assets) => scopeTrackedAliases(assets, harness),
      },
    },
  );
  return { host, at };
}
