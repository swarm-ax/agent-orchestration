// The preferences `escalate` reads: `preferences.escalation` for workers and
// `preferences.orchestrator` (`_escalation_prefs`, `_orchestrator_prefs`), and the live cooldowns.
import { preference, preferenceNumber } from "../core/assets.ts";
import type { YamlMap, YamlValue } from "../core/yaml.ts";
import { capacityOverlay } from "../outcomes/entry.ts";
import * as models from "../reviewer-selection/entry.ts";
import type { EscalationHost } from "./escalate-step.ts";
import { cooled } from "./history.ts";
import { projectSelectionAssets } from "./implementer-host.ts";
import { loadSelectHost, type Early, type SelectHost } from "./select-host.ts";
import type { SelectInputs } from "./select-journal.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

const LADDER_KEYS = new Set(["ladder", "tiers", "max_effort"]);
const CAPS = ["escalation.max", "orchestrator.max_escalations"];
const THRESHOLDS = ["escalation.findings", "orchestrator.unflagged_findings"];

/** The values Python's `check` accepts; the assets check admits only the shipped ones. */
function valid(name: string, value: YamlValue): boolean {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return false;
  return CAPS.includes(name) ? value >= 0 && value <= 3 : THRESHOLDS.includes(name) && value >= 1;
}

function copyMapping(source: YamlMap): YamlMap {
  const copy: YamlMap = new Map();
  source.forEach((value, key) => {
    copy.set(key, value);
  });
  return copy;
}

/** Leaves out the values this file validates, so that the assets check reads only the rest. */
function project(assets: YamlMap, orchestrator: boolean): YamlMap {
  const view = new Map(assets);
  const providers = assets.get("providers");
  if (Array.isArray(providers))
    view.set(
      "providers",
      providers.map((pool) => (pool instanceof Map ? copyMapping(pool) : pool)),
    );
  const preferences = assets.get("preferences");
  if (preferences instanceof Map) view.set("preferences", copyMapping(preferences));
  const checked = projectSelectionAssets(view);
  // `check` warns about a metered pool that is not avoided; `escalate` only skips its offers.
  const pools = checked.get("providers");
  if (Array.isArray(pools))
    checked.set(
      "providers",
      pools.map((pool) => {
        if (!(pool instanceof Map) || pool.get("pay_per_use") !== true) return pool;
        const rest = new Map(pool);
        rest.delete("pay_per_use");
        return rest;
      }),
    );
  const prefs = checked.get("preferences");
  if (!(prefs instanceof Map)) return checked;
  const copy: YamlMap = new Map();
  prefs.forEach((section, name) => {
    const rest: YamlMap = new Map();
    if (section instanceof Map)
      section.forEach((value, key) => {
        if (orchestrator && name === "orchestrator" && LADDER_KEYS.has(key)) return;
        if (!valid(`${name}.${key}`, value)) rest.set(key, value);
      });
    copy.set(name, section instanceof Map ? rest : section);
  });
  checked.set("preferences", copy);
  return checked;
}

export const loadEscalationHost = (
  env: RoutingEnv,
  inputs: SelectInputs,
  role: string,
  beforeLedger: Early,
): SelectHost =>
  loadSelectHost(env, "", beforeLedger, {
    inputs,
    bare: true,
    project: (assets) => project(assets, role === "orchestrator"),
  });

export type EscalationPolicy = { cap: number; threshold: number };

/**
 * Quota pacing, `select` pacing and the pool's reset and concurrency settings only order offers or
 * write notes `escalate` drops, so none of them changes the next effort of the same route.
 */
export function escalationPolicy(assets: YamlMap, role: string): EscalationPolicy {
  // A conditional grant prints a note where it does not apply, and names the tier where it does.
  for (const key of ["approved_fast", "approved_emergency"]) {
    const entries = preference(assets, key);
    if (Array.isArray(entries) && entries.some((one) => one instanceof Map && one.has("when")))
      deferNow("conditional escalation grant");
  }
  const at = role === "orchestrator" ? 1 : 0;
  return {
    cap: preferenceNumber(assets, CAPS[at] ?? "", 2),
    threshold: preferenceNumber(assets, THRESHOLDS[at] ?? "", 3),
  };
}

/** The pools under one spelling, with the live cooldowns laid on them. An account alias is read for
 * every harness at once here, so a cooldown one could decide needs Python. */
export function cooledView(
  host: SelectHost,
  pairs: readonly string[],
  env: RoutingEnv,
): EscalationHost["view"] {
  const { rows, resolve, now } = host;
  const {
    assets: given,
    poolId,
    shared,
    rows: pooled,
  } = models.viewed(models.harnessAliases(host.assets, env.env), rows);
  models.checkView(given);
  const events = rows.filter((row) => row.event === "capacity");
  if (cooled(given, events, resolve, now) === given) return { assets: given, poolId };
  const states = ["capacity", "complete", "capacity-success"];
  if (
    pairs.some((pair) => shared(pair) !== pair) ||
    rows.some((row, at) => states.includes(String(row.event)) && row !== pooled[at])
  )
    deferNow("a cooldown under a provider alias needs Python");
  // The wait action prints the event's offset. An implicit local offset cannot be rendered as UTC.
  return { assets: capacityOverlay(given, rows, resolve, now, true), poolId };
}

/** The longest matching cooldown on each discovery route, in discovery order. */
export function escalationCapacity(
  host: EscalationHost,
  pairs: readonly string[],
): Map<string, number> {
  const { assets, poolId } = host.view;
  const { now, resolve } = host;
  const ends = new Map<string, number>();
  for (const pair of new Set(pairs)) {
    const cut = pair.indexOf(":");
    const mid = pair.slice(cut + 1);
    const { pool } = models.providerState(assets, poolId(pair.slice(0, cut)), now);
    const [model] = resolve(mid, true, true);
    const locks = models.modelGroup(pool, mid, model)?.get("_capacity_models");
    if (!(locks instanceof Map)) continue;
    const keys = models.modelKeys(mid, model);
    for (const key of locks.keys()) {
      if (!keys.has(models.norm(key))) continue;
      const end = models.parseTime(locks.get(key), now) ?? 0;
      if (end > (ends.get(pair) ?? now.ms)) ends.set(pair, end);
    }
  }
  return ends;
}

function capacityLines(ends: ReadonlyMap<string, number>, now: models.Now): string[] {
  return [...ends].map(([pair, end]) => {
    const minutes = Math.floor((Math.floor((end - now.ms) / 1000) + 59) / 60);
    return `note: ${pair}: capacity backoff (${minutes}m remaining)`;
  });
}

export function coolingNotes(host: EscalationHost, pairs: readonly string[]): string[] {
  return capacityLines(escalationCapacity(host, pairs), host.now);
}
