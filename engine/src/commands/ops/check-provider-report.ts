import { pyRepr, type YamlMap, type YamlValue } from "../../core/entry.ts";
import { PROVIDER_ID } from "../../host/text.ts";
import { deferNow } from "../selection/types.ts";

export function reprYaml(value: YamlValue): string {
  if (typeof value === "string") return pyRepr(value);
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  if (Array.isArray(value)) return `[${value.map(reprYaml).join(", ")}]`;
  if (value instanceof Map) {
    const entries: string[] = [];
    value.forEach((item, key) => entries.push(`${pyRepr(key)}: ${reprYaml(item)}`));
    return `{${entries.join(", ")}}`;
  }
  if (value === null) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  return deferNow("numeric diagnostic needs the full check");
}

const CHOICES = {
  policy: "ending|spend-first|normal|preserve|avoid",
  status: "ok|low|exhausted",
  service_tier: "default|fast|fast-when-approved",
};

function checkChoice(
  row: YamlMap,
  field: keyof typeof CHOICES,
  location: string,
  errors: string[],
  inherited?: YamlValue,
): void {
  const value = row.has(field) ? row.get(field) : inherited;
  const choices = CHOICES[field];
  if (value === undefined || (typeof value === "string" && choices.split("|").includes(value)))
    return;
  errors.push(`${location}.${field}: ${reprYaml(value)} not in ${choices}`);
  row.delete(field);
}

function checkLimit(pool: YamlMap, key: string, location: string, errors: string[]): void {
  const limit = pool.get(key);
  if (limit === undefined || (Number.isInteger(limit) && Number(limit) >= 1)) return;
  if (limit !== null) errors.push(`${location}.${key}: expected a positive integer or null`);
  pool.delete(key);
}

function groupFields(
  pool: YamlMap,
  id: string,
  location: string,
  errors: string[],
  inherited: YamlValue | undefined,
): string[] {
  const groups = pool.get("groups");
  pool.delete("groups");
  if (groups === undefined || groups === null) return [];
  if (!Array.isArray(groups)) return [`assets ${id}: groups must be a list`];
  const values: string[] = [],
    shapes: string[] = [],
    valid: YamlValue[] = [];
  for (const raw of groups) {
    const name = raw instanceof Map ? raw.get("name") : undefined;
    if (name === undefined || name === null || name === "") {
      shapes.push(`assets ${id}: group missing name`);
      continue;
    }
    if (!(raw instanceof Map) || typeof name !== "string")
      deferNow("group name needs the full check");
    const group = new Map<string, YamlValue>();
    raw.forEach((item, key) => group.set(key, item));
    const at = `${location}.groups[${name}]`;
    checkChoice(group, "policy", at, errors, inherited);
    checkChoice(group, "status", at, errors);
    valid.push(group);
    const models = group.get("models");
    if (Array.isArray(models)) {
      if (models.length > 0 && models.every((model) => typeof model === "string")) continue;
      if (models.length > 0)
        values.push(`assets ${id} group ${name}: models must contain only strings`);
    } else if (models !== undefined && models !== null)
      shapes.push(`assets ${id} group ${name}: models must be a list`);
    group.delete("models");
  }
  pool.set("groups", valid);
  return [...values, ...shapes];
}

type ProviderReport = { assets: YamlMap; errors: string[]; layout: string[]; fields: string[] };
export function providerReport(assets: YamlMap, path: string): ProviderReport {
  const providers = assets.get("providers");
  const errors: string[] = [];
  const layout: string[] = [];
  const fields: string[] = [];
  if (!Array.isArray(providers)) return { assets: new Map(assets), errors, layout, fields };
  const seen = new Set<string>();
  const projected = providers.map((raw) => {
    if (!(raw instanceof Map)) return raw;
    const id = raw.get("id");
    if (typeof id !== "string") deferNow("provider ID needs the full check");
    const pool = new Map<string, YamlValue>();
    raw.forEach((item, key) => pool.set(key, item));
    const location = `${path}: providers[${id}]`;
    checkChoice(pool, "policy", location, errors);
    checkChoice(pool, "status", location, errors);
    checkChoice(pool, "service_tier", location, errors);
    checkLimit(pool, "max_concurrent", location, errors);
    fields.push(...groupFields(pool, id, location, errors, raw.get("policy")));
    checkLimit(pool, "tpm_limit", location, errors);
    if (PROVIDER_ID.test(id)) {
      const key = id.toLowerCase();
      if (seen.has(key))
        layout.push(`assets providers: duplicate canonical provider ID ${pyRepr(id)}`);
      seen.add(key);
    }
    return pool;
  });
  return { assets: new Map(assets).set("providers", projected), errors, layout, fields };
}
