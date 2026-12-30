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

const POLICY = "ending|spend-first|normal|preserve|avoid";
function removeInvalidPolicy(row: YamlMap, location: string, errors: string[]): void {
  const value = row.get("policy");
  if (value === undefined || (typeof value === "string" && POLICY.split("|").includes(value)))
    return;
  if (Array.isArray(row.get("groups"))) deferNow("inherited group policy needs the full check");
  errors.push(`${location}.policy: ${reprYaml(value)} not in ${POLICY}`);
  row.delete("policy");
}

function groupFields(pool: YamlMap, id: string): string[] {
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
    removeInvalidPolicy(pool, location, errors);
    fields.push(...groupFields(pool, id));
    const limit = raw.get("tpm_limit");
    if (limit === null) pool.delete("tpm_limit");
    else if (limit !== undefined && (!Number.isInteger(limit) || Number(limit) < 1)) {
      errors.push(`${location}.tpm_limit: expected a positive integer or null`);
      pool.delete("tpm_limit");
    }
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
