// The emergency approvals as `orch_approvals.py` reads them for a reviewer: a standing grant, or one
// conditioned on the call's complexity and risk, which prints a note when it does not apply. Either
// may end at a date; until a reset, or on another condition, it defers. One Python would drop grants
// nothing.
import { preference } from "../core/assets.ts";
import type { YamlMap, YamlValue } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import {
  emergencyAccess,
  emergencyTarget,
  unexpired,
} from "../reviewer-selection/emergency-grants.ts";
import * as models from "../reviewer-selection/entry.ts";
import { deferNow, finish, handled } from "./types.ts";

const CHOICES: Record<string, readonly string[]> = {
  complexity: ["trivial", "standard", "hard", "frontier"],
  risk: ["low", "medium", "high"],
};

const YEAR = pythonRegex("^[0-9]{4}-");

type Call = { complexity: string; risk: string; now: models.Now };

export type Grants = {
  /** `_emergency_access` of a model one pool offers: whether the model may be picked, and the
   * emergency efforts no grant covers. `pool` reads a provider spelling as its pool. */
  access: (
    model: models.CatalogModel,
    account: string,
    pool: (provider: string) => string,
  ) => { allowed: boolean; blocked: ReadonlySet<string | null> };
  /** The notes Python prints on reading the emergency access of this model. */
  skipped: (model: string) => string[];
  resetNotes: (
    pairs: readonly string[],
    shared: (pair: string) => string,
    resolve: models.Resolve,
  ) => Set<string>;
};

function invalidGrant(): never {
  return finish(
    handled(1, [
      "error: invalid emergency approval",
      "action: fix preferences.approved_emergency in assets.yaml and rerun",
    ]),
  );
}

/** `_grant_mismatch` over `complexity` and `risk`: the first condition the call fails. */
function mismatch(when: YamlValue | undefined, call: Call): string | undefined {
  if (!(when instanceof Map)) return invalidGrant();
  for (const [name, listed] of Array.from(when)) {
    if (name === "role" || name === "min_headroom") deferNow("a grant condition");
    const choices = name === "complexity" || name === "risk" ? CHOICES[name] : undefined;
    const known =
      choices !== undefined &&
      Array.isArray(listed) &&
      listed.length > 0 &&
      listed.every((one) => typeof one === "string" && choices.includes(one));
    if (!known) invalidGrant();
  }
  for (const name of ["complexity", "risk"] as const) {
    const listed = when.get(name);
    if (Array.isArray(listed) && !listed.includes(call[name]))
      return `${name} ${call[name]} not in [${listed.filter((one) => typeof one === "string").join(", ")}]`;
  }
  return undefined;
}

/** Whether a grant's date has passed, which Python drops without a note. */
function lapsed(entry: YamlValue, now: models.Now): boolean {
  if (!(entry instanceof Map) || !entry.has("until")) return false;
  const until = entry.get("until");
  if (typeof until !== "string" || !YEAR.test(until)) return deferNow("a pending grant");
  return !unexpired(entry, until, now);
}

/** The target of a grant without a condition, or `undefined` where Python drops the entry. */
function standing(entry: YamlValue, valid: (target: string) => boolean): string | undefined {
  if (entry instanceof Map && [...entry.keys()].some((key) => key !== "target" && key !== "until"))
    return undefined;
  const target = entry instanceof Map ? entry.get("target") : entry;
  if (typeof target !== "string") return undefined;
  return valid(target) ? target : undefined;
}

export function emergencyGrants(assets: YamlMap, catalog: models.Catalog, call: Call): Grants {
  const entries = preference(assets, "approved_emergency") ?? [];
  if (!Array.isArray(entries)) return invalidGrant();
  const active: string[] = [];
  const targetOf = emergencyTarget(catalog);
  const off: { model: string; note: string }[] = [];
  for (const entry of entries) {
    if (lapsed(entry, call.now)) continue;
    if (!(entry instanceof Map) || !entry.has("when")) {
      const target = standing(entry, targetOf.valid);
      if (target !== undefined) active.push(target);
      continue;
    }
    if ([...entry.keys()].some((key) => !["target", "when", "until"].includes(key)))
      deferNow("a pending grant");
    const target = entry.get("target");
    if (typeof target !== "string") return invalidGrant();
    const model = targetOf.model(target) ?? deferNow("a conditional grant target");
    const reason = mismatch(entry.get("when"), call);
    if (reason === undefined) active.push(target);
    else off.push({ model, note: `note: grant for ${target} skipped: ${reason}` });
  }
  const skipped = (model: string) =>
    off.filter((one) => one.model === model).map((one) => one.note);
  const resetNotes: Grants["resetNotes"] = (pairs, shared, resolve) => {
    const notes = new Set<string>();
    const pools = assets.get("providers");
    if (!off.length || !Array.isArray(pools)) return notes;
    // _select_manual_reset reads every offer in pool order before quota and author filters.
    for (const pool of pools) {
      if (!(pool instanceof Map) || pool.get("manual_reset") !== true) continue;
      const id = pool.get("id");
      if (typeof id !== "string") deferNow("manual reset pool without an id");
      for (const pair of pairs) {
        const routed = shared(pair);
        const at = routed.indexOf(":");
        if (routed.slice(0, at).toLowerCase() !== id.toLowerCase()) continue;
        const [model] = resolve(routed.slice(at + 1), true, true);
        if (model !== undefined)
          for (const line of skipped(model.get("id") as string)) notes.add(line);
      }
    }
    return notes;
  };
  return { access: emergencyAccess(active, catalog), skipped, resetNotes };
}
