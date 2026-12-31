// `orch_instance_limits.py`: the provider instances whose `max_concurrent` slots other items hold,
// and what `select` answers when its pick is on one of them. Reads only.
import { orchCommand } from "../commands/landing/command.ts";
import type { PyJson } from "../commands/landing/forge/py-json.ts";
import { ledgerRefKey } from "../commands/review/ledger-fields.ts";
import { isFlatRef } from "../commands/shared/flat-ref.ts";
import type { YamlMap } from "../core/yaml.ts";
import {
  activeSelections,
  inOrder,
  instanceOf,
  itemKey,
  type Occupant,
} from "./instance-occupants.ts";
import { repoNamer } from "./record-identity.ts";
import { viewed } from "./reviewer-view.ts";
import type { SelectHost } from "./select-host.ts";
import { deferNow, type RoutingEnv, type SelectContext } from "./types.ts";

/** An instance with no free slot. */
type Full = { limit: number; occupants: Occupant[] };
export type InstanceCaps = {
  /** Whether any pool sets a limit, so that a new `select` or `complete` row can change the answer. */
  configured: boolean;
  full: ReadonlyMap<string, Full>;
  poolId: (provider: string) => string;
};
/** The item that asks, whose own slot never counts. A call with no ref owns none. */
type Asking = { role: string; ref?: string | undefined; repo?: string | undefined };

function configuredCaps(assets: YamlMap): Map<string, number> {
  const caps = new Map<string, number>();
  const pools = assets.get("providers");
  for (const pool of Array.isArray(pools) ? pools : []) {
    if (!(pool instanceof Map)) continue;
    const [id, limit] = [pool.get("id"), pool.get("max_concurrent") ?? null];
    if (typeof id !== "string" || limit === null) continue;
    // The assets check has already refused a limit that is not a positive integer.
    if (typeof limit !== "number") return deferNow("instance caps");
    caps.set(id, limit);
  }
  return caps;
}

/** `capped_instances`. */
export function instanceCaps(host: SelectHost, asking: Asking, env: RoutingEnv): InstanceCaps {
  const caps = configuredCaps(host.assets);
  if (caps.size === 0) return { configured: false, full: new Map(), poolId: (id) => id };
  const { poolId } = viewed(host.assets, []);
  const active = activeSelections(host);
  if (asking.ref !== undefined && active.size > 0) {
    const repo = repoNamer(host.assets, { cwd: env.cwd, env: env.env })(asking.repo ?? "");
    active.delete(itemKey(repo, ledgerRefKey(asking.ref), asking.role));
  }
  const held = new Map<string, Occupant[]>();
  for (const { row, occupant } of active.values()) {
    const instance = instanceOf(row, host, poolId);
    if (instance === undefined || !caps.has(instance)) continue;
    held.set(instance, [...(held.get(instance) ?? []), occupant]);
  }
  const full = new Map<string, Full>();
  for (const [instance, occupants] of Array.from(held)) {
    const limit = caps.get(instance) ?? 0;
    if (occupants.length >= limit)
      full.set(instance, { limit, occupants: occupants.sort(inOrder) });
  }
  return { configured: true, full, poolId };
}

/** For a form that answers only while every instance has a free slot. */
export function requireFreeInstances(host: SelectHost, asking: Asking, env: RoutingEnv): true {
  if (instanceCaps(host, asking, env).full.size > 0) deferNow("instance caps");
  return true;
}

/** What the cap reads of a ranking: its pick, then every rung it lists, as `provider:model@effort`. */
type Listed = { rungs: readonly string[]; stage?: number | undefined };
export type Capped<P> = {
  pick: P;
  /** The ranking of every offer, whose exclusions `quota_reason_mask` counts. */
  all: P;
  /** Its other count: how many of the pools it lists are full. */
  capped: number;
  /** The full instance the pick is on, when no other offer is as good. */
  queue?: string;
};
/** Ranks these offers; `onEmpty` takes over when none meets the tier. */
type Rank<P> = (available: readonly string[], onEmpty?: () => void) => P;

const providerOf = (pair: string): string => pair.slice(0, pair.indexOf(":"));

/** The ranking of the offers on free instances; `undefined` when none of them meets the tier. */
function rankFree<P>(rank: Rank<P>, free: readonly string[]): P | undefined {
  const state = { empty: false };
  try {
    const pick = rank(free, () => {
      state.empty = true;
    });
    return state.empty ? undefined : pick;
  } catch (error) {
    if (state.empty) return undefined;
    throw error;
  }
}

/** `_select_with_instance_caps`: the pick, else an equivalent one on a free instance, else a queue. */
export function withinCaps<P>(
  { full, poolId }: InstanceCaps,
  available: readonly string[],
  rank: Rank<P>,
  listed: (pick: P) => Listed,
): Capped<P> {
  const all = rank(available);
  if (full.size === 0) return { pick: all, all, capped: 0 };
  const { rungs, stage } = listed(all);
  const busy = new Set(rungs.map((rung) => poolId(providerOf(rung))).filter((id) => full.has(id)));
  const capped = busy.size;
  const instance = poolId(providerOf(rungs[0] ?? ""));
  if (!full.has(instance)) return { pick: all, all, capped };
  const free = available.filter((pair) => !full.has(poolId(providerOf(pair))));
  const other = free.length === 0 ? undefined : rankFree(rank, free);
  if (other === undefined || (listed(other).stage ?? 0) > (stage ?? 0))
    return { pick: all, all, capped, queue: instance };
  return { pick: other, all, capped };
}

/** `quota_reason_mask` with the count of full instances. */
export function quotaMask(
  excluded: ReadonlyMap<string, number>,
  { capped }: { capped: number },
): Map<string, PyJson> {
  const mask = new Map<string, PyJson>();
  for (const [reason, count] of Array.from(excluded)) mask.set(reason, count);
  if (capped > 0) mask.set("capped", capped);
  return mask;
}

/** `queue_action`. */
export function queueAction(
  { full }: InstanceCaps,
  instance: string,
  ref: string,
  context: SelectContext,
  env: RoutingEnv,
): string {
  const { limit, occupants } = full.get(instance) ?? deferNow("instance caps");
  const call = {
    ref,
    current_harness: context.actionHarness,
    assets: context.actionAssets,
    ledger: env.ledgerPath,
  };
  const commands = occupants.map(({ repo, ref: held, role }) => {
    if (isFlatRef(held)) deferNow("an occupant's flattened ref");
    const item = ["--event", "complete", "--repo", repo, "--ref", held, "--role", role];
    return orchCommand(call, "log", [...item, "--outcome", "failed"], ["assets", "ledger"]);
  });
  return (
    `queue ${ref || "this step"} for the next batch (instance ${instance} at cap ` +
    `${occupants.length}/${limit}); for each stopped occupant run its command: ` +
    `${commands.join("; ")}; then rerun select with the original selection flags` +
    (ref === "" ? " and --ref <item>" : "")
  );
}
