// The emergency approvals as `orch_approvals.py` reads them for a reviewer: a standing grant, or one
// conditioned on the call's complexity and risk, which prints a note when it does not apply. A grant
// with an expiry or another condition defers; a standing one Python would drop grants nothing.
import { preference } from "../core/assets.ts";
import type { YamlMap, YamlValue } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import * as models from "../reviewer-selection/entry.ts";
import { deferNow } from "./types.ts";

const POOL_TARGET = pythonRegex(String.raw`^[A-Za-z0-9._/-]+:\*\Z`);

const CHOICES: Record<string, readonly string[]> = {
  complexity: ["trivial", "standard", "hard", "frontier"],
  risk: ["low", "medium", "high"],
};

type Call = { complexity: string; risk: string };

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

/** `_grant_mismatch` over `complexity` and `risk`: the first condition the call fails. */
function mismatch(when: YamlValue | undefined, call: Call): string | undefined {
  if (!(when instanceof Map) || when.size === 0) return deferNow("a grant condition");
  for (const [name, listed] of when) {
    const choices = name === "complexity" || name === "risk" ? CHOICES[name] : undefined;
    const known =
      choices !== undefined &&
      Array.isArray(listed) &&
      listed.length > 0 &&
      listed.every((one) => typeof one === "string" && choices.includes(one));
    if (!known) deferNow("a grant condition");
  }
  for (const name of ["complexity", "risk"] as const) {
    const listed = when.get(name);
    if (Array.isArray(listed) && !listed.includes(call[name]))
      return `${name} ${call[name]} not in [${listed.filter((one) => typeof one === "string").join(", ")}]`;
  }
  return undefined;
}

/** The model a target names, when it is a catalog id or `id@emergency-effort`. */
function targeted(target: string, catalog: models.Catalog): string | undefined {
  const list = catalog.get("models");
  const ids = new Set((Array.isArray(list) ? list : []).map((m) => (m as YamlMap).get("id")));
  if (ids.has(target)) return target;
  const at = target.lastIndexOf("@");
  const id = target.slice(0, at);
  const known = at >= 0 && ids.has(id);
  return known && models.emergencyEfforts(catalog).has(target.slice(at + 1)) ? id : undefined;
}

/** The target of a grant without a condition, or `undefined` where Python drops the entry. */
function standing(entry: YamlValue, catalog: models.Catalog): string | undefined {
  if (entry instanceof Map && entry.has("until")) deferNow("a pending grant");
  if (entry instanceof Map && [...entry.keys()].some((key) => key !== "target")) return undefined;
  const target = entry instanceof Map ? entry.get("target") : entry;
  if (typeof target !== "string") return undefined;
  const usable = targeted(target, catalog) !== undefined || POOL_TARGET.test(target);
  return usable ? target : undefined;
}

function access(active: readonly string[], catalog: models.Catalog): Grants["access"] {
  const emergency = models.emergencyEfforts(catalog);
  return (model, account, pool) => {
    const id = model.get("id") as string;
    const wildcard = active.some(
      (target) => target.endsWith(":*") && pool(target.slice(0, -2)) === pool(account),
    );
    if (wildcard || active.includes(id)) return { allowed: true, blocked: new Set() };
    if (model.get("cost") === "emergency") return { allowed: false, blocked: emergency };
    const granted = (effort: string | null) =>
      effort !== null && active.includes(`${id}@${effort}`);
    return { allowed: true, blocked: new Set([...emergency].filter((one) => !granted(one))) };
  };
}

export function emergencyGrants(assets: YamlMap, catalog: models.Catalog, call: Call): Grants {
  const entries = preference(assets, "approved_emergency") ?? [];
  if (!Array.isArray(entries)) return deferNow("unreadable approvals");
  const active: string[] = [];
  const off: { model: string; note: string }[] = [];
  for (const entry of entries) {
    if (!(entry instanceof Map) || !entry.has("when")) {
      const target = standing(entry, catalog);
      if (target !== undefined) active.push(target);
      continue;
    }
    if ([...entry.keys()].some((key) => key !== "target" && key !== "when"))
      deferNow("a pending grant");
    const target = entry.get("target");
    if (typeof target !== "string") return deferNow("a conditional grant target");
    const model = targeted(target, catalog) ?? deferNow("a conditional grant target");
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
  return { access: access(active, catalog), skipped, resetNotes };
}
