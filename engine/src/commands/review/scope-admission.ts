import { existsSync } from "node:fs";

import {
  exactInteger,
  isWholeDecimal,
  markDecimal,
  parseYaml,
  type YamlValue,
} from "../../core/entry.ts";
import { readRegularFile } from "../../regular-file.ts";
import { admissionReader } from "../landing/admission-io.ts";
import { IDENTITY_CHANGED } from "../landing/forge/effect-guard.ts";

// policy_revision sorts keys and distinguishes integer and floating-point YAML values.
function valueOfSlot(parent: object, key: string, value: YamlValue | undefined): string {
  if (typeof value === "number") {
    if (isWholeDecimal(parent, key)) return Object.is(value, -0) ? "-0.0" : String(value) + ".0";
    return String(exactInteger(parent, key) ?? value);
  }
  if (Array.isArray(value))
    return "[" + value.map((item, i) => valueOfSlot(value, String(i), item)).join(",") + "]";
  if (!(value instanceof Map)) return JSON.stringify(value);
  return (
    "{" +
    [...value.keys()]
      .sort()
      .map((k) => JSON.stringify(k) + ":" + valueOfSlot(value, k, value.get(k)))
      .join(",") +
    "}"
  );
}

function policy(text: string): string {
  const map = parseYaml(text, {
    pythonNumerals: true,
    exactIntegers: true,
    wholeDecimal: markDecimal,
  });
  if (map === null) return "{}";
  if (!(map instanceof Map)) throw new Error(IDENTITY_CHANGED);
  map.delete("updated");
  map.delete("followups");
  for (const key of map.keys()) if (map.get(key) === null) map.delete(key);
  return valueOfSlot(map, "", map);
}

export function scopeAdmission(
  root: string,
  path: string,
  before: string,
): () => string | undefined {
  const read = () => (existsSync(path) ? readRegularFile(path, "utf8") : "");
  const check = admissionReader(root, read);
  if (check() !== before) throw new Error(IDENTITY_CHANGED);
  const decided = policy(before);
  return () => {
    try {
      const now = check();
      return now === before || policy(now) === decided ? undefined : IDENTITY_CHANGED;
    } catch {
      return IDENTITY_CHANGED;
    }
  };
}
