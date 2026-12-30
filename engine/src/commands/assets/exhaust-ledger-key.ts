// Type-tagged under-lock key for effective `preferences.ledger` (#3235 PR 3/3).
import { preference, type YamlMap, type YamlValue } from "../../core/entry.ts";

function tagYamlValue(v: YamlValue | undefined): unknown {
  if (v === undefined) return ["u"];
  if (v === null) return ["n"];
  if (typeof v === "boolean") return ["b", v];
  if (typeof v === "number") return ["d", Object.is(v, -0) ? "-0" : String(v)];
  if (typeof v === "string") return ["s", v];
  if (Array.isArray(v)) return ["a", v.map(tagYamlValue)];
  if (v instanceof Map) {
    const entries = [...v.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return ["m", entries.map(([k, item]) => [k, tagYamlValue(item)])];
  }
  return ["o", String(v)];
}

/** Type-tagged key for effective `preferences.ledger`; absent file == empty mapping `{}`. */
export function ledgerGuardKey(assets: YamlMap): string {
  return JSON.stringify(tagYamlValue(preference(assets, "ledger")));
}
