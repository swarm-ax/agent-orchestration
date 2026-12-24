// The emergency approvals as `orch_approvals.py` reads them for a reviewer: a standing grant, or one
// conditioned on the call's complexity and risk, which prints a note when it does not apply. A grant
// with an expiry, another condition or a shape Python would drop defers.
import { preference } from "../core/assets.ts";
import type { YamlMap, YamlValue } from "../core/yaml.ts";
import * as models from "../reviewer-selection/entry.ts";
import { deferNow } from "./types.ts";

const CHOICES: Record<string, readonly string[]> = {
  complexity: ["trivial", "standard", "hard", "frontier"],
  risk: ["low", "medium", "high"],
};

type Call = { complexity: string; risk: string };

export type Grants = {
  /** Whether any grant applies to this call. */
  approvals: boolean;
  /** The notes Python prints on reading the emergency access of this model. */
  skipped: (model: string) => string[];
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

/** The model a conditional target names: a catalog id, or `id@emergency-effort`. */
function targeted(target: string, catalog: models.Catalog): string {
  const list = catalog.get("models");
  const ids = new Set((Array.isArray(list) ? list : []).map((m) => (m as YamlMap).get("id")));
  if (ids.has(target)) return target;
  const at = target.lastIndexOf("@");
  const id = target.slice(0, at);
  if (at < 0 || !ids.has(id) || !models.emergencyEfforts(catalog).has(target.slice(at + 1)))
    deferNow("a conditional grant target");
  return id;
}

export function emergencyGrants(assets: YamlMap, catalog: models.Catalog, call: Call): Grants {
  const entries = preference(assets, "approved_emergency") ?? [];
  if (!Array.isArray(entries)) return deferNow("unreadable approvals");
  let approvals = false;
  const off: { model: string; note: string }[] = [];
  for (const entry of entries) {
    if (!(entry instanceof Map) || !entry.has("when")) {
      if (entry instanceof Map && entry.has("until")) deferNow("a pending grant");
      approvals = true;
      continue;
    }
    if ([...entry.keys()].some((key) => key !== "target" && key !== "when"))
      deferNow("a pending grant");
    const target = entry.get("target");
    if (typeof target !== "string") return deferNow("a conditional grant target");
    const model = targeted(target, catalog);
    const reason = mismatch(entry.get("when"), call);
    if (reason === undefined) approvals = true;
    else off.push({ model, note: `note: grant for ${target} skipped: ${reason}` });
  }
  const skipped = (model: string) =>
    off.filter((one) => one.model === model).map((one) => one.note);
  return { approvals, skipped };
}
