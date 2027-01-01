// `orch_instance_limits.py`: the provider instances whose `max_concurrent` slots other items hold,
// and what `select` answers when its pick is on one of them. Reads only.
import { shellQuote } from "../commands-dispatch/pycompat.ts";
import { commandRef } from "../commands/landing/command.ts";
import type { PyJson } from "../commands/landing/forge/py-json.ts";
import { ledgerRefKey } from "../commands/review/ledger-fields.ts";
import type { YamlMap } from "../core/yaml.ts";
import {
  activeSelections,
  inOrder,
  itemKey,
  legacyPoolId,
  type Occupant,
} from "./instance-occupants.ts";
import { repoNamer } from "./record-identity.ts";
import { viewed } from "./reviewer-view.ts";
import type { SelectHost } from "./select-host.ts";
import { deferNow, type RoutingEnv, type SelectContext } from "./types.ts";

export type InstanceCaps = {
  limits: ReadonlyMap<string, number>;
  /** The instances with no free slot, and the items that hold them. */
  full: ReadonlyMap<string, Occupant[]>;
  poolId: (provider: string) => string;
};
/** The item that asks, whose own slot never counts. A call with no ref owns none. */
type Asking = { role: string; ref?: string | undefined; repo?: string | undefined };

const providerOf = (pair: string): string => pair.slice(0, pair.indexOf(":"));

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
  const limits = configuredCaps(host.assets);
  if (limits.size === 0) return { limits, full: new Map(), poolId: (id) => id };
  const { poolId } = viewed(host.assets, []);
  const legacy = legacyPoolId(host, env);
  const active = activeSelections(host);
  if (asking.ref !== undefined && active.size > 0) {
    const repo = repoNamer(host.assets, { cwd: env.cwd, env: env.env })(asking.repo ?? "");
    active.delete(itemKey(repo, ledgerRefKey(asking.ref), asking.role));
  }
  const full = new Map<string, Occupant[]>();
  for (const { row, occupant } of active.values()) {
    const { provider_instance: named, provider } = row;
    const instance =
      typeof provider === "string" && typeof named !== "string" ? legacy(provider) : named;
    if (typeof instance !== "string") continue;
    full.set(instance, [...(full.get(instance) ?? []), occupant].sort(inOrder));
  }
  for (const [instance, { length }] of Array.from(full))
    if (length < (limits.get(instance) ?? Infinity)) full.delete(instance);
  return { limits, full, poolId };
}

/** Whether a row that lands before the lock could make the retry queue. */
export const mayQueue = ({ limits, poolId }: InstanceCaps, pairs: readonly string[]): boolean =>
  limits.size > 0 && pairs.some((pair) => limits.has(poolId(providerOf(pair))));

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

/** The ranking of the offers on free instances; `undefined` when none of them meets the tier. */
function rankFree<P>(rank: Rank<P>, free: readonly string[]): P | undefined {
  const state: { pick?: P; empty: boolean } = { empty: false };
  try {
    state.pick = rank(free, () => {
      state.empty = true;
    });
  } catch (error) {
    if (!state.empty) throw error;
  }
  return state.empty ? undefined : state.pick;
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
  const pools = rungs.map((rung) => poolId(providerOf(rung)));
  const capped = new Set(pools.filter((id) => full.has(id))).size;
  const [instance = ""] = pools;
  if (!full.has(instance)) return { pick: all, all, capped };
  const free = available.filter((pair) => !full.has(poolId(providerOf(pair))));
  const other = free.length === 0 ? undefined : rankFree(rank, free);
  if (other === undefined || (listed(other).stage ?? 0) > (stage ?? 0))
    return { pick: all, all, capped, queue: instance };
  return { pick: other, all, capped };
}

/** `quota_reason_mask` with the count of full instances. */
export function quotaMask(from: ReadonlyMap<string, number>, capped: number): Map<string, PyJson> {
  const mask = new Map<string, PyJson>();
  for (const [reason, count] of Array.from(from)) mask.set(reason, count);
  if (capped > 0) mask.set("capped", capped);
  return mask;
}

/** `queue_action`. */
export function queueAction(
  { limits, full }: InstanceCaps,
  instance: string,
  ref: string,
  context: SelectContext,
  env: RoutingEnv,
): string {
  const occupants = full.get(instance) ?? [];
  const { actionHarness: harness, actionAssets: assets } = context;
  const paths = [
    ...(assets === undefined ? [] : ["--assets", assets]),
    ...(env.ledgerPath === undefined ? [] : ["--ledger", env.ledgerPath]),
  ];
  const command = ["orch.py", ...(harness ? ["--harness", harness] : []), "log"];
  const commands = occupants.map(({ repo, ref: held, role }) => {
    const item = ["--repo", repo, "--ref", commandRef({ ref }, held), "--role", role];
    const words = [...command, "--event", "complete", ...item, "--outcome", "failed", ...paths];
    return words.map(shellQuote).join(" ");
  });
  return (
    `queue ${ref || "this step"} for the next batch (instance ${instance} at cap ` +
    `${occupants.length}/${limits.get(instance)}); for each stopped occupant run its command: ` +
    `${commands.join("; ")}; then rerun select with the original selection flags` +
    (ref === "" ? " and --ref <item>" : "")
  );
}
