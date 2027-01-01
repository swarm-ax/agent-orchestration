import { formatGeneral } from "../commands-ledger/history-shared.ts";
// The emergency approvals as `orch_approvals.py` reads them for one call: a grant in force applies
// when its `when` holds for the call's complexity, risk and role and for the offer's quota, and
// prints a note when it does not. A condition Python refuses drops its grant, so it never authorizes.
import { currentGrants, tightestUse } from "../commands/assets/followups-approvals.ts";
import { preference } from "../core/assets.ts";
import { strip, type YamlMap, type YamlValue } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { emergencyAccess, emergencyTarget } from "../reviewer-selection/emergency-grants.ts";
import * as models from "../reviewer-selection/entry.ts";
import { deferNow } from "./types.ts";

const CHOICES = {
  complexity: ["trivial", "standard", "hard", "frontier"],
  risk: ["low", "medium", "high"],
  role: ["implementer", "reviewer", "orchestrator"],
};
const FIELDS = ["complexity", "risk", "role"] as const;
const EFFORT_SUFFIX = pythonRegex(String.raw`\s*@\s*\S+\Z`);

type Call = Record<(typeof FIELDS)[number], string> & {
  now: models.Now;
  /** Reads a provider spelling as its pool. */
  poolId: (provider: string) => string;
};

export type Grants = {
  /** `_emergency_access` of a model one pool offers: whether the model may be picked, and the
   * emergency efforts no grant covers. */
  access: (
    model: models.CatalogModel,
    provider: string,
  ) => { allowed: boolean; blocked: ReadonlySet<string | null> };
  /** The notes Python prints on reading the emergency access of this model on this provider. */
  skipped: (model: models.CatalogModel, provider: string) => string[];
  resetNotes: (
    pairs: readonly string[],
    shared: (pair: string) => string,
    resolve: models.Resolve,
  ) => Set<string>;
};

/** `_validate_when`. */
function validWhen(when: YamlValue | undefined): when is YamlMap {
  if (!(when instanceof Map)) return false;
  return Array.from(when).every(([name, value]) => {
    if (name === "min_headroom") return typeof value === "number" && value >= 0 && value <= 100;
    const field = FIELDS.find((one) => one === name);
    if (field === undefined || !Array.isArray(value) || value.length === 0) return false;
    return value.every((one) => typeof one === "string" && CHOICES[field].includes(one));
  });
}

/** `_grant_mismatch`: the first condition the call or the offer's pool fails. */
function mismatch(when: YamlMap, call: Call, pool: () => YamlMap | undefined): string | undefined {
  for (const field of FIELDS) {
    const listed = when.get(field);
    if (Array.isArray(listed) && !listed.includes(call[field]))
      return `${field} ${call[field] || "unknown"} not in [${listed.filter((one) => typeof one === "string").join(", ")}]`;
  }
  const minimum = when.get("min_headroom");
  if (typeof minimum !== "number") return undefined;
  const asked = formatGeneral(minimum);
  const used = tightestUse(pool());
  if (used === undefined) return `min_headroom ${asked}% requires known quota usage`;
  return used + minimum > 100
    ? `min_headroom ${formatGeneral(100 - used)}% below ${asked}%`
    : undefined;
}

/** `_implementer_provider`: the one provider that offers the author's model as `spelled`, or "". */
export function authorProvider(
  author: models.CatalogModel,
  spelled: string,
  pairs: readonly string[],
  resolve: models.Resolve,
): string {
  const base = strip(spelled).replace(EFFORT_SUFFIX, "");
  const offered = pairs
    .map((pair) => [pair.slice(0, pair.indexOf(":")), strip(pair.slice(pair.indexOf(":") + 1))])
    .filter(([, mid = ""]) => resolve(mid, true, true)[0] === author);
  const only = (rows: string[][]) => {
    const found = new Set(rows.map(([provider = ""]) => provider));
    return found.size === 1 ? ([...found][0] ?? "") : "";
  };
  for (const match of [
    offered.filter(([id, mid]) => base === `${id}:${mid}` || base === `${id}/${mid}`),
    offered.filter(([, mid]) => base === mid),
  ])
    if (match.length > 0) return only(match);
  const at = base.indexOf(base.includes(":") ? ":" : "/");
  if (
    at >= 0 &&
    !models.modelKeys(author.get("id") as string, author).has(models.norm(base)) &&
    resolve(base.slice(at + 1), true, true)[0] === author
  )
    return base.slice(0, at);
  return only(offered);
}

export function emergencyGrants(assets: YamlMap, catalog: models.Catalog, call: Call): Grants {
  if (!Array.isArray(preference(assets, "approved_emergency") ?? []))
    return deferNow("unreadable approvals");
  const { poolId } = call;
  const rows = models.pools(assets);
  const modelOf = emergencyTarget(catalog).model;
  const grants = currentGrants(assets, catalog, call.now, poolId).filter(
    ({ entry }) => !entry.has("when") || validWhen(entry.get("when")),
  );
  const reason = (entry: YamlMap, provider: string): string | undefined => {
    const when = entry.get("when");
    if (!(when instanceof Map)) return undefined;
    return mismatch(when, call, () => models.providerConfig(rows, poolId(provider)));
  };
  const skipped: Grants["skipped"] = (model, provider) =>
    grants.flatMap(({ target, entry }) => {
      const covers = target.endsWith(":*")
        ? provider !== "" && poolId(target.slice(0, -2)) === poolId(provider)
        : modelOf(target) === model.get("id");
      const why = covers ? reason(entry, provider) : undefined;
      return why === undefined ? [] : [`note: grant for ${target} skipped: ${why}`];
    });
  const access: Grants["access"] = (model, provider) => {
    const active = grants.filter(({ entry }) => reason(entry, provider) === undefined);
    return emergencyAccess(
      active.map(({ target }) => target),
      catalog,
    )(model, provider, poolId);
  };
  const resetNotes: Grants["resetNotes"] = (pairs, shared, resolve) => {
    const notes = new Set<string>();
    // _select_manual_reset reads every offer in pool order before quota and author filters.
    for (const pool of rows) {
      if (pool.get("manual_reset") !== true) continue;
      const id = pool.get("id");
      if (typeof id !== "string") deferNow("manual reset pool without an id");
      for (const pair of pairs) {
        const routed = shared(pair);
        const at = routed.indexOf(":");
        if (routed.slice(0, at).toLowerCase() !== id.toLowerCase()) continue;
        const [model] = resolve(routed.slice(at + 1), true, true);
        if (model !== undefined)
          for (const line of skipped(model, routed.slice(0, at))) notes.add(line);
      }
    }
    return notes;
  };
  return { access, skipped, resetNotes };
}
