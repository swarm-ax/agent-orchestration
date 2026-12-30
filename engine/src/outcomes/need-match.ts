// `_model_matches_need` of orch_dispatch_candidates.py: whether a model offered by a pool answers
// what a follow-up `needs`.
import { strip, type YamlValue } from "../core/yaml.ts";
import { casefold } from "../plan-catalog/states.ts";
import { truthy, type CatalogModel } from "../reviewer-selection/catalog.ts";
import { hasEffort } from "../reviewer-selection/efforts.ts";
import { family } from "../reviewer-selection/family.ts";
import { norm } from "../reviewer-selection/text.ts";

const TIERS: readonly string[] = ["T1", "T2", "T3", "T4"];

export function textOf(value: YamlValue | undefined, what: string): string {
  if (typeof value !== "string")
    throw new Error(
      `invalid follow-up text\naction: set ${what} to text in assets.yaml or the catalog and rerun`,
    );
  return value;
}

type Offered = {
  model: CatalogModel;
  blocked: ReadonlySet<string | null>;
  provider: string;
  group: string | undefined;
};

const unpooled = (offer: Offered): Offered => ({ ...offer, provider: "", group: undefined });

/** Whether a `provider:<pool>/[<model or group>/]<need>` names this offer's model. */
function pooled(named: string, offer: Offered, floors: Map<string, YamlValue>): boolean {
  const { model, provider, group } = offer;
  const parts = named
    .split("/")
    .map(strip)
    .filter((part) => part !== "");
  const [pool = "", second = "", third = ""] = parts;
  if (parts.length < 2 || norm(provider) !== norm(pool)) return false;
  if (parts.length === 2) return matches(second, unpooled(offer), floors);
  if (parts.length !== 3) return false;
  const aliases = model.get("aliases");
  // Pushed one by one: scriptc cannot compile the spread of a list of parsed values.
  const names: YamlValue[] = [];
  for (const key of ["id", "name"]) names.push(model.get(key) ?? null);
  if (Array.isArray(aliases)) for (const alias of aliases) names.push(alias);
  const own = names.some((name) => truthy(name) && norm(textOf(name, "a name")) === norm(second));
  if (!own && (group === undefined || norm(group) !== norm(second))) return false;
  return matches(third, unpooled(offer), floors);
}

/** `!<family>/<tier>`: a model of another family that meets the tier. */
function otherFamily(named: string, offer: Offered, floors: Map<string, YamlValue>): boolean {
  const [other = "", ...rest] = named.split("/");
  const tier = rest.join("/");
  if (rest.length === 0 || other === "" || !TIERS.includes(tier.toUpperCase())) return false;
  const known = family(offer.model);
  return known !== undefined && known !== casefold(other) && matches(tier, unpooled(offer), floors);
}

/** The id, `family:<name>`, a strength or the bare family. */
function described(n: string, model: CatalogModel): boolean {
  const id = model.get("id");
  if (norm(typeof id === "string" ? id : "") === norm(n)) return true;
  if (n.startsWith("family:")) return family(model) === casefold(n.slice("family:".length));
  const strengths = model.get("strengths");
  if (truthy(strengths) && !Array.isArray(strengths))
    throw new Error(
      "invalid model strengths\naction: make strengths a list in the catalog and rerun",
    );
  const listed =
    Array.isArray(strengths) && strengths.some((s) => textOf(s, "a strength").toLowerCase() === n);
  return listed || family(model) === casefold(n);
}

/** Whether the offer answers what a follow-up `needs`. */
export function matches(need: string, offer: Offered, floors: Map<string, YamlValue>): boolean {
  const n = strip(need).toLowerCase();
  if (n === "any" || n === "*") return true;
  if (n.startsWith("provider:")) return pooled(n.slice("provider:".length), offer, floors);
  if (n.startsWith("!")) return otherFamily(n.slice(1), offer, floors);
  const tier = (n.startsWith("tier:") ? n.slice("tier:".length) : n).toUpperCase();
  if (!TIERS.includes(tier)) return described(n, offer.model);
  const floor = floors.get(tier);
  if (typeof floor !== "number" || !Number.isFinite(floor))
    throw new Error(
      `invalid ${tier} floor\naction: set preferences.tier_floors.${tier} to a finite number in assets.yaml and rerun`,
    );
  return hasEffort(offer.model, floor, offer.blocked);
}
