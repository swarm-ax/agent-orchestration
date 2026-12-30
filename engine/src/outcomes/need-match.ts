// `_model_matches_need` of orch_dispatch_candidates.py: whether a model offered by a pool answers
// what a follow-up `needs`.
import { floatRepr } from "../commands/landing/forge/py-json.ts";
import { pyRepr } from "../core/policy-text.ts";
import { isWholeDecimal } from "../core/yaml-decimals.ts";
import { strip, type YamlMap, type YamlValue } from "../core/yaml.ts";
import { casefold } from "../plan-catalog/states.ts";
import { truthy, type CatalogModel } from "../reviewer-selection/catalog.ts";
import { hasEffort } from "../reviewer-selection/efforts.ts";
import { family } from "../reviewer-selection/family.ts";
import { norm } from "../reviewer-selection/text.ts";

const TIERS: readonly string[] = ["T1", "T2", "T3", "T4"];

/** Python str() leaves text unquoted and uses repr() for container members. */
function textOf(value: YamlValue | undefined, decimal = false, repr = false): string {
  if (typeof value === "string") return repr ? pyRepr(value) : value;
  if (typeof value === "number")
    return decimal || !Number.isInteger(value) ? floatRepr(value) : String(value);
  if (typeof value === "boolean") return value ? "True" : "False";
  if (Array.isArray(value))
    return `[${value.map((item, i) => textOf(item, isWholeDecimal(value, String(i)), true)).join(", ")}]`;
  if (value instanceof Map) {
    const items: string[] = [];
    for (const key of value.keys())
      items.push(`${pyRepr(key)}: ${textOf(value.get(key), isWholeDecimal(value, key), true)}`);
    return `{${items.join(", ")}}`;
  }
  return "None";
}

export const fieldText = (row: YamlMap, field: string): string =>
  textOf(row.get(field), isWholeDecimal(row, field));

function someItem(
  value: YamlValue | undefined,
  match: (item: YamlValue, decimal: boolean) => boolean,
): boolean {
  if (Array.isArray(value))
    return value.some((item, i) => match(item, isWholeDecimal(value, String(i))));
  if (typeof value === "string") return Array.from(value).some((char) => match(char, false));
  return value instanceof Map && [...value.keys()].some((key) => match(key, false));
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
  const target = norm(second);
  const own =
    ["id", "name"].some(
      (key) => truthy(model.get(key)) && norm(fieldText(model, key)) === target,
    ) ||
    someItem(aliases, (alias, decimal) => truthy(alias) && norm(textOf(alias, decimal)) === target);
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
  if (norm(truthy(id) ? fieldText(model, "id") : "") === norm(n)) return true;
  if (n.startsWith("family:")) return family(model) === casefold(n.slice("family:".length));
  const strengths = model.get("strengths");
  if (truthy(strengths) && typeof strengths !== "string" && typeof strengths !== "object")
    throw new Error(
      "invalid model strengths\naction: make strengths a list in the catalog and rerun",
    );
  const listed = someItem(strengths, (s, decimal) => textOf(s, decimal).toLowerCase() === n);
  return listed || family(model) === casefold(n);
}

/** Whether the offer answers what a follow-up `needs`. */
export function matches(need: string, offer: Offered, floors: Map<string, YamlValue>): boolean {
  if (need === "") return false;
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
