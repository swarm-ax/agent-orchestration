// Type-tagged under-lock key for effective `preferences.ledger` (#3235 PR 3/3).
import { preference, type YamlMap, type YamlValue } from "../../core/entry.ts";

function tagYamlValue(v: YamlValue | undefined): string {
  if (v === undefined) return '["u"]';
  if (v === null) return '["n"]';
  if (typeof v === "boolean") return `["b",${v ? "true" : "false"}]`;
  if (typeof v === "number") return `["d",${JSON.stringify(Object.is(v, -0) ? "-0" : String(v))}]`;
  if (typeof v === "string") return `["s",${JSON.stringify(v)}]`;
  if (Array.isArray(v)) return `["a",[${v.map(tagYamlValue).join(",")}]]`;
  if (v instanceof Map) {
    const keys = [...v.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `["m",[${keys.map((k) => `[${JSON.stringify(k)},${tagYamlValue(v.get(k))}]`).join(",")}]]`;
  }
  return `["o",${JSON.stringify(String(v))}]`;
}

/** Type-tagged key for effective `preferences.ledger`; absent file == empty mapping `{}`. */
export function ledgerGuardKey(assets: YamlMap): string {
  return tagYamlValue(preference(assets, "ledger"));
}
